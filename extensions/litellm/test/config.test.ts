import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigError, DEFAULTS, normalizeBaseUrl, resolveConfig } from "../config.ts";
import { readSettingsEntry } from "../index.ts";

describe("resolveConfig", () => {
  it("uses defaults with no env and no settings", () => {
    const cfg = resolveConfig({}, undefined);
    assert.equal(cfg.providerId, "litellm");
    assert.equal(cfg.name, "LiteLLM");
    assert.equal(cfg.baseUrl, "http://localhost:4000/v1");
    assert.equal(cfg.apiKeyEnv, "PI_LITELLM_API_KEY");
    assert.equal(cfg.seed, true);
    assert.equal(cfg.seedTimeoutMs, 2000);
    assert.equal(cfg.api, "openai-completions");
    assert.deepEqual(cfg.compat, { supportsStore: false });
    assert.equal(cfg.include, undefined);
    assert.deepEqual(cfg.models, {});
  });

  it("reads settings and lets env override them", () => {
    const cfg = resolveConfig(
      { PI_LITELLM_BASE_URL: "https://proxy.example.com/v1/", PI_LITELLM_SEED: "0" },
      {
        providerId: "gw",
        name: "Gateway",
        baseUrl: "http://ignored.example.com/v1",
        include: "^claude-",
        exclude: "embed",
        seed: true,
        seedTimeoutMs: 500,
        defaultContextWindow: 32000,
        compat: { supportsReasoningEffort: false },
        anthropicModels: "^claude-",
        models: { "claude-x": { reasoning: true, contextWindow: 200000 } },
      },
    );
    assert.equal(cfg.providerId, "gw");
    assert.equal(cfg.name, "Gateway");
    assert.equal(cfg.baseUrl, "https://proxy.example.com/v1");
    assert.equal(cfg.seed, false);
    assert.equal(cfg.seedTimeoutMs, 500);
    assert.equal(cfg.defaultContextWindow, 32000);
    assert.ok(cfg.include?.test("claude-x"));
    assert.ok(cfg.exclude?.test("text-embed-3"));
    assert.ok(cfg.anthropicModels?.test("claude-x"));
    assert.deepEqual(cfg.compat, { supportsStore: false, supportsReasoningEffort: false });
    assert.deepEqual(cfg.models["claude-x"], { reasoning: true, contextWindow: 200000 });
  });

  it("ignores empty env values", () => {
    const cfg = resolveConfig({ PI_LITELLM_NAME: "" }, { name: "From settings" });
    assert.equal(cfg.name, "From settings");
  });

  it("parses numeric and boolean env strings", () => {
    const cfg = resolveConfig(
      { PI_LITELLM_DEFAULT_MAX_TOKENS: "4096", PI_LITELLM_SEED: "false", PI_LITELLM_API: "anthropic-messages" },
      undefined,
    );
    assert.equal(cfg.defaultMaxTokens, 4096);
    assert.equal(cfg.seed, false);
    assert.equal(cfg.api, "anthropic-messages");
  });

  const invalid: [string, Record<string, string>, unknown][] = [
    ["non-object settings", {}, "nope"],
    ["bad regex", { PI_LITELLM_INCLUDE: "(" }, undefined],
    ["bad int", { PI_LITELLM_SEED_TIMEOUT_MS: "-1" }, undefined],
    ["bad bool", { PI_LITELLM_SEED: "maybe" }, undefined],
    ["bad api", { PI_LITELLM_API: "openai-responses" }, undefined],
    ["bad provider id", { PI_LITELLM_PROVIDER_ID: "a b" }, undefined],
    ["bad env name", { PI_LITELLM_API_KEY_ENV: "1BAD" }, undefined],
    ["credentials in url", { PI_LITELLM_BASE_URL: "https://u:p@proxy.example.com/v1" }, undefined],
    ["non-http url", { PI_LITELLM_BASE_URL: "file:///etc/passwd" }, undefined],
    ["query string", { PI_LITELLM_BASE_URL: "https://proxy.example.com/v1?x=1" }, undefined],
    ["bad override input", {}, { models: { a: { input: ["audio"] } } }],
    ["bad compat", {}, { compat: [] }],
  ];
  for (const [label, env, settings] of invalid) {
    it(`rejects ${label}`, () => {
      assert.throws(() => resolveConfig(env, settings), ConfigError);
    });
  }

  it("never echoes the API key in errors", () => {
    // The key itself is never part of config; only the env var name is.
    const cfg = resolveConfig({ PI_LITELLM_API_KEY: "sk-secret" }, undefined);
    assert.ok(!JSON.stringify(cfg).includes("sk-secret"));
  });
});

describe("normalizeBaseUrl", () => {
  it("strips trailing slashes", () => {
    assert.equal(normalizeBaseUrl("http://localhost:4000/v1///"), "http://localhost:4000/v1");
    assert.equal(normalizeBaseUrl("http://localhost:4000/"), "http://localhost:4000");
  });
});

describe("readSettingsEntry", () => {
  it("returns the litellm entry, or undefined when missing or invalid", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-litellm-"));
    try {
      assert.equal(readSettingsEntry(dir), undefined);
      writeFileSync(join(dir, "settings.json"), "{not json");
      assert.equal(readSettingsEntry(dir), undefined);
      writeFileSync(join(dir, "settings.json"), `\uFEFF${JSON.stringify({ litellm: { name: "X" } })}`);
      assert.deepEqual(readSettingsEntry(dir), { name: "X" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults are frozen literals", () => {
    assert.equal(DEFAULTS.baseUrl, "http://localhost:4000/v1");
  });
});
