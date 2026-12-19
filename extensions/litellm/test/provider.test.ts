import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ModelsPublication, ModelsStoreEntry, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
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

  it("a network refresh still updates the list on top of the seed", async () => {
    const h = harness(
      make(
        {},
        seed.filter((m) => m.id === "alpha"),
      ),
    );
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
  });

  it("restores the saved list without a request when there is no seed", async () => {
    const h = harness(make());
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.deepEqual(h.ids(), ["removed-model"]);
    assert.equal(mock.requests.length, 0);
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
