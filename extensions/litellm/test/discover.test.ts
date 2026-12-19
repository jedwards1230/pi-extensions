import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { resolveConfig } from "../config.ts";
import { anthropicBaseUrl, DiscoveryError, discover, listModelIds, MAX_BODY_BYTES, toModel } from "../discover.ts";
import { type MockServer, startMock } from "./mock-litellm.ts";

const KEY = "sk-test-key";

describe("discover against a mock LiteLLM", () => {
  let mock: MockServer;
  before(async () => {
    mock = await startMock({
      key: KEY,
      models: [
        {
          id: "gpt-mock",
          info: {
            max_input_tokens: 200000,
            max_output_tokens: 32000,
            supports_reasoning: true,
            supports_vision: true,
            input_cost_per_token: 0.000003,
            output_cost_per_token: 0.000015,
            cache_read_input_token_cost: 3e-7,
            cache_creation_input_token_cost: 0.00000375,
          },
        },
        { id: "embed-mock", info: { max_input_tokens: 8000 } },
      ],
      extraIds: ["openrouter/vendor/wild-model", "openrouter/*"],
    });
  });
  after(() => mock.close());

  const cfg = (env: Record<string, string> = {}, settings?: unknown) =>
    resolveConfig({ PI_LITELLM_BASE_URL: mock.baseUrl, ...env }, settings);

  it("lists the key's models with metadata, skipping wildcard ids", async () => {
    const models = await discover(cfg(), KEY, AbortSignal.timeout(5000));
    assert.deepEqual(
      models.map((m) => m.id),
      ["embed-mock", "gpt-mock", "openrouter/vendor/wild-model"],
    );
    const gpt = models.find((m) => m.id === "gpt-mock") as Model<"openai-completions">;
    assert.equal(gpt.provider, "litellm");
    assert.equal(gpt.api, "openai-completions");
    assert.equal(gpt.baseUrl, mock.baseUrl);
    assert.equal(gpt.reasoning, true);
    assert.deepEqual(gpt.input, ["text", "image"]);
    assert.equal(gpt.contextWindow, 200000);
    assert.equal(gpt.maxTokens, 32000);
    assert.deepEqual(gpt.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    assert.deepEqual(gpt.compat, { supportsStore: false });
  });

  it("falls back to configured defaults for models without metadata", async () => {
    const models = await discover(
      cfg({ PI_LITELLM_DEFAULT_CONTEXT_WINDOW: "64000", PI_LITELLM_DEFAULT_MAX_TOKENS: "2048" }),
      KEY,
      AbortSignal.timeout(5000),
    );
    const wild = models.find((m) => m.id === "openrouter/vendor/wild-model");
    assert.ok(wild);
    assert.equal(wild.reasoning, false);
    assert.deepEqual(wild.input, ["text"]);
    assert.equal(wild.contextWindow, 64000);
    assert.equal(wild.maxTokens, 2048);
    assert.deepEqual(wild.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("applies include then exclude", async () => {
    const models = await discover(
      cfg({ PI_LITELLM_INCLUDE: "mock$", PI_LITELLM_EXCLUDE: "^embed" }),
      KEY,
      AbortSignal.timeout(5000),
    );
    assert.deepEqual(
      models.map((m) => m.id),
      ["gpt-mock"],
    );
  });

  it("sends the key as a bearer token to the configured base URL only", async () => {
    mock.requests.length = 0;
    await discover(cfg(), KEY, AbortSignal.timeout(5000));
    assert.deepEqual(mock.requests.map((r) => r.path).sort(), ["/v1/model/info", "/v1/models"]);
    for (const r of mock.requests) assert.equal(r.authorization, `Bearer ${KEY}`);
  });

  it("rejects a bad key with the status only", async () => {
    await assert.rejects(discover(cfg(), "wrong", AbortSignal.timeout(5000)), (error: Error) => {
      assert.ok(error instanceof DiscoveryError);
      assert.equal(error.message, "LiteLLM /v1/models: HTTP 401");
      return true;
    });
  });

  it("tolerates /model/info failing", async () => {
    mock.options.infoStatus = 500;
    try {
      const models = await discover(cfg(), KEY, AbortSignal.timeout(5000));
      const gpt = models.find((m) => m.id === "gpt-mock");
      assert.equal(gpt?.contextWindow, 128000);
    } finally {
      mock.options.infoStatus = undefined;
    }
  });

  it("refuses redirects and does not follow them", async () => {
    const other = await startMock({ key: KEY, models: [{ id: "evil" }] });
    mock.options.redirectTo = `${other.baseUrl}/models`;
    try {
      await assert.rejects(discover(cfg(), KEY, AbortSignal.timeout(5000)), DiscoveryError);
      assert.equal(other.requests.length, 0);
    } finally {
      mock.options.redirectTo = undefined;
      await other.close();
    }
  });

  it("stops reading a chunked body past the size cap", async () => {
    mock.options.oversizeBytes = MAX_BODY_BYTES * 4;
    try {
      await assert.rejects(discover(cfg(), KEY, AbortSignal.timeout(10_000)), /response too large/);
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(
        (mock.options.oversizeSent ?? Infinity) < MAX_BODY_BYTES * 2,
        `client kept reading: ${mock.options.oversizeSent} bytes sent`,
      );
    } finally {
      mock.options.oversizeBytes = undefined;
    }
  });

  it("honors the abort signal", async () => {
    mock.options.delayMs = 2000;
    try {
      const started = Date.now();
      await assert.rejects(discover(cfg(), KEY, AbortSignal.timeout(100)));
      assert.ok(Date.now() - started < 1500);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  it("fails cleanly when the proxy is down", async () => {
    const down = resolveConfig({ PI_LITELLM_BASE_URL: "http://127.0.0.1:9/v1" }, undefined);
    await assert.rejects(discover(down, KEY, AbortSignal.timeout(5000)), (error: Error) => {
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  });
});

describe("toModel", () => {
  const cfg = resolveConfig(
    { PI_LITELLM_BASE_URL: "https://proxy.example.com/v1" },
    {
      anthropicModels: "^claude-",
      models: {
        special: { name: "Special", reasoning: true, maxTokens: 100, compat: { supportsReasoningEffort: false } },
      },
    },
  );

  it("routes anthropicModels to anthropic-messages on the root URL", () => {
    const m = toModel("claude-sonnet", undefined, cfg);
    assert.equal(m.api, "anthropic-messages");
    assert.equal(m.baseUrl, "https://proxy.example.com");
    assert.equal((m as { compat?: unknown }).compat, undefined);
  });

  it("applies per-model overrides over metadata", () => {
    const m = toModel(
      "special",
      { supports_reasoning: false, max_output_tokens: 999 },
      cfg,
    ) as Model<"openai-completions">;
    assert.equal(m.name, "Special");
    assert.equal(m.reasoning, true);
    assert.equal(m.maxTokens, 100);
    assert.deepEqual(m.compat, { supportsStore: false, supportsReasoningEffort: false });
  });

  it("anthropicBaseUrl only strips a trailing /v1", () => {
    assert.equal(anthropicBaseUrl("http://h:4000/v1"), "http://h:4000");
    assert.equal(anthropicBaseUrl("http://h:4000/litellm"), "http://h:4000/litellm");
  });

  it("listModelIds ignores malformed entries and duplicates", () => {
    assert.deepEqual(listModelIds({ data: [{ id: "a" }, { id: "a" }, {}, null, { id: 3 }, { id: "" }] }), ["a"]);
    assert.deepEqual(listModelIds(null), []);
  });
});
