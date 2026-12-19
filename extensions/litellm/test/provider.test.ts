import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ModelsPublication, ModelsStoreEntry, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import { resolveConfig } from "../config.ts";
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
    const ctx: RefreshModelsContext = {
      allowNetwork: opts.allowNetwork,
      stored: opts.stored,
      credential: opts.credential,
      signal: opts.signal ?? AbortSignal.timeout(10_000),
      publish: async (p: ModelsPublication) => {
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
  before(async () => {
    mock = await startMock({ key: KEY, models: [{ id: "alpha" }, { id: "beta" }] });
  });
  after(() => mock.close());

  const make = (env: Record<string, string | undefined> = {}) => {
    const full = { PI_LITELLM_BASE_URL: mock.baseUrl, PI_LITELLM_API_KEY: KEY, ...env };
    return createLiteLLMProvider(resolveConfig(full, undefined), { env: full });
  };

  it("seeds authoritatively on the first cache-only refresh and persists the result", async () => {
    const h = harness(make());
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
    assert.equal(h.persisted.length, 1);
    assert.deepEqual(
      (h.persisted[0] as ModelsStoreEntry).models.map((m) => m.id),
      ["alpha", "beta"],
    );
  });

  it("seeds only once per process", async () => {
    const h = harness(make());
    await h.refresh({ allowNetwork: false });
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.equal(mock.requests.length, 0);
    assert.deepEqual(h.ids(), ["removed-model"]);
  });

  it("still seeds when Pi supersedes the first refresh (one fetch shared across refreshes)", async () => {
    mock.options.delayMs = 150;
    try {
      const h = harness(make());
      mock.requests.length = 0;
      const first = new AbortController();
      const firstRun = h.refresh({ allowNetwork: false, stored: stale(), signal: first.signal });
      first.abort(); // what Pi's beginProviderRefresh does when the next refresh starts
      await firstRun;
      await h.refresh({ allowNetwork: false, stored: stale() });
      assert.deepEqual(h.ids(), ["alpha", "beta"]);
      assert.equal(mock.requests.filter((r) => r.path === "/v1/models").length, 1);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  it("uses a stored /login key over the env var", async () => {
    const h = harness(make({ PI_LITELLM_API_KEY: "wrong-env-key" }));
    mock.requests.length = 0;
    await h.refresh({ allowNetwork: false, credential: { type: "api_key", key: KEY } });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
    assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${KEY}`));
  });

  it("falls back to the saved list when the proxy is down", async () => {
    const env = { PI_LITELLM_BASE_URL: "http://127.0.0.1:9/v1", PI_LITELLM_API_KEY: KEY };
    const h = harness(createLiteLLMProvider(resolveConfig(env, undefined), { env }));
    await h.refresh({ allowNetwork: false, stored: stale() });
    assert.deepEqual(h.ids(), ["removed-model"]);
    assert.equal(h.persisted.length, 0);
  });

  it("gives up on a slow proxy within the seed timeout", async () => {
    mock.options.delayMs = 3000;
    try {
      const h = harness(make({ PI_LITELLM_SEED_TIMEOUT_MS: "200" }));
      const started = Date.now();
      await h.refresh({ allowNetwork: false, stored: stale() });
      assert.ok(Date.now() - started < 1500, "seed should stop at its timeout");
      assert.deepEqual(h.ids(), ["removed-model"]);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  for (const [label, env] of [
    ["seed is disabled", { PI_LITELLM_SEED: "0" }],
    ["PI_OFFLINE is set", { PI_OFFLINE: "1" }],
    ["no key is configured", { PI_LITELLM_API_KEY: undefined }],
  ] as const) {
    it(`skips the network when ${label}`, async () => {
      const h = harness(make(env));
      mock.requests.length = 0;
      await h.refresh({ allowNetwork: false, stored: stale() });
      assert.equal(mock.requests.length, 0);
      assert.deepEqual(h.ids(), ["removed-model"]);
    });
  }

  it("refreshes over the network when Pi allows it", async () => {
    const h = harness(make({ PI_LITELLM_SEED: "0" }));
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    assert.deepEqual(h.ids(), ["alpha", "beta"]);
    assert.equal(h.persisted.length, 1);
  });

  it("keeps the last list when a network refresh fails", async () => {
    const h = harness(make({ PI_LITELLM_SEED: "0" }));
    await h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } });
    mock.options.modelsStatus = 503;
    try {
      await assert.rejects(h.refresh({ allowNetwork: true, credential: { type: "api_key", key: KEY } }));
      assert.deepEqual(h.ids(), ["alpha", "beta"]);
    } finally {
      mock.options.modelsStatus = undefined;
    }
  });

  it("network refresh without any key fails with a hint, not a request", async () => {
    const h = harness(make({ PI_LITELLM_SEED: "0", PI_LITELLM_API_KEY: undefined }));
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
