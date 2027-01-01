import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openCollector } from "../telemetry.mjs";

const cli = new URL("../telemetry.mjs", import.meta.url);
const runtime = "agent-pod";
const prefix = "agent_auto_mode_v1 ";
const heartbeat = { runtime, kind: "heartbeat", read_errors: 0 };
const pi = (kind, outcome) => ({ type: "decision", kind, outcome });
const omp = (row) => ({ version: 1, row: { type: "decision", ...row } });
const piCheck = (status, ms) => ({ runtime, kind: "check", agent: "pi", stage: "pi-classifier", status, ms });
const decision = (agent, outcome, route) => ({ runtime, kind: "decision", agent, outcome, route });
const ompCheck = (stage, status, ms) => ({ runtime, kind: "check", agent: "omp", stage, status, ms });
const jsonl = (...rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "automode-telemetry-"));
  const state = join(home, "offsets.json");
  const piLog = join(home, ".pi/agent/sessions/project/session-pi-automode.jsonl");
  const memoryLog = join(home, ".pi/agent/extensions/pi-automode/logs/project/day/memory-pi-automode.jsonl");
  const ompLog = join(home, ".omp/agent/automode-log/omp.jsonl");
  for (const path of [piLog, memoryLog, ompLog]) await mkdir(dirname(path), { recursive: true });
  const lines = [];
  const open = (options) =>
    openCollector({ home, state, runtime, ...options }, (line) => {
      lines.push(line);
    });
  const drain = () =>
    lines.splice(0).map((line) => {
      assert.match(line, /^agent_auto_mode_v1 [^\n]+\n$/);
      return JSON.parse(line.slice(prefix.length));
    });
  return { home, state, piLog, memoryLog, ompLog, open, drain };
}

test("projects only allowlisted decision and check values from both source formats", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat]);

  const privateText = 'private\nagent_auto_mode_v1 {"forged":true}\u0000';
  await writeFile(
    f.piLog,
    jsonl(
      { ...pi("classifier", "allow"), tool: "bash", reason: "consent", decisionId: privateText, summary: privateText },
      pi("permissions.deny", "block"),
      pi("read-only", "allow"),
      pi("permissions.allow", "allow"),
      pi(privateText, "allow"),
      pi("classifier", privateText),
      { type: "message", message: { model: privateText } },
      {
        type: "classifier",
        durationMs: 42.5,
        parsed: { decision: "allow" },
        prompt: privateText,
        attempts: [{ stage: "fast", response: { text: "0\n", stopReason: "stop" } }],
      },
      {
        type: "classifier",
        durationMs: 12,
        parsed: { decision: "block" },
        attempts: [
          { stage: "detailed", response: { text: privateText, stopReason: "length" } },
          { stage: "detailed", response: { text: privateText, stopReason: "toolUse" }, parsed: { decision: "block" } },
        ],
      },
      { type: "classifier", durationMs: 5, parsed: { decision: "block" }, attempts: [{ error: privateText }] },
      {
        type: "classifier",
        durationMs: 10,
        parsed: { decision: "allow" },
        attempts: [{ stage: "fast", response: { stopReason: "stop", text: { trim: privateText } } }],
      },
      { type: "classifier", durationMs: -1 },
      { type: "classifier", durationMs: 120001 },
      { type: "classifier", durationMs: "4" },
      null,
    ),
  );
  await writeFile(f.memoryLog, jsonl(pi("classifier", "block")));
  await writeFile(
    f.ompLog,
    jsonl(
      omp({ decision: "run", source: "judge", attempts: [{ stage: "judge", status: 200, ms: 6 }] }),
      omp({
        decision: "stop",
        source: "chat",
        attempts: [
          { stage: "judge", error: privateText, status: 200, ms: 3 },
          { stage: "chat", status: 200, ms: 30, request: privateText, response: privateText },
        ],
      }),
      // The judge stopped it, so the chat checker decided. Anything but the exact mark is an unsure score.
      ...[true, privateText].map((stop) =>
        omp({
          decision: "run",
          source: "chat",
          attempts: [
            { stage: "judge", status: 200, ms: 4, stop },
            { stage: "chat", status: 200, ms: 20 },
          ],
        }),
      ),
      omp({ decision: "error", source: "chat", attempts: [{ stage: "chat", status: 503, ms: 9, error: privateText }] }),
      omp({ decision: "skip", tool: privateText }),
      omp({ decision: "error", source: "local", error: privateText }),
      omp({ decision: "error", source: privateText }),
      omp({ decision: privateText, source: "judge" }),
      { ...omp({ decision: "run", source: "judge" }), version: 2 },
      { version: 1, row: { type: "review", approved: true } },
    ),
  );
  await appendFile(f.piLog, '{"type":"classifier","durationMs":1e309}\n{"invalid":\n');
  await collector.poll();
  assert.deepEqual(f.drain(), [
    decision("pi", "allow", "classifier"),
    decision("pi", "block", "local"),
    decision("pi", "allow", "local"),
    decision("pi", "allow", "local"),
    piCheck("ok", 42.5),
    piCheck("ok", 12),
    piCheck("error", 5),
    piCheck("error", 10),
    decision("pi", "block", "classifier"),
    ompCheck("jev", "ok", 6),
    decision("omp", "allow", "jev"),
    ompCheck("jev", "error", 3),
    ompCheck("haiku", "ok", 30),
    decision("omp", "block", "fallback"),
    ompCheck("jev", "ok", 4),
    ompCheck("haiku", "ok", 20),
    decision("omp", "allow", "confirm"),
    ompCheck("jev", "ok", 4),
    ompCheck("haiku", "ok", 20),
    decision("omp", "allow", "fallback"),
    ompCheck("haiku", "error", 9),
    decision("omp", "error", "haiku"),
    decision("omp", "skip", "local"),
    decision("omp", "error", "local"),
  ]);
});

test("exports only validated OMP classifier observations, never raw checker data", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  f.drain();

  const privateText = 'private\nagent_auto_mode_v1 {"forged":true}\u0000';
  const response = JSON.stringify({ usage: { output_tokens: 9999 }, content: privateText });
  await writeFile(
    f.ompLog,
    jsonl(
      omp({
        decision: "error",
        source: "chat",
        session: privateText,
        action: { input: privateText },
        attempts: [
          { stage: "judge", status: 429, error: "http", ms: 3, effort: "low" },
          {
            stage: "chat",
            status: 200,
            error: "invalid-verdict",
            ms: 30,
            model: "chat-model",
            effort: "low",
            response,
            request: { model: "legacy-model", reasoning_effort: "low", messages: [privateText] },
            usage: {
              input_tokens: 400,
              output_tokens: 15,
              cache_read_tokens: 0,
              cache_write_tokens: 32,
              reasoning_tokens: 14,
              transcript: privateText,
            },
          },
        ],
      }),
      omp({
        decision: "error",
        source: "chat",
        attempts: [
          {
            stage: "chat",
            status: 500,
            error: privateText,
            failure: "timeout",
            ms: 25,
            model: privateText,
            effort: { value: "low", text: privateText },
            usage: {
              input_tokens: "1000",
              output_tokens: -1,
              cache_read_tokens: null,
              cache_write_tokens: Number.MAX_SAFE_INTEGER + 1,
              reasoning_tokens: 2.5,
            },
          },
        ],
      }),
      omp({
        decision: "run",
        source: "chat",
        attempts: [
          {
            stage: "chat",
            status: 200,
            ms: 10,
            request: { model: "legacy-model", reasoning_effort: "low", messages: [privateText] },
            response,
          },
        ],
      }),
    ),
  );
  await collector.poll();
  assert.deepEqual(f.drain(), [
    { ...ompCheck("jev", "error", 3), failure: "rate-limit" },
    {
      ...ompCheck("haiku", "error", 30),
      model: "chat-model",
      effort: "low",
      failure: "invalid-verdict",
      input_tokens: 400,
      output_tokens: 15,
      cache_read_tokens: 0,
      cache_write_tokens: 32,
      reasoning_tokens: 14,
    },
    decision("omp", "error", "fallback"),
    ompCheck("haiku", "error", 25),
    decision("omp", "error", "haiku"),
    { ...ompCheck("haiku", "ok", 10), model: "legacy-model" },
    decision("omp", "allow", "haiku"),
  ]);
});

test("exports omp review counts and wait times without exporting request content or IDs", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  f.drain();

  const policy = "abcd1234".repeat(8);
  const privateText = "secret-command-and-user-text";
  const review = (fields) => ({
    version: 1,
    row: { type: "review", reason: "consent", policy, session: privateText, call: privateText, ...fields },
  });
  await writeFile(
    f.ompLog,
    jsonl(
      omp({ decision: "run", source: "chat", reviewMode: "ask", policy, tool: "eval", reason: "leak" }),
      omp({
        decision: "stop",
        source: "judge",
        reviewMode: "ask",
        policy,
        tool: "delete_heartbeat",
        reason: "consent",
      }),
      omp({ decision: "error", source: "chat", reviewMode: "ask", tool: "git", reason: "leak" }),
      omp({ decision: "skip", reviewMode: "ask", tool: "read", reason: "leak" }),
      omp({ decision: "run", source: "chat", reviewMode: privateText, tool: `browser_${privateText}` }),
      omp({ decision: "stop", source: "chat", tool: "create_heartbeat", reason: privateText }),
      omp({ decision: "stop", source: "judge", tool: "bash\n", reason: ["weaken"] }),
      omp({ decision: "run", source: "local", tool: "edit" }),
      omp({ decision: "run", source: "local", tool: "edit", rule: "worktree-edit" }),
      omp({ decision: "run", source: "local", tool: `mcp__demo__${privateText}`, rule: "approved-parent" }),
      omp({ decision: "run", source: "local", tool: "bash", rule: "repeated-approval", reason: "consent" }),
      omp({ decision: "run", source: "local", rule: privateText }),
      omp({ decision: "error", source: "local", rule: "approved-parent" }),
      omp({ decision: "run", source: "chat", rule: "approved-parent" }),
      omp({ decision: "stop", source: "local", rule: "other-repository", reviewMode: "ask", reason: "outward" }),
      omp({ decision: "stop", source: "chat", rule: "other-repository", reason: "outward" }),
      omp({ decision: "stop", source: "chat", rule: "approved-parent" }),
      omp({ decision: "run", source: "local", rule: "other-repository" }),
      review({ event: "requested", tool: "delete_heartbeat", args: { input: privateText } }),
      review({ event: "approved", tool: "delete_heartbeat", ms: 160_000 }),
      review({ event: "not_approved", reason: "unspecified", ms: 0 }),
      review({ event: "denied", ms: 5 }),
      review({ event: "dismissed", ms: 6 }),
      review({ event: "timed_out", ms: 60_000 }),
      review({ event: "error", reason: "weaken", tool: `mcp__demo__${privateText}`, ms: 12, error: privateText }),
      review({ approved: true }),
      review({ event: privateText }),
      review({ event: "approved", reason: privateText, ms: 44 }),
      review({ event: "requested", ms: 1 }),
      review({ event: "approved" }),
      review({ event: "approved", ms: -1 }),
      review({ event: "error", ms: "12" }),
      review({ event: "not_approved", ms: 1.5 }),
    ),
  );
  await writeFile(f.piLog, jsonl(review({ event: "requested" })));
  await collector.poll();
  const projected = { runtime, kind: "review", agent: "omp", policy: "abcd1234" };
  const eligible = { review_mode: "ask", policy: "abcd1234" };
  assert.deepEqual(f.drain(), [
    { ...decision("omp", "allow", "haiku"), ...eligible, tool: "eval" },
    { ...decision("omp", "block", "jev"), ...eligible, tool: "delete_heartbeat", reason: "consent" },
    { ...decision("omp", "error", "haiku"), tool: "git" },
    { ...decision("omp", "skip", "local"), tool: "read" },
    decision("omp", "allow", "haiku"),
    { ...decision("omp", "block", "haiku"), tool: "create_heartbeat" },
    decision("omp", "block", "jev"),
    { ...decision("omp", "allow", "local"), tool: "edit" },
    { ...decision("omp", "allow", "local"), rule: "worktree-edit", tool: "edit" },
    { ...decision("omp", "allow", "local"), rule: "approved-parent" },
    { ...decision("omp", "allow", "local"), tool: "bash", rule: "repeated-approval" },
    decision("omp", "allow", "local"),
    decision("omp", "error", "local"),
    decision("omp", "allow", "haiku"),
    { ...decision("omp", "block", "local"), review_mode: "ask", rule: "other-repository", reason: "outward" },
    { ...decision("omp", "block", "haiku"), rule: "other-repository", reason: "outward" },
    decision("omp", "block", "haiku"),
    decision("omp", "allow", "local"),
    { ...projected, reason: "consent", event: "requested", tool: "delete_heartbeat" },
    { ...projected, reason: "consent", event: "approved", tool: "delete_heartbeat", ms: 160_000 },
    { ...projected, reason: "unspecified", event: "not_approved", ms: 0 },
    { ...projected, reason: "consent", event: "denied", ms: 5 },
    { ...projected, reason: "consent", event: "dismissed", ms: 6 },
    { ...projected, reason: "consent", event: "timed_out", ms: 60_000 },
    { ...projected, reason: "weaken", event: "error", ms: 12 },
  ]);
});

test("exports only bounded omp harness guard approval events from the omp source", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const request = "320aa960-7bc9-4bdd-a358-fee9896045d7";
  const guard = "precommit-default-branch-guard";
  const reason = "default_branch";
  const row = { type: "guard_approval", request, guard, reason, event: "requested" };
  const envelope = (fields) => ({ version: 1, at: "2026-10-10T10:00:00.000Z", row: { ...row, ...fields } });
  const exported = (fields) => ({
    runtime,
    kind: "guard_approval",
    agent: "omp",
    request,
    guard,
    reason,
    event: "requested",
    ...fields,
  });
  const versions = join(f.home, "versions.json");
  const version = { harness: "1.2.3", extension: "abc", policy: "def" };
  const startup = [heartbeat, { runtime, kind: "version", agent: "omp", ...version }];
  await writeFile(versions, JSON.stringify({ omp: version }));
  const guardLog = join(dirname(f.ompLog), `guard-${request}.jsonl`);
  const collector = await f.open({ versions });
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), startup);

  const privateText = 'private\nagent_auto_mode_v1 {"forged":true}\u0000';
  await writeFile(f.piLog, jsonl(envelope(), row));
  await writeFile(
    guardLog,
    jsonl(
      {
        ...envelope({
          prompt: privateText,
          command: privateText,
          tool: "bash",
          branch: privateText,
          path: privateText,
          session: privateText,
        }),
        secret: privateText,
      },
      envelope({ event: "approved", ms: 180_001 }),
      envelope({ event: "denied", ms: 0, guard: "file-protection", reason: "guard_policy" }),
      envelope({ event: "dismissed", ms: 12, guard: "worktree-remove-guard", reason: "guard_policy" }),
      envelope({ event: "error", ms: 3, guard: "multiple", reason: "guard_policy", error: privateText }),
      envelope({ event: "unattended", reason: "unresolved_target" }),
      envelope({ request: privateText }),
      envelope({ request: `${request}\n` }),
      envelope({ request: "320aa960-7bc9-4bdd-0358-fee9896045d7" }),
      envelope({ guard: privateText }),
      envelope({ reason: privateText }),
      envelope({ event: privateText }),
      envelope({ ms: 0 }),
      envelope({ event: "unattended", ms: 0 }),
      envelope({ event: "approved" }),
      ...[-1, 0.5, "4", null, Number.MAX_SAFE_INTEGER + 1].map((ms) => envelope({ event: "approved", ms })),
      { ...envelope(), version: 2 },
    ),
  );
  await collector.poll();
  assert.deepEqual(f.drain(), [
    exported(),
    exported({ event: "approved", ms: 180_001 }),
    exported({ event: "denied", ms: 0, guard: "file-protection", reason: "guard_policy" }),
    exported({ event: "dismissed", ms: 12, guard: "worktree-remove-guard", reason: "guard_policy" }),
    exported({ event: "error", ms: 3, guard: "multiple", reason: "guard_policy" }),
    exported({ event: "unattended", reason: "unresolved_target" }),
  ]);
  await collector.close();

  const nextRequest = "1010c18d-0733-4981-bb57-38ee35caa72f";
  const nextLog = join(dirname(guardLog), `guard-${nextRequest}.jsonl`);
  await writeFile(nextLog, jsonl(envelope({ request: nextRequest })));
  const restarted = await f.open({ versions });
  t.after(() => restarted.close());
  await restarted.poll();
  assert.deepEqual(f.drain(), [exported({ request: nextRequest }), ...startup]);
  await appendFile(nextLog, jsonl(envelope({ request: nextRequest, event: "denied", ms: 40 })));
  await restarted.poll();
  assert.deepEqual(f.drain(), [exported({ request: nextRequest, event: "denied", ms: 40 })]);
});

test("exports omp harness guard blocks without the session or anything unknown", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const request = "320aa960-7bc9-4bdd-a358-fee9896045d7";
  const session = "0199f0c2-session";
  const row = { type: "guard_block", request, guard: "file-protection", cause: "error", session };
  const envelope = (fields) => ({ version: 1, at: "2026-10-10T10:00:00.000Z", row: { ...row, ...fields } });
  const exported = (guard, cause) => ({ runtime, kind: "guard_block", agent: "omp", request, guard, cause });
  const versions = join(f.home, "versions.json");
  await writeFile(versions, JSON.stringify({ omp: { harness: "1.2.3" } }));
  const lines = [];
  const collector = await openCollector({ home: f.home, state: f.state, runtime, versions }, (line) => {
    lines.push(line);
  });
  t.after(() => collector.close());
  await collector.poll();
  lines.length = 0;

  const privateText = "private text";
  await writeFile(f.piLog, jsonl(envelope(), row));
  await writeFile(
    join(dirname(f.ompLog), `guard-${request}.jsonl`),
    jsonl(
      { ...envelope({ message: privateText, command: privateText, path: privateText, reason: privateText }), session },
      envelope({ guard: "precommit-default-branch-guard", cause: "timeout" }),
      envelope({ guard: "worktree-remove-guard", cause: "policy", session: undefined }),
      ...["multiple", privateText, undefined, ["file-protection"]].map((guard) => envelope({ guard })),
      ...[privateText, undefined, null, ["error"], "constructor"].map((cause) => envelope({ cause })),
      ...[privateText, `${request}\n`, undefined, [request]].map((id) => envelope({ request: id })),
      envelope({ type: "guard_unknown" }),
      { ...envelope(), version: 2 },
    ),
  );
  await collector.poll();
  assert.deepEqual(
    lines.map((line) => JSON.parse(line.slice(prefix.length))),
    [
      exported("file-protection", "error"),
      exported("precommit-default-branch-guard", "timeout"),
      exported("worktree-remove-guard", "policy"),
    ],
  );
  assert.doesNotMatch(lines.join(""), /session|private/);
});

test("baselines complete rows, resumes incomplete and oversized lines, and checkpoints across restarts", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const existing = jsonl(pi("classifier", "block"));
  const partial = jsonl(pi("classifier", "allow"));
  await writeFile(f.piLog, existing + partial.slice(0, -5));
  let collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat]);
  await collector.close();

  // New files start from byte zero, even if they first appear between processes.
  await writeFile(f.ompLog, jsonl(omp({ source: "local", decision: "error" })));
  await appendFile(f.piLog, partial.slice(-5) + "x".repeat(300 * 1024));
  collector = await f.open();
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "classifier"), decision("omp", "error", "local"), heartbeat]);
  await collector.close();

  // The suffix of an oversized record looks like a valid row but is still part of the old line.
  await appendFile(f.piLog, existing + partial.slice(0, -1));
  collector = await f.open();
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat]);
  await collector.poll();
  assert.deepEqual(f.drain(), []);
  await appendFile(f.piLog, `\n${"x".repeat(600 * 1024)}\n${existing}`);
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "classifier")]);
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "block", "classifier")]);
});

test("keeps offsets for a source directory that disappears and returns", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  let collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  await writeFile(f.ompLog, jsonl(omp({ source: "local", decision: "error" })));
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat, decision("omp", "error", "local")]);

  const root = dirname(f.ompLog);
  await rename(root, `${root}-away`);
  await writeFile(f.piLog, jsonl(pi("classifier", "allow")));
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "classifier")]);
  await collector.close();

  // The checkpoint written while the directory was away must still hold its offsets.
  await rename(`${root}-away`, root);
  await appendFile(f.ompLog, jsonl(omp({ source: "local", decision: "skip" })));
  collector = await f.open();
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("omp", "skip", "local"), heartbeat]);

  // A file deleted from a directory that was scanned is still dropped.
  await rm(f.ompLog);
  await collector.poll();
  const { cursors } = JSON.parse(await readFile(f.state, "utf8"));
  assert.deepEqual(
    cursors.map(([key]) => key.split(":")[0]),
    ["pi-sessions"],
  );
});

test("starts despite an unreadable file and never exports that file's history", {
  skip: process.getuid() === 0 && "root can read every file",
}, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  await writeFile(f.piLog, jsonl(pi("classifier", "block")));
  await writeFile(f.memoryLog, jsonl(pi("classifier", "block")).slice(0, -1));
  await chmod(f.piLog, 0);
  await chmod(f.memoryLog, 0);
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [{ ...heartbeat, read_errors: 2 }]);

  await writeFile(f.ompLog, jsonl(omp({ source: "local", decision: "skip" })));
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("omp", "skip", "local")]);

  // Only complete rows written after the first scan are new.
  await chmod(f.piLog, 0o600);
  await chmod(f.memoryLog, 0o600);
  await appendFile(f.piLog, jsonl(pi("classifier", "allow")));
  await appendFile(f.memoryLog, `\n${jsonl(pi("read-only", "allow"))}`);
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "classifier"), decision("pi", "allow", "local")]);
});

test("keeps the offset of a file while it has a second hard link", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const memoryCopy = join(f.home, "memory-backup.jsonl");
  await writeFile(f.memoryLog, jsonl(pi("classifier", "block")));
  await link(f.memoryLog, memoryCopy);
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  await writeFile(f.piLog, jsonl(pi("classifier", "allow")));
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat, decision("pi", "allow", "classifier")]);
  const copy = join(f.home, "backup.jsonl");
  await link(f.piLog, copy);
  await collector.poll();
  await rm(copy);
  await rm(memoryCopy);
  await collector.poll();
  assert.deepEqual(f.drain(), []);
  await appendFile(f.memoryLog, jsonl(pi("read-only", "allow")));
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "local")]);
});

test("stamps installed versions, omp's own extension commit and policy hash, and checker models", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const versions = join(f.home, "versions.json");
  const piVersions = { harness: "1.2.3", extension: "0.4.0", policy: "0a1b2c3d" };
  const ompVersions = { harness: "5.6.7", extension: "abcdef0" };
  await writeFile(versions, JSON.stringify({ pi: piVersions, omp: ompVersions, other: { harness: "private" } }));
  const collector = await f.open({ versions });
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [
    heartbeat,
    { runtime, kind: "version", agent: "pi", ...piVersions },
    { runtime, kind: "version", agent: "omp", ...ompVersions },
  ]);

  const classifier = {
    type: "classifier",
    durationMs: 7,
    parsed: { decision: "allow" },
    attempts: [{ stage: "fast", response: { text: "0", stopReason: "stop" } }],
  };
  await writeFile(
    f.piLog,
    jsonl(
      { ...classifier, model: "proxy/vendor/model-1:beta" },
      { ...classifier, model: "private text" },
      pi("classifier", "allow"),
    ),
  );
  const attempts = [
    { stage: "judge", status: 200, ms: 1, request: { model: "judge-1" } },
    { stage: "chat", status: 200, ms: 2, request: { model: { private: true } } },
  ];
  await writeFile(
    f.ompLog,
    jsonl(
      omp({ decision: "run", source: "chat", policy: "12345678".repeat(8), attempts }),
      omp({ decision: "skip", policy: "private text", extension: "private text" }),
      omp({ decision: "skip", extension: "abcdef0" }),
      omp({ decision: "run", source: "judge", extension: "fedcba98".repeat(5), attempts: attempts.slice(0, 1) }),
      { version: 1, row: { type: "review", reason: "leak", event: "requested", extension: "fedcba98".repeat(5) } },
    ),
  );
  await collector.poll();
  const policy = "12345678";
  // A session that started before an upgrade keeps the extension version it loaded.
  const loaded = { ...ompVersions, extension: "fedcba9" };
  assert.deepEqual(f.drain(), [
    { ...piCheck("ok", 7), ...piVersions, model: "proxy/vendor/model-1:beta" },
    { ...piCheck("ok", 7), ...piVersions },
    { ...decision("pi", "allow", "classifier"), ...piVersions },
    { ...ompCheck("jev", "ok", 1), ...ompVersions, policy, model: "judge-1" },
    { ...ompCheck("haiku", "ok", 2), ...ompVersions, policy },
    { ...decision("omp", "allow", "fallback"), ...ompVersions, policy },
    { ...decision("omp", "skip", "local"), ...ompVersions },
    { ...decision("omp", "skip", "local"), ...ompVersions },
    { ...ompCheck("jev", "ok", 1), ...loaded, model: "judge-1" },
    { ...decision("omp", "allow", "jev"), ...loaded },
    { runtime, kind: "review", agent: "omp", reason: "leak", event: "requested", ...loaded },
  ]);
});

test("runs without labels if the versions file is missing, and rejects a malformed one", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const versions = join(f.home, "versions.json");
  const collector = await f.open({ versions });
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat]);
  await symlink(join(f.home, "elsewhere"), versions);
  await assert.rejects(f.open({ versions }));
  await rm(versions);
  await assert.rejects(f.open({ versions: "versions.json" }), { message: "expected an absolute --versions path" });
  for (const harness of ["private text", "", 1, null, "1".repeat(65), "1.0\n"]) {
    await writeFile(versions, JSON.stringify({ pi: { harness } }));
    await assert.rejects(f.open({ versions }), { message: "invalid version" });
  }
});

test("rejects a missing or symlinked home", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const alias = join(f.home, "alias");
  await symlink(f.home, alias);
  const state = join(f.home, "state.json");
  for (const home of [alias, join(f.home, "missing")]) {
    await assert.rejects(openCollector({ home, state, runtime: "desktop-1" }, () => {}));
  }
});

test("rejects an oversized checkpoint without reading it", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  await writeFile(f.state, "");
  await truncate(f.state, 16 * 1024 * 1024 + 1);
  await assert.rejects(f.open(), { message: "invalid checkpoint file" });
});

test("does not follow file or directory symlinks or open normal Pi session files", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const collector = await f.open();
  t.after(() => collector.close());
  await collector.poll();
  assert.deepEqual(f.drain(), [heartbeat]);
  const other = join(f.home, "other");
  const target = join(other, "target-pi-automode.jsonl");
  await mkdir(other);
  await writeFile(target, jsonl(pi("classifier", "block")));
  await writeFile(join(dirname(f.piLog), "session.jsonl"), jsonl(pi("classifier", "block")));
  await symlink(target, f.piLog);
  await symlink(other, join(dirname(f.piLog), "nested"));
  await rm(join(f.home, ".omp"), { recursive: true });
  await mkdir(join(other, "agent/automode-log"), { recursive: true });
  await writeFile(join(other, "agent/automode-log/log.jsonl"), jsonl(omp({ decision: "skip" })));
  await symlink(other, join(f.home, ".omp"));
  await writeFile(f.memoryLog, jsonl(pi("classifier", "allow")));
  await collector.poll();
  assert.deepEqual(f.drain(), [decision("pi", "allow", "classifier")]);
});

test("the CLI emits a prefixed desktop heartbeat and keeps invalid arguments off both streams", {
  timeout: 4000,
}, async (t) => {
  const f = await fixture();
  t.after(() => rm(f.home, { recursive: true, force: true }));
  const program = fileURLToPath(cli);
  const child = spawn(process.execPath, [program, "--home", f.home, "--state", f.state, "--runtime", "workstation"]);
  const closed = once(child, "close");
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const [first] = await once(lines, "line");
  assert.equal(first, `${prefix}${JSON.stringify({ ...heartbeat, runtime: "workstation" })}`);
  child.kill();
  await closed;

  for (const label of ["Private Label", "private\n", "-private", "a".repeat(64), undefined]) {
    const args = [program, "--home", f.home, "--state", f.state];
    if (label !== undefined) args.push(`--runtime=${label}`);
    const invalid = spawn(process.execPath, args);
    let output = "";
    invalid.stdout.on("data", (data) => {
      output += data;
    });
    invalid.stderr.on("data", (data) => {
      output += data;
    });
    assert.deepEqual(await once(invalid, "close"), [1, null]);
    assert.equal(output, "");
  }
});
