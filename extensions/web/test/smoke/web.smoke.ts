/**
 * End-to-end: the pinned `pi` CLI installs this repo as a local Pi package and runs `pi -p`
 * against a scripted mock model (a models.json provider) that calls web_search and web_fetch.
 * The tools talk to a mock SearXNG / web server. Each test gets a fresh HOME and agent dir.
 *
 * Run: npm run smoke
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type MockWeb, startMockWeb } from "../mock-web.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PI = join(REPO, "node_modules/.bin/pi");
const PINNED_PI = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).devDependencies[
  "@earendil-works/pi-coding-agent"
] as string;

type Step = { tool: string; args: Record<string, unknown> } | { reply: true };

interface ChatRequest {
  messages: { role: string; content: unknown }[];
  tools?: { function?: { name?: string } }[];
}

/** An OpenAI-compatible model that follows `script`, one step per assistant turn. */
class ScriptedModel {
  script: Step[] = [];
  requests: ChatRequest[] = [];
  private server?: Server;
  url = "";

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const body = JSON.parse(await read(req)) as ChatRequest;
      this.requests.push(body);
      const turn = body.messages.filter((m) => m.role === "assistant").length;
      const step = this.script[turn] ?? { reply: true };
      if ("tool" in step) return toolCall(res, `call_${turn}`, step.tool, step.args);
      // Echo every tool result so the test can read them from pi's stdout.
      const results = body.messages.filter((m) => m.role === "tool").map((m) => contentText(m.content));
      return text(res, results.length > 0 ? results.join("\n=====\n") : "no tools called");
    });
    await new Promise<void>((r) => this.server?.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  toolNames(): string[] {
    return (this.requests[0]?.tools ?? []).map((t) => t.function?.name ?? "").sort();
  }

  close(): Promise<void> {
    return new Promise((r) => {
      this.server?.closeAllConnections();
      this.server?.close(() => r());
    });
  }
}

async function read(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p as { text?: string }).text ?? "").join("");
  return "";
}

const chunk = (delta: unknown, finish: string | null = null) => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: 0,
  model: "scripted",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

function sse(res: ServerResponse, events: unknown[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end("data: [DONE]\n\n");
}

function toolCall(res: ServerResponse, id: string, name: string, args: Record<string, unknown>): void {
  sse(res, [
    chunk({ role: "assistant", content: null }),
    chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
    chunk({}, "tool_calls"),
  ]);
}

function text(res: ServerResponse, t: string): void {
  sse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: t }), chunk({}, "stop")]);
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let home: string;
let agentDir: string;
let pkg: string;

function pi(args: string[], env: Record<string, string> = {}, timeoutMs = 60_000): Promise<RunResult> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("PI_") || /_API_KEY$|_TOKEN$/.test(k)) continue;
    clean[k] = v;
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn(PI, args, {
      cwd: home,
      // The package also ships the litellm extension; keep it off the network here.
      env: { ...clean, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_LITELLM_SEED: "0", ...env },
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
      resolvePromise({ code, stdout, stderr });
    });
  });
}

const ask = (env: Record<string, string>) => pi(["-p", "--no-session", "--model", "scripted/scripted", "go"], env);

describe(`web extension in pi ${PINNED_PI}`, () => {
  let model: ScriptedModel;
  let web: MockWeb;

  before(async () => {
    assert.ok(existsSync(PI), `pi binary missing at ${PI}; run npm ci`);
    pkg = mkdtempSync(join(tmpdir(), "pi-web-smoke-pkg-"));
    cpSync(join(REPO, "package.json"), join(pkg, "package.json"));
    cpSync(join(REPO, "extensions"), join(pkg, "extensions"), {
      recursive: true,
      filter: (src) => !src.split("/").includes("test"),
    });
    model = new ScriptedModel();
    await model.start();
    web = await startMockWeb();
  });
  after(async () => {
    await model.close();
    await web.close();
    rmSync(pkg, { recursive: true, force: true });
  });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "pi-web-smoke-"));
    agentDir = join(home, "agent");
    mkdirSync(agentDir);
    model.requests.length = 0;
    web.requests.length = 0;
    web.pages.clear();
    web.searxng = {};
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          scripted: {
            baseUrl: model.url,
            api: "openai-completions",
            apiKey: "sk-scripted",
            compat: { supportsStore: false },
            models: [{ id: "scripted" }],
          },
        },
      }),
    );
    const install = await pi(["install", pkg]);
    assert.equal(install.code, 0, `pi install failed:\n${install.stdout}\n${install.stderr}`);
  });

  it("declares only web_fetch when no search backend is configured", async () => {
    model.script = [];
    const r = await ask({});
    assert.equal(r.code, 0, r.stderr);
    assert.ok(model.toolNames().includes("web_fetch"), model.toolNames().join(","));
    assert.ok(!model.toolNames().includes("web_search"));
  });

  it("searches SearXNG and fetches a page through the real tool loop", async () => {
    web.searxng.results = [{ title: "Smoke Result", url: `${web.url}/doc`, content: "a snippet" }];
    web.pages.set("/doc", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: "<html><head><title>Doc</title></head><body><main><h1>Hello from the doc</h1><p>Body text.</p></main></body></html>",
      gzip: true,
    });
    model.script = [
      { tool: "web_search", args: { query: "smoke query", count: 3 } },
      { tool: "web_fetch", args: { url: `${web.url}/doc` } },
    ];
    const r = await ask({ PI_WEB_SEARXNG_URL: web.url, PI_WEB_FETCH_ALLOW_PRIVATE: "1" });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(model.toolNames().includes("web_search"));
    assert.match(r.stdout, /Search results for "smoke query" \(via searxng\)/);
    assert.match(r.stdout, /1\. Smoke Result/);
    assert.match(r.stdout, /Title: Doc/);
    assert.match(r.stdout, /# Hello from the doc\n\nBody text\./);
    assert.equal(web.requests.find((q) => q.path === "/search")?.query.get("format"), "json");
  });

  it("refuses a private address by default and reports it to the model", async () => {
    web.pages.set("/doc", { headers: { "content-type": "text/plain" }, body: "secret" });
    model.script = [{ tool: "web_fetch", args: { url: `${web.url}/doc` } }];
    const r = await ask({});
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /non-public address/);
    assert.equal(web.requests.length, 0);
  });

  it("reads its config from settings.json", async () => {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        ...JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")),
        web: { searxngUrl: web.url },
      }),
    );
    web.searxng.results = [{ title: "From settings", url: "https://example.com/", content: "" }];
    model.script = [{ tool: "web_search", args: { query: "q" } }];
    const r = await ask({});
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /1\. From settings/);
  });
});
