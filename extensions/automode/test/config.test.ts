import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ConfigError, DEFAULTS, loadConfig, parseConfig, readKey } from "../config.ts";
import { canonicalJson, DEFAULT_RULES, hashOf } from "../policy.ts";

const dir = mkdtempSync(join(tmpdir(), "automode-config-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const minimal = { baseUrl: "https://llm.example.com/v1/", chat: { model: "chat-model" } };

describe("config", () => {
  it("is off without a file", () => {
    assert.equal(loadConfig(dir, {}), undefined);
  });

  it("fills in the defaults", () => {
    const cfg = parseConfig(minimal, "/agent");
    assert.equal(cfg.baseUrl, "https://llm.example.com/v1");
    assert.equal(cfg.judge.model, undefined);
    assert.equal(cfg.judge.runBelow, 0.2);
    assert.equal(cfg.judge.stopFrom, 0.8);
    assert.equal(cfg.onStop, "block");
    assert.equal(cfg.context.assistantProposalChars, 2_000);
    assert.deepEqual(cfg.skipTools, [...DEFAULTS.skipTools]);
    assert.deepEqual(cfg.rules, DEFAULT_RULES);
    assert.deepEqual(cfg.log, { level: "decisions", dir: "/agent/automode-log" });
  });

  it("reads the default file, and the one the variable names", () => {
    writeFileSync(join(dir, "automode.json"), JSON.stringify(minimal));
    writeFileSync(join(dir, "other.json"), JSON.stringify({ ...minimal, onStop: "ask" }));
    assert.equal(loadConfig(dir, {})?.onStop, "block");
    assert.equal(loadConfig(dir, { PI_AUTOMODE_CONFIG: join(dir, "other.json") })?.onStop, "ask");
  });

  it("throws, rather than turning itself off, when the file can't be used", () => {
    writeFileSync(join(dir, "broken.json"), "{");
    for (const name of ["broken.json", "missing.json"])
      assert.throws(() => loadConfig(dir, { PI_AUTOMODE_CONFIG: join(dir, name) }), ConfigError);
  });

  it("expands $defaults inside a list and replaces the list without it", () => {
    const cfg = parseConfig(
      { ...minimal, skipTools: ["$defaults", "lookup"], rules: { leak: { stop: ["Only this."] } } },
      "/agent",
    );
    assert.deepEqual(cfg.skipTools, [...DEFAULTS.skipTools, "lookup"]);
    assert.deepEqual(cfg.rules.leak.stop, ["Only this."]);
    assert.deepEqual(cfg.rules.weaken, DEFAULT_RULES.weaken);
  });

  it("resolves paths against the home and agent directories", () => {
    const cfg = parseConfig({ ...minimal, apiKeyFile: "~/key", log: { dir: "logs" } }, "/agent");
    assert.equal(cfg.apiKeyFile, join(homedir(), "key"));
    assert.equal(cfg.log.dir, "/agent/logs");
  });

  const bad: [string, unknown][] = [
    ["no baseUrl", { chat: { model: "m" } }],
    ["no chat model", { baseUrl: "https://llm.example.com" }],
    ["a non-http URL", { ...minimal, baseUrl: "file:///etc/passwd" }],
    ["cleartext remote URL", { ...minimal, baseUrl: "http://llm.example.com/v1" }],
    ["credentials in the URL", { ...minimal, baseUrl: "https://a:b@llm.example.com" }],
    ["an unknown setting", { ...minimal, onstop: "ask" }],
    ["an unknown nested setting", { ...minimal, judge: { threshold: 0.5 } }],
    ["an unsupported chat reasoning effort", { ...minimal, chat: { ...minimal.chat, reasoningEffort: "high" } }],
    ["a null chat reasoning effort", { ...minimal, chat: { ...minimal.chat, reasoningEffort: null } }],
    ["an oversized proposal budget", { ...minimal, context: { assistantProposalChars: 8_001 } }],
    ["thresholds that cross", { ...minimal, judge: { runBelow: 0.9, stopFrom: 0.5 } }],
    ["a check longer than omp allows", { ...minimal, totalTimeoutMs: 30_000 }],
    ["an MCP tool on the skip list", { ...minimal, skipTools: ["mcp__home_unlock"] }],
    ["an empty stop list", { ...minimal, rules: { leak: { stop: [] } } }],
    ["an unknown log level", { ...minimal, log: { level: "debug" } }],
    ["a list", []],
    ["null", null],
  ];
  for (const [name, value] of bad)
    it(`rejects ${name}`, () => assert.throws(() => parseConfig(value, "/a"), ConfigError));

  it("takes the key from the variable, then the file, and never throws", () => {
    const file = join(dir, "key");
    writeFileSync(file, "from-file\n");
    const cfg = parseConfig({ ...minimal, apiKeyFile: file }, dir);
    assert.equal(readKey(cfg, { PI_AUTOMODE_API_KEY: "from-env" }), "from-env");
    assert.equal(readKey(cfg, {}), "from-file");
    assert.equal(readKey({ ...cfg, apiKeyFile: join(dir, "none") }, {}), undefined);
  });
});

describe("hashOf", () => {
  it("ignores key order and notices any change", () => {
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
    assert.equal(hashOf({ a: 1, b: 2 }), hashOf({ b: 2, a: 1 }));
    assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
  });
});
