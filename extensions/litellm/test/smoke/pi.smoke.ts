/**
 * End-to-end: the pinned `pi` CLI (devDependency @earendil-works/pi-coding-agent) installs this
 * repo as a local Pi package and runs against a mock LiteLLM. Each test gets a fresh agent dir
 * and HOME, so nothing touches the developer's real Pi config.
 *
 * Run: npm run smoke
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type MockServer, startMock } from "../mock-litellm.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PI = join(REPO, "node_modules/.bin/pi");
const KEY = "sk-smoke-key";
const PINNED_PI = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).devDependencies[
  "@earendil-works/pi-coding-agent"
] as string;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

let home: string;
/**
 * A copy of the package as consumers get it: package.json and extensions/, no node_modules.
 * Installing the repo itself would let the extension resolve the devDependency copies of the
 * Pi packages; a consumer's checkout has none and must resolve Pi's own.
 */
let pkg: string;
let agentDir: string;

/** Run pi with an isolated HOME/agent dir and no inherited PI_* or provider keys. */
function pi(args: string[], env: Record<string, string> = {}, timeoutMs = 60_000): Promise<RunResult> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("PI_") || /_API_KEY$|_TOKEN$/.test(k)) continue;
    clean[k] = v;
  }
  const started = Date.now();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(PI, args, {
      cwd: home,
      env: { ...clean, HOME: home, PI_CODING_AGENT_DIR: agentDir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`pi ${args.join(" ")} timed out after ${timeoutMs}ms\n${stderr}`));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

/** `pi --list-models` rows for one provider: id → columns. */
function listed(out: string, provider = "litellm"): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] === provider && cols[1]) rows.set(cols[1], cols);
  }
  return rows;
}

/** Model ids Pi has saved for a provider in models-store.json. */
function savedIds(provider = "litellm"): string[] {
  try {
    const store = JSON.parse(readFileSync(join(agentDir, "models-store.json"), "utf8"));
    return (store[provider]?.models ?? []).map((m: { id: string }) => m.id).sort();
  } catch {
    return [];
  }
}

/**
 * Run until Pi has saved the seeded list. Saving is best-effort: Pi owns models-store.json
 * and `--list-models` can exit before its write lands, so a run may need repeating.
 */
async function primeSavedList(env: Record<string, string>): Promise<void> {
  for (let attempt = 0; attempt < 5 && savedIds().length === 0; attempt++) {
    await pi(["--list-models", "litellm"], env);
  }
  assert.deepEqual(savedIds(), ["alpha", "beta", "claude-mock"], "seed was saved to models-store.json");
}

function writeSettings(extra: Record<string, unknown>): void {
  const path = join(agentDir, "settings.json");
  const current = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  writeFileSync(path, JSON.stringify({ ...current, ...extra }, null, 2));
}

describe(`litellm extension in pi ${PINNED_PI}`, () => {
  let mock: MockServer;
  let env: Record<string, string>;

  before(async () => {
    assert.ok(existsSync(PI), `pi binary missing at ${PI}; run npm ci`);
    pkg = mkdtempSync(join(tmpdir(), "pi-smoke-pkg-"));
    cpSync(join(REPO, "package.json"), join(pkg, "package.json"));
    cpSync(join(REPO, "extensions"), join(pkg, "extensions"), {
      recursive: true,
      filter: (src) => !src.split("/").includes("test"),
    });
    mock = await startMock({
      key: KEY,
      models: [
        { id: "alpha", info: { supports_reasoning: true, supports_vision: true, max_input_tokens: 100_000 } },
        { id: "beta" },
        { id: "claude-mock" },
      ],
    });
  });
  after(async () => {
    await mock.close();
    rmSync(pkg, { recursive: true, force: true });
  });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "pi-smoke-"));
    agentDir = join(home, "agent");
    mkdirSync(agentDir);
    mock.requests.length = 0;
    mock.options.models = mock.options.models.filter(() => true);
    env = { PI_LITELLM_BASE_URL: mock.baseUrl, PI_LITELLM_API_KEY: KEY, PI_LITELLM_ANTHROPIC_MODELS: "^claude-" };
    const install = await pi(["install", pkg]);
    assert.equal(install.code, 0, `pi install failed:\n${install.stdout}\n${install.stderr}`);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("reports the pinned version", async () => {
    const r = await pi(["--version"]);
    assert.equal(r.stdout.trim(), PINNED_PI);
  });

  it("lists discovered models with LiteLLM metadata on a fresh install", async () => {
    const r = await pi(["--list-models", "litellm"], env);
    assert.equal(r.code, 0, r.stderr);
    const rows = listed(r.stdout);
    assert.deepEqual([...rows.keys()].sort(), ["alpha", "beta", "claude-mock"]);
    // provider model context max-out thinking images
    assert.deepEqual(rows.get("alpha")?.slice(2), ["100K", "16.4K", "yes", "yes"]);
    assert.deepEqual(rows.get("beta")?.slice(2), ["128K", "16.4K", "no", "no"]);
    assert.doesNotMatch(r.stderr, /litellm/i, "no warnings about the extension or its settings");
  });

  it("runs `pi -p` through openai-completions with the key, and passes thinking as reasoning_effort", async () => {
    const r = await pi(["-p", "--no-session", "--model", "litellm/alpha", "--thinking", "high", "say hi"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /mock reply/);
    const chat = mock.requests.find((q) => q.path === "/v1/chat/completions");
    assert.ok(chat, "chat request reached the mock");
    assert.equal(chat.authorization, `Bearer ${KEY}`);
    const body = chat.body as Record<string, unknown>;
    assert.equal(body.model, "alpha");
    assert.equal(body.stream, true);
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.store, undefined, "supportsStore: false keeps `store` out of the request");
  });

  it("routes anthropicModels through LiteLLM's /v1/messages", async () => {
    const r = await pi(["-p", "--no-session", "--model", "litellm/claude-mock", "say hi"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /mock reply/);
    const msg = mock.requests.find((q) => q.path === "/v1/messages");
    assert.ok(msg, "anthropic request reached the mock");
    assert.equal(msg.apiKey, KEY);
    assert.equal((msg.body as { model?: string }).model, "claude-mock");
  });

  it("treats a successful seed as authoritative: removed models disappear", async () => {
    await pi(["--list-models", "litellm"], env);
    const saved = mock.options.models;
    mock.options.models = saved.filter((m) => m.id !== "beta");
    try {
      const r = await pi(["--list-models", "litellm"], env);
      assert.deepEqual([...listed(r.stdout).keys()].sort(), ["alpha", "claude-mock"]);
    } finally {
      mock.options.models = saved;
    }
  });

  it("keeps the saved list, quickly, when LiteLLM is down", async () => {
    await primeSavedList(env);
    const down = { ...env, PI_LITELLM_BASE_URL: "http://127.0.0.1:9/v1" };
    // A model whose baseUrl was saved still lists; the failed seed must not wipe it.
    const r = await pi(["--list-models", "litellm"], down);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([...listed(r.stdout).keys()].sort(), ["alpha", "beta", "claude-mock"]);
  });

  it("bounds startup by the seed timeout when LiteLLM hangs", async () => {
    await primeSavedList(env);
    const baseline = (await pi(["--list-models", "litellm"], { ...env, PI_LITELLM_SEED: "0" })).ms;
    mock.options.delayMs = 20_000;
    try {
      const r = await pi(["--list-models", "litellm"], { ...env, PI_LITELLM_SEED_TIMEOUT_MS: "1000" });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(listed(r.stdout).size, 3, "saved list still served");
      assert.ok(r.ms < baseline + 4_000, `startup took ${r.ms}ms (baseline ${baseline}ms)`);
    } finally {
      mock.options.delayMs = undefined;
    }
  });

  it("makes no requests with --offline or PI_LITELLM_SEED=0", async () => {
    await pi(["--offline", "--list-models", "litellm"], env);
    await pi(["--list-models", "litellm"], { ...env, PI_LITELLM_SEED: "0" });
    assert.equal(mock.requests.length, 0);
  });

  it("reads config from settings.json and the key from auth.json (/login)", async () => {
    writeSettings({
      litellm: { providerId: "gateway", name: "Gateway", baseUrl: mock.baseUrl, include: "^(alpha|beta)$" },
    });
    const auth = join(agentDir, "auth.json");
    writeFileSync(auth, JSON.stringify({ gateway: { type: "api_key", key: KEY } }));
    chmodSync(auth, 0o600);
    const r = await pi(["--list-models", "gateway"], {});
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([...listed(r.stdout, "gateway").keys()].sort(), ["alpha", "beta"]);
    const p = await pi(["-p", "--no-session", "--model", "gateway/beta", "say hi"], {});
    assert.equal(p.code, 0, p.stderr);
    assert.match(p.stdout, /mock reply/);
    assert.ok(mock.requests.every((q) => q.authorization === `Bearer ${KEY}` || q.apiKey === KEY));
  });

  it("fails loudly, without registering, on invalid config", async () => {
    const r = await pi(["--list-models", "litellm"], { ...env, PI_LITELLM_INCLUDE: "(" });
    assert.match(r.stderr, /litellm: litellm\.include is not a valid regular expression/);
    assert.equal(listed(r.stdout).size, 0);
  });
});
