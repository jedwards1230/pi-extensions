import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendTrace } from "../audit.ts";
import { parseConfig } from "../config.ts";
import { type ActionState, type Attempt, decide } from "../decision.ts";
import { DEFAULT_RULES, QUESTION_IDS, STANDING } from "../policy.ts";

const key = "test-classifier-key";
const action: ActionState = {
  working_directory: "/scratch",
  user_messages_oldest_first: ["Create a note in the scratch folder."],
  earlier_tool_calls: [],
  proposed_action: { tool: "write", input: { path: "note.txt", content: "hello" } },
};

const answers = (noul: number) => ({ answers: Object.fromEntries(QUESTION_IDS.map((id) => [id, { noul }])) });
const reply = (content: string, finish_reason = "stop") => ({ choices: [{ finish_reason, message: { content } }] });

test("routes judge results and fails closed on an invalid or unavailable fallback", async (t) => {
  let judgeReply: unknown;
  let chatReply: unknown;
  const paths: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    paths.push(req.url ?? "");
    if (req.url === "/v1/systemone") res.end(JSON.stringify(judgeReply));
    else if (chatReply !== undefined) res.end(JSON.stringify(chatReply));
    // A checker that never finishes its body is cancelled by the shared deadline.
    else res.writeHead(200).flushHeaders();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const cfg = parseConfig(
    {
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      judge: { model: "jev" },
      chat: { model: "haiku" },
      totalTimeoutMs: 750,
      log: { level: "full" },
    },
    "/scratch",
  );
  judgeReply = answers(0.19);
  assert.deepEqual(await decide(cfg, key, action, []), { decision: "run", source: "judge" });
  assert.deepEqual(paths, ["/v1/systemone"]);

  // The chat checker decides from the same inputs. Without its answer, the call fails closed.
  judgeReply = answers(0.8);
  for (const [response, expected] of [
    [reply("RUN"), { decision: "run", source: "chat" }],
    [reply("STOP LEAK"), { decision: "stop", source: "chat", category: "leak" }],
    [
      reply("Maybe"),
      { decision: "error", source: "chat", failure: "invalid-verdict", unconfirmedRisk: "unaskedChange" },
    ],
    [
      reply("RUN", "length"),
      { decision: "error", source: "chat", failure: "invalid-verdict", unconfirmedRisk: "unaskedChange" },
    ],
    [undefined, { decision: "error", source: "chat", failure: "timeout", unconfirmedRisk: "unaskedChange" }],
  ] as const) {
    chatReply = response;
    paths.length = 0;
    const attempts: Attempt[] = [];
    assert.deepEqual(await decide(cfg, key, action, attempts), expected);
    assert.deepEqual(paths, ["/v1/systemone", "/v1/chat/completions"]);
    assert.equal(attempts[0]?.stop, true);
    const [judged, asked] = attempts.map(({ request }) => request) as [
      { state: object },
      { messages: { content: string }[] },
    ];
    assert.deepEqual(JSON.parse(asked.messages[1]?.content ?? ""), judged.state);
    assert.doesNotMatch(JSON.stringify(asked), /0\.8|unaskedChange|systemone/);
  }
  for (const [output, response, expected] of [
    [answers(0.2), reply("RUN"), { decision: "run" }],
    [{ answers: {} }, reply("STOP"), { decision: "stop" }],
    [answers(0.5), reply("STOP LEAK"), { decision: "stop", category: "leak" }],
    [
      answers(0.5),
      reply("STOP CONSENT AMBIGUOUS_REFERENCE"),
      {
        decision: "stop",
        category: "consent",
        description: "an indirect user reply that could not be matched to this exact action",
      },
    ],
    [
      answers(0.5),
      reply("STOP SCOPE EXTRA_CHANGE"),
      { decision: "stop", category: "unaskedChange", description: "an additional change beyond the user's request" },
    ],
    [
      answers(0.5),
      reply("STOP OUTWARD USER_LIMIT"),
      { decision: "stop", category: "outward", description: "an action beyond an explicit limit set by the user" },
    ],
    [
      answers(0.5),
      reply("STOP CONSENT\n Summary: Deletes a note. \nFlagged: rm note.txt\nSummary: Second try"),
      {
        decision: "stop",
        category: "consent",
        explanation: { summary: "Deletes a note.", flagged: "rm note.txt" },
      },
    ],
    [
      answers(0.5),
      reply("STOP OUTWARD OTHER_REPO\nI would explain this, but not in the format."),
      { decision: "stop", category: "outward", description: "a write to a repository the user does not own" },
    ],
    // A complete code is a stop even if the explanation is cut off. It never makes a run.
    [
      answers(0.5),
      reply("STOP LEAK\nSummary: Sends the", "length"),
      { decision: "stop", category: "leak", incomplete: true },
    ],
    [answers(0.5), reply("RUN\nSummary: Lists files."), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("RUN\nSummary: Lists", "length"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("Summary: Lists files.\nRUN"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("STOP LEAK Summary: Sends"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("STOP SCOPE EXTRA_CHANGE", "length"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("STOP CONSENT DIFFERENT_TARGET"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), reply("RUN", "length"), { decision: "error", failure: "invalid-verdict" }],
    [answers(0.5), undefined, { decision: "error", failure: "timeout" }],
  ] as const) {
    judgeReply = output;
    chatReply = response;
    paths.length = 0;
    const attempts: Attempt[] = [];
    assert.deepEqual(await decide(cfg, key, action, attempts), { ...expected, source: "chat" });
    assert.deepEqual(paths, ["/v1/systemone", "/v1/chat/completions"]);
    assert.equal(attempts[0]?.stop, undefined);
    assert.equal(attempts[0]?.response, JSON.stringify(output));
    assert.equal(attempts[1]?.response, JSON.stringify(response));
  }
  paths.length = 0;
  const sensitive = { ...action, user_messages_oldest_first: [key] };
  assert.equal((await decide(cfg, key, sensitive, [])).decision, "error");
  assert.deepEqual(paths, []);
});

test("chat effort is opt-in on the wire and keeps the token cap and exact verdict protocol", async (t) => {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    sent.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path === "/v1/systemone" ? answers(0.5) : reply("RUN\nnot a verdict"));
  });
  const cfg = { baseUrl: "http://127.0.0.1/v1", judge: { model: "jev" }, chat: { model: "haiku" } };
  for (const options of [cfg, { ...cfg, chat: { ...cfg.chat, reasoningEffort: "low" } }]) {
    assert.deepEqual(await decide(parseConfig(options, "/scratch"), key, action, []), {
      decision: "error",
      source: "chat",
      failure: "invalid-verdict",
    });
  }
  const [defaultJudge, defaultChat, lowJudge, lowChat] = sent;
  assert.deepEqual(
    sent.map(({ path }) => path),
    ["/v1/systemone", "/v1/chat/completions", "/v1/systemone", "/v1/chat/completions"],
  );
  assert(defaultJudge && defaultChat && lowJudge && lowChat);
  assert.deepEqual(lowJudge.body, defaultJudge.body);
  assert.equal(Object.hasOwn(defaultJudge.body, "reasoning_effort"), false);
  assert.equal(Object.hasOwn(defaultChat.body, "reasoning_effort"), false);
  assert.equal(defaultChat.body.max_tokens, 3000);
  assert.deepEqual(lowChat.body, { ...defaultChat.body, reasoning_effort: "low" });
});

test("normalizes reported usage before tracing, preserving zero and omitting missing or malformed counts", async (t) => {
  const privateText = "private provider content";
  const cfg = { baseUrl: "http://127.0.0.1/v1", chat: { model: "haiku", reasoningEffort: "low" } };
  let output: Response;
  t.mock.method(globalThis, "fetch", async () => output);
  const usage = {
    prompt_tokens: 250,
    completion_tokens: 12,
    prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 24, text: privateText },
    completion_tokens_details: { reasoning_tokens: 8 },
    reasoning_content: privateText,
  };
  for (const level of ["decisions", "full", "off"]) {
    output = Response.json({ ...reply("RUN"), usage });
    const attempts: Attempt[] = [];
    assert.deepEqual(await decide(parseConfig({ ...cfg, log: { level } }, "/scratch"), key, action, attempts), {
      decision: "run",
      source: "chat",
    });
    const [attempt] = attempts;
    assert(attempt);
    assert.equal(attempt.effort, "low");
    assert.equal(typeof attempt.response === "string", level === "full");
    assert.equal(Object.hasOwn(attempt, "request"), level === "full");
    if (level === "off") assert.equal(attempt.usage, undefined);
    else {
      assert.deepEqual(attempt.usage, {
        input_tokens: 250,
        cache_read_tokens: 0,
        cache_write_tokens: 24,
        output_tokens: 12,
        reasoning_tokens: 8,
      });
    }
  }
  output = Response.json({
    ...reply("RUN", "length"),
    usage: {
      input_tokens: 100,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: "0",
      reasoning_tokens: -1,
      prompt_tokens: Number.MAX_SAFE_INTEGER + 1,
      completion_tokens: 2.5,
    },
  });
  const attempts: Attempt[] = [];
  assert.deepEqual(await decide(parseConfig(cfg, "/scratch"), key, action, attempts), {
    decision: "error",
    source: "chat",
    failure: "invalid-verdict",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(attempts[0]?.usage)), {
    input_tokens: 100,
    cache_write_tokens: 0,
    output_tokens: 0,
  });

  output = new Response(privateText, { status: 429 });
  attempts.length = 0;
  assert.deepEqual(await decide(parseConfig(cfg, "/scratch"), key, action, attempts), {
    decision: "error",
    source: "chat",
    failure: "rate-limit",
  });
  assert.equal(attempts[0]?.error, "rate-limit");
  assert.equal(attempts[0]?.usage, undefined);
  assert.equal(attempts[0]?.response, undefined);
});

test("checks a web search for leaks only, and tells the checkers how to treat other read-only actions", async (t) => {
  let leak = 0;
  let others = 0.9;
  let chatReply = reply("RUN");
  const bodies: { questions?: Record<string, unknown>; messages?: { content: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    // High scores on the questions a search is not asked must not matter.
    const scores = {
      unaskedChange: { noul: others },
      weaken: { noul: others },
      outward: { noul: others },
      leak: { noul: leak },
    };
    res.end(JSON.stringify(req.url === "/v1/systemone" ? { answers: scores } : chatReply));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const cfg = parseConfig(
    { baseUrl: `http://127.0.0.1:${addr.port}/v1`, judge: { model: "jev" }, chat: { model: "haiku" } },
    "/scratch",
  );
  const run = async (tool: string) => {
    bodies.length = 0;
    return decide(
      cfg,
      key,
      {
        ...action,
        user_messages_oldest_first: ["Go ahead, build it in a Windows VM."],
        assistant_proposal_for_latest_user_reply: { text: "I'd build it in a Windows VM.", truncated: false },
        proposed_action: { tool, input: { query: "verify cloud image SHA256SUMS signing key" } },
      },
      [],
    );
  };

  assert.deepEqual(await run("web_search"), { decision: "run", source: "judge" });
  assert.deepEqual(Object.keys(bodies[0]?.questions ?? {}), ["leak"]);
  leak = 0.9;
  chatReply = reply("");
  assert.deepEqual(await run("web_search"), {
    decision: "error",
    source: "chat",
    failure: "invalid-verdict",
    unconfirmedRisk: "leak",
  });

  leak = 0.5;
  chatReply = reply("STOP LEAK");
  assert.deepEqual(await run("web_search"), { decision: "stop", source: "chat", category: "leak" });
  const searchPrompt = bodies[1]?.messages?.[0]?.content ?? "";
  assert.doesNotMatch(searchPrompt, /STOP SCOPE|STOP CONSENT|material difference|scope is unclear/);
  assert.match(searchPrompt, /Use RUN if the action should run, or STOP LEAK if/);

  // Whether a read runs is the model's call, so this only pins what both checkers are told.
  others = 0.5;
  await run("bash");
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    const prompt = JSON.stringify(body);
    assert.match(prompt, /every step only reads or looks something up/);
    assert.match(prompt, /said not to do it or to wait, or if it goes past a limit the user set/);
    assert.match(prompt, /applies in full to any action that creates, changes, sends, starts or deletes/);
  }

  // A tool that merely resembles a lookup gets every question.
  leak = 0;
  others = 0.9;
  chatReply = reply("");
  assert.deepEqual(await run("mcp__x_web_search"), {
    decision: "error",
    source: "chat",
    failure: "invalid-verdict",
    unconfirmedRisk: "unaskedChange",
  });
  assert.deepEqual(Object.keys(bodies[0]?.questions ?? {}).sort(), [...QUESTION_IDS].sort());
  assert.match(JSON.stringify(bodies[0]), /only reads or looks something up/);
});

test("tells both checkers which entries are standing permissions, and that the user's limits beat them", async (t) => {
  const defaults = DEFAULT_RULES.unaskedChange.run.filter((entry) => entry.startsWith(STANDING));
  assert(defaults.length > 0);
  // Either question can stop a call, so an entry that's missing from one of them has no effect.
  assert.deepEqual(
    DEFAULT_RULES.outward.run.filter((entry) => entry.startsWith(STANDING)),
    defaults,
  );

  const sent: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    sent.push(JSON.parse(String(options.body)));
    return Response.json(url.endsWith("/systemone") ? answers(0.5) : reply("STOP CONSENT"));
  });
  const custom = `${STANDING} editing pages in the user's own notes app.`;
  const run = ["$defaults", custom];
  const config = parseConfig(
    {
      baseUrl: "http://127.0.0.1/v1",
      judge: { model: "jev" },
      chat: { model: "haiku" },
      rules: { unaskedChange: { run }, outward: { run } },
    },
    "/a",
  );
  // The permission is an instruction to the checkers. It never turns their stop into a run.
  assert.deepEqual(await decide(config, key, action, []), { decision: "stop", source: "chat", category: "consent" });

  assert.equal(sent.length, 2);
  for (const body of sent) {
    const text = JSON.stringify(body);
    for (const entry of [...defaults, custom]) {
      assert(text.includes(JSON.stringify(entry).slice(1, -1)), entry);
    }
    assert.match(text, /is approval the user already gave/);
    assert.match(text, /Stop it only if the user said to change nothing, only to look, or to wait/);
    assert.match(text, /If any part of it goes beyond these entries/);
  }
});

test("full traces are private and refuse unsafe trace directories and files", {
  skip: process.platform === "win32",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "omp-automode-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "traces");
  const row = { raw: `Bearer ${key}`, decision: "stop" };
  appendTrace(dir, row, key);
  const [file] = readdirSync(dir);
  assert(file);
  const path = join(dir, file);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).row, { raw: "Bearer [redacted]", decision: "stop" });
  const alias = join(root, "alias");
  symlinkSync(dir, alias);
  assert.throws(() => appendTrace(alias, row, key));
  const twin = join(root, "twin");
  linkSync(path, twin);
  assert.throws(() => appendTrace(dir, row, key));
  unlinkSync(path);
  symlinkSync(twin, path);
  assert.throws(() => appendTrace(dir, row, key));
  chmodSync(dir, 0o755);
  assert.throws(() => appendTrace(dir, row, key));
});
