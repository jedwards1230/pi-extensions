import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { resolveConfig } from "../config.ts";
import { fetchSeed, isOffline, readStoredKey } from "../seed.ts";
import { type MockServer, startMock } from "./mock-litellm.ts";

const KEY = "sk-seed-test";

describe("fetchSeed", () => {
  let mock: MockServer;
  let agentDir: string;
  before(async () => {
    mock = await startMock({ key: KEY, models: [{ id: "alpha" }] });
  });
  after(() => mock.close());
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "pi-litellm-seed-"));
    mock.requests.length = 0;
  });
  afterEach(() => rmSync(agentDir, { recursive: true, force: true }));

  const run = (env: Record<string, string | undefined>) => {
    const full = { PI_LITELLM_BASE_URL: mock.baseUrl, ...env };
    return fetchSeed(resolveConfig(full, undefined), full, agentDir);
  };

  it("fetches with the env key", async () => {
    const models = await run({ PI_LITELLM_API_KEY: KEY });
    assert.deepEqual(
      models?.map((m) => m.id),
      ["alpha"],
    );
  });

  it("prefers a /login key from auth.json over the env var", async () => {
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ litellm: { type: "api_key", key: KEY } }));
    const models = await run({ PI_LITELLM_API_KEY: "wrong" });
    assert.deepEqual(
      models?.map((m) => m.id),
      ["alpha"],
    );
    assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${KEY}`));
  });

  for (const [label, env] of [
    ["the seed is disabled", { PI_LITELLM_API_KEY: KEY, PI_LITELLM_SEED: "0" }],
    ["PI_OFFLINE is set", { PI_LITELLM_API_KEY: KEY, PI_OFFLINE: "1" }],
    ["there is no key", {}],
  ] as const) {
    it(`returns undefined without a request when ${label}`, async () => {
      assert.equal(await run(env), undefined);
      assert.equal(mock.requests.length, 0);
    });
  }

  it("returns undefined on a bad key, without throwing", async () => {
    assert.equal(await run({ PI_LITELLM_API_KEY: "wrong" }), undefined);
  });

  it("returns undefined within seedTimeoutMs when the proxy hangs", async () => {
    mock.options.delayMs = 3000;
    try {
      const started = Date.now();
      assert.equal(await run({ PI_LITELLM_API_KEY: KEY, PI_LITELLM_SEED_TIMEOUT_MS: "200" }), undefined);
      assert.ok(Date.now() - started < 1500);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  it("returns undefined when the proxy is down", async () => {
    const env = { PI_LITELLM_BASE_URL: "http://127.0.0.1:9/v1", PI_LITELLM_API_KEY: KEY };
    assert.equal(await fetchSeed(resolveConfig(env, undefined), env, agentDir), undefined);
  });
});

describe("readStoredKey", () => {
  const withAuth = (content: string, fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-litellm-auth-"));
    try {
      writeFileSync(join(dir, "auth.json"), content);
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("reads a plain api_key entry for the provider id", () => {
    withAuth(JSON.stringify({ gw: { type: "api_key", key: "k" } }), (dir) => {
      assert.equal(readStoredKey(dir, "gw"), "k");
      assert.equal(readStoredKey(dir, "litellm"), undefined);
    });
  });

  it("skips keys Pi would have to resolve, and non-key credentials", () => {
    withAuth(
      JSON.stringify({
        a: { type: "api_key", key: "!op read x" },
        b: { type: "api_key", key: "$SOME_VAR" },
        c: { type: "oauth", access: "x" },
      }),
      (dir) => {
        assert.equal(readStoredKey(dir, "a"), undefined);
        assert.equal(readStoredKey(dir, "b"), undefined);
        assert.equal(readStoredKey(dir, "c"), undefined);
      },
    );
  });

  it("tolerates a missing or invalid auth.json", () => {
    assert.equal(readStoredKey(join(tmpdir(), "does-not-exist"), "litellm"), undefined);
    withAuth("{not json", (dir) => assert.equal(readStoredKey(dir, "litellm"), undefined));
    withAuth("null", (dir) => assert.equal(readStoredKey(dir, "litellm"), undefined));
  });
});

describe("isOffline", () => {
  it("treats unset, empty, 0, false and no as online", () => {
    for (const v of [undefined, "", "0", "false", "no", "FALSE"]) assert.equal(isOffline({ PI_OFFLINE: v }), false);
    for (const v of ["1", "true", "yes"]) assert.equal(isOffline({ PI_OFFLINE: v }), true);
  });
});
