/**
 * End-to-end: the pinned `pi` CLI loads the extension and a scripted mock model calls `ask`, in print,
 * JSON and RPC mode. Asserts on what the model is told. Each test gets a fresh HOME and agent dir.
 * The terminal view is covered by view.test.ts, and by hand (docs/TESTING.md).
 *
 * Run: npm run smoke
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PI = join(REPO, "node_modules/.bin/pi");
const TIMEOUT_MS = 60_000;

const QUESTIONS = [
  { id: "db", question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }] },
  { id: "extras", question: "Which extras?", multi: true, options: [{ label: "CI" }, { label: "Docs" }] },
];

interface Message {
  role: string;
  content: unknown;
}
interface ChatRequest {
  messages: Message[];
  tools?: { function: { name: string; description: string } }[];
}

/** A model that calls `ask` once, then replies "done". */
const requests: ChatRequest[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const request = JSON.parse(body) as ChatRequest;
  requests.push(request);
  const asked = request.messages.some((m) => m.role === "tool");
  const call = { name: "ask", arguments: JSON.stringify({ questions: QUESTIONS }) };
  const delta = asked
    ? { role: "assistant", content: "done" }
    : { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [d, finish] of [
    [delta, null],
    [{}, asked ? "stop" : "tool_calls"],
  ]) {
    const choices = [{ index: 0, delta: d, finish_reason: finish }];
    res.write(
      `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", model: "scripted", choices })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
});

/** What the model was told about its call. The answer must come back only as a tool result. */
function toolResult(): string {
  const last = requests.at(-1)?.messages ?? [];
  assert.deepEqual(
    last.filter((m) => m.role === "user").map((m) => text(m.content)),
    ["go"],
    "the answer must not become a user message",
  );
  const results = last.filter((m) => m.role === "tool");
  assert.equal(results.length, 1);
  return text(results[0]?.content);
}
const text = (content: unknown): string =>
  typeof content === "string" ? content : (content as { text?: string }[]).map((c) => c.text ?? "").join("");

let home: string;
let child: ChildProcess | undefined;

function pi(...args: string[]): ChildProcess {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("PI_") && !/_API_KEY$|_TOKEN$/.test(k)) env[k] = v;
  }
  Object.assign(env, { HOME: home, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1" });
  const extension = join(REPO, "extensions/ask/index.ts");
  child = spawn(PI, ["--no-session", "-e", extension, "--model", "scripted/scripted", ...args], {
    cwd: home,
    env,
    timeout: TIMEOUT_MS,
  });
  child.stderr?.pipe(process.stderr);
  return child;
}

async function output(p: ChildProcess): Promise<string> {
  p.stdin?.end();
  let out = "";
  for await (const chunk of p.stdout ?? []) out += chunk;
  return out;
}

/** Run one RPC turn, replying to each dialog in order; undefined dismisses it. Returns the dialogs. */
async function rpc(replies: (string | undefined)[]): Promise<{ method: string; title: string; options?: string[] }[]> {
  const p = pi("--mode", "rpc");
  const send = (message: object) => p.stdin?.write(`${JSON.stringify(message)}\n`);
  send({ type: "prompt", message: "go" });
  const dialogs = [];
  for await (const line of createInterface({ input: p.stdout ?? process.stdin })) {
    const event = JSON.parse(line);
    if (event.type === "agent_end") break;
    if (event.type !== "extension_ui_request" || !["select", "input"].includes(event.method)) continue;
    dialogs.push(event);
    const reply = replies.shift();
    const value = event.options?.find((o: string) => reply !== undefined && o.includes(reply)) ?? reply;
    send({ type: "extension_ui_response", id: event.id, ...(value === undefined ? { cancelled: true } : { value }) });
  }
  return dialogs;
}

describe("ask extension in the pinned pi", { timeout: 4 * TIMEOUT_MS }, () => {
  before(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    requests.length = 0;
    home = mkdtempSync(join(tmpdir(), "pi-ask-smoke-"));
    mkdirSync(join(home, "agent"));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const provider = { baseUrl, api: "openai-completions", apiKey: "sk-scripted", models: [{ id: "scripted" }] };
    writeFileSync(join(home, "agent/models.json"), JSON.stringify({ providers: { scripted: provider } }));
  });
  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((r) => child?.once("close", r));
      child.kill();
      await closed;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("print mode: tells the model nobody saw the question", async () => {
    assert.match(await output(pi("-p", "go")), /done/);
    assert.match(toolResult(), /^ask is unavailable: .*plain text.*end your turn\.$/);
  });

  it("JSON mode: the same, as an error result", async () => {
    const events = (await output(pi("--mode", "json", "go"))).trim().split("\n");
    const end = events.map((e) => JSON.parse(e)).find((e) => e.type === "tool_execution_end");
    assert.equal(end.isError, true);
    assert.match(toolResult(), /^ask is unavailable/);
  });

  it("RPC mode: asks through dialogs and returns the answers as the tool result", async () => {
    const dialogs = await rpc(["Postgres", "CI", "Other", "a Makefile", "Done"]);
    assert.deepEqual(
      dialogs.map((d) => d.method),
      ["select", "select", "select", "input", "select"],
    );
    const [head, db, extras] = toolResult().split("\n");
    assert.equal(head, "User answers:");
    assert.deepEqual(JSON.parse(db ?? "").selected, ["Postgres"]);
    assert.deepEqual(JSON.parse(extras ?? ""), {
      id: "extras",
      question: "Which extras?",
      selected: ["CI"],
      other: "a Makefile",
    });
  });

  it("RPC mode: a dismissed question is a decline, whatever was answered before it", async () => {
    await rpc(["Postgres", undefined]);
    assert.match(toolResult(), /^The user declined to answer/);
    assert.doesNotMatch(toolResult(), /Postgres/);
  });
});
