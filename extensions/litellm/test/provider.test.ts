import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
  createModels,
  InMemoryModelsStore,
  type ModelsPublication,
  type ModelsStoreEntry,
  type Provider,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { resolveConfig } from "../config.ts";
import { discover, type LiteLLMModel } from "../discover.ts";
import { createLiteLLMProvider, resolveKey } from "../provider.ts";
import { type MockServer, startMock } from "./mock-litellm.ts";

const KEY = "sk-provider-test";

/** Drives provider.refreshModels the way pi-ai's Models.refresh does, recording persistence. */
function harness(provider: Provider) {
  const persisted: (ModelsStoreEntry | null)[] = [];
  const refresh = async (opts: {
    allowNetwork: boolean;
    stored?: ModelsStoreEntry;
    credential?: RefreshModelsContext["credential"];
    signal?: AbortSignal;
  }) => {
    const signal = opts.signal ?? AbortSignal.timeout(10_000);
    const ctx: RefreshModelsContext = {
      allowNetwork: opts.allowNetwork,
      stored: opts.stored,
      credential: opts.credential,
      signal,
      // Like pi-ai: a superseded (aborted) refresh's publications are dropped.
      publish: async (p: ModelsPublication) => {
        if (signal.aborted) return false;
        if (p.persist !== undefined) persisted.push(p.persist as ModelsStoreEntry | null);
        p.update?.();
        return true;
      },
    };
    await provider.refreshModels?.(ctx);
  };
  const ids = () => provider.getModels().map((m) => m.id);
  return { refresh, ids, persisted };
}

const stale = (providerId = "litellm"): ModelsStoreEntry =>
  ({
    models: [
      {
        id: "removed-model",
        name: "removed-model",
        api: "openai-completions",
        provider: providerId,
        baseUrl: "http://x/v1",
        reasoning: false,
        input: ["text"],
        contextWindow: 1,
        maxTokens: 1,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    checkedAt: 1,
  }) as unknown as ModelsStoreEntry;

describe("createLiteLLMProvider", () => {
  let mock: MockServer;
  let seed: LiteLLMModel[];
  before(async () => {
    mock = await startMock({ key: KEY, models: [{ id: "alpha" }, { id: "beta" }] });
    seed = await discover(cfgFor(), KEY, AbortSignal.timeout(5000));
  });
  after(() => mock.close());

  const envFor = (env: Record<string, string | undefined> = {}) => ({
    PI_LITELLM_BASE_URL: mock.baseUrl,
    PI_LITELLM_API_KEY: KEY,
    ...env,
  });
  const cfgFor = (env: Record<string, string | undefined> = {}) => resolveConfig(envFor(env), undefined);
  const make = (env: Record<string, string | undefined> = {}, withSeed?: LiteLLMModel[]) =>
    createLiteLLMProvider(cfgFor(env), { env: envFor(env), seed: withSeed });

  /** pi-ai's own Models around the provider, as in Pi, with an in-memory models-store.json. */
  const piModels = (provider: Provider, modelsStore: InMemoryModelsStore) => {
    const env: Record<string, string | undefined> = envFor();
    const models = createModels({
      modelsStore,
      authContext: { env: async (name) => env[name], fileExists: async () => false },
    });
    models.setProvider(provider);
    return { models, ids: () => models.getModels(provider.id).map((m) => m.id) };
  };

  it("lists the seed as soon as the provider exists, before any refresh", () => {
    const p = make({}, seed);
    assert.deepEqual(
      p.getModels().map((m) => m.id),
      ["alpha", "beta"],
    );
  });

  it("does not restore the saved list over the seed, makes no request, and saves the seed", async () => {
    const h = harness(make({}, seed));
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.deepEqual(h.ids(), ["alpha", "beta"], "stale saved models do not linger");
    assert.equal(mock.requests.length, 0);
    assert.equal(h.persisted.length, 1);
    assert.deepEqual(
      (h.persisted[0] as ModelsStoreEntry).models.map((m) => m.id),
      ["alpha", "beta"],
    );
  });

  it("saves the seed once, and keeps it on later cache-only refreshes", async () => {
    const h = harness(make({}, seed));
    await h.refresh({ allowNetwork: false });
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.equal(h.persisted.length, 1);
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
  });

  it("retries the save when Pi supersedes the refresh that was saving it", async () => {
    const h = harness(make({}, seed));
    const first = new AbortController();
    first.abort(); // what Pi's beginProviderRefresh does when the next refresh starts
    await h.refresh({ allowNetwork: false, stored: stale(), signal: first.signal });
    assert.equal(h.persisted.length, 0);
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.equal(h.persisted.length, 1);
  });

  it("a network refresh adds models that were not in the seed", async () => {
    const h = harness(
      make(
        {},
        seed.filter((m) => m.id === "alpha"),
      ),
    );
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
  });

  describe("a model dropped from LiteLLM while Pi runs", () => {
    const network = { allowNetwork: true, credential: { type: "api_key", key: KEY } } as const;
    const both = [{ id: "alpha" }, { id: "beta" }];
    const savedIds = (entry: ModelsStoreEntry | null | undefined) => entry?.models.map((m) => m.id);
    beforeEach(() => {
      mock.options.models = [{ id: "alpha" }, { id: "gamma" }];
    });
    afterEach(() => {
      mock.options.models = both;
      mock.options.modelsStatus = undefined;
      mock.options.modelsBody = undefined;
      mock.options.delayMs = undefined;
    });

    it("disappears at the next refresh even if it was in the seed, and stays gone", async () => {
      const h = harness(make({}, seed));
      await h.refresh({ allowNetwork: false });
      await h.refresh(network);
      assert.deepEqual(h.ids(), ["alpha", "gamma"]);
      assert.deepEqual(savedIds(h.persisted.at(-1)), ["alpha", "gamma"]);
      await h.refresh({ allowNetwork: false, stored: h.persisted.at(-1) as ModelsStoreEntry });
      assert.deepEqual(h.ids(), ["alpha", "gamma"]);
    });

    it("does not come back through a late save of the seed", async () => {
      const h = harness(make({}, seed));
      await h.refresh(network); // the seed was never saved
      await h.refresh({ allowNetwork: false });
      assert.deepEqual(h.ids(), ["alpha", "gamma"]);
      assert.deepEqual(h.persisted.map(savedIds), [["alpha", "gamma"]]);
    });

    it("comes back when LiteLLM serves it again", async () => {
      const h = harness(make({}, seed));
      await h.refresh(network);
      mock.options.models = both;
      await h.refresh(network);
      assert.deepEqual(h.ids(), ["alpha", "beta"]);
    });

    it("stays when the refresh fails or the answer is not a model list", async () => {
      const h = harness(make({}, seed));
      mock.options.modelsStatus = 503;
      await assert.rejects(h.refresh(network), /HTTP 503/);
      mock.options.modelsStatus = undefined;
      mock.options.modelsBody = { status: "starting" };
      await assert.rejects(h.refresh(network), /not a model list/);
      assert.deepEqual(h.ids(), ["alpha", "beta"]);
      assert.equal(h.persisted.length, 0);
    });

    it("empties the list when LiteLLM says the key has no models", async () => {
      const h = harness(make({}, seed));
      mock.options.models = [];
      await h.refresh(network);
      assert.deepEqual(h.ids(), []);
      assert.deepEqual(savedIds(h.persisted.at(-1)), []);
    });

    it("ignores a refresh that Pi superseded or cancelled (pi-ai's own Models)", async () => {
      const store = new InMemoryModelsStore();
      const { models, ids } = piModels(make({}, seed), store);
      await models.refresh({ allowNetwork: false });

      mock.options.delayMs = 200;
      mock.requests.length = 0;
      const superseded = models.refresh();
      while (mock.requests.length === 0) await new Promise((r) => setTimeout(r, 5));
      await models.refresh({ allowNetwork: false });
      await superseded;
      assert.deepEqual(ids(), ["alpha", "beta"], "superseded");

      const { aborted } = await models.refresh({ signal: AbortSignal.timeout(50) });
      assert.equal(aborted, true);
      assert.deepEqual(ids(), ["alpha", "beta"], "cancelled");
      assert.deepEqual(savedIds(await store.read("litellm")), ["alpha", "beta"]);

      await models.refresh();
      assert.deepEqual(ids(), ["alpha", "gamma"], "completed");
      assert.deepEqual(savedIds(await store.read("litellm")), ["alpha", "gamma"]);
    });
  });

  it("restores the saved list without a request when there is no seed", async () => {
    const h = harness(make());
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.deepEqual(h.ids(), ["removed-model"]);
    assert.equal(mock.requests.length, 0);
  });

  it("restores the saved list when there is no seed and the first network refresh fails", async () => {
    const store = new InMemoryModelsStore();
    await store.write("litellm", stale());
    const { models, ids } = piModels(make(), store);
    mock.options.modelsStatus = 503;
    try {
      // Relies on Models.refresh running the cache-only phase before the network one.
      const { errors } = await models.refresh();
      assert.match(String(errors.get("litellm")), /HTTP 503/);
      assert.deepEqual(ids(), ["removed-model"]);
    } finally {
      mock.options.modelsStatus = undefined;
    }
  });

  it("refreshes over the network when Pi allows it, with the resolved credential", async () => {
    const h = harness(make({ PI_LITELLM_API_KEY: "wrong-env-key" }));
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
    assert.equal(h.persisted.length, 1);
    assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${KEY}`));
  });

  it("keeps the last list when a network refresh fails", async () => {
    const h = harness(make());
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    mock.options.modelsStatus = 503;
    try {
      await assert.rejects(h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } }));
      assert.deepEqual(h.ids(), ["alpha", "beta"]);
    } finally {
      mock.options.modelsStatus = undefined;
    }
  });

  it("bounds a network refresh by fetchTimeoutMs", async () => {
    mock.options.delayMs = 3000;
    try {
      const h = harness(make({ PI_LITELLM_FETCH_TIMEOUT_MS: "200" }));
      const started = Date.now();
      await assert.rejects(h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } }));
      assert.ok(Date.now() - started < 1500);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  it("network refresh without any key fails with a hint, not a request", async () => {
    const h = harness(make({ PI_LITELLM_API_KEY: undefined }));
    mock.requests.length = 0;
    await assert.rejects(h.refresh({ allowNetwork: true }), /\/login or set PI_LITELLM_API_KEY/);
    assert.equal(mock.requests.length, 0);
  });

  it("uses the configured provider id and name", () => {
    const env = { PI_LITELLM_PROVIDER_ID: "gateway", PI_LITELLM_NAME: "Gateway" };
    const p = createLiteLLMProvider(resolveConfig(env, undefined), { env });
    assert.equal(p.id, "gateway");
    assert.equal(p.name, "Gateway");
  });
});

describe("resolveKey", () => {
  const cfg = resolveConfig({ PI_LITELLM_API_KEY_ENV: "MY_KEY" }, undefined);
  it("prefers the stored credential, then the configured env var", () => {
    assert.equal(resolveKey({ type: "api_key", key: "stored" }, cfg, { MY_KEY: "env" }), "stored");
    assert.equal(resolveKey(undefined, cfg, { MY_KEY: "env" }), "env");
    assert.equal(resolveKey(undefined, cfg, { PI_LITELLM_API_KEY: "ignored" }), undefined);
  });
  it("never sends an unresolved !command key", () => {
    assert.equal(resolveKey({ type: "api_key", key: "!op read x" }, cfg, {}), undefined);
    assert.equal(resolveKey({ type: "api_key", key: "!op read x" }, cfg, { MY_KEY: "env" }), "env");
  });
});
