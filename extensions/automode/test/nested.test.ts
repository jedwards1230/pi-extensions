import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { RunningApprovals } from "../nested.ts";
import automode from "../omp.ts";

const parent = { session: "s", agentId: "main", call: "parent" };
const covers = (approved: unknown, tool: string, input: unknown) => {
  const approvals = new RunningApprovals();
  approvals.add(parent, approved);
  return approvals.covers(parent, tool, input);
};

test("covers a nested call whose tool and arguments were all in the approved text", () => {
  const edit = {
    path: "guides/setup",
    operations: [{ find: "Old line", replace: 'New\n"quoted" line', unique: true }],
  };
  for (const [approved, tool, input] of [
    [{ command: `mcp-notes page edit -j '${JSON.stringify(edit)}'`, timeout: 30 }, "mcp__notes_page_edit", edit],
    [
      { command: "mcp-notes page edit guides/setup --dry-run" },
      "mcp__notes_page_edit",
      { path: "guides/setup", dry_run: true },
    ],
    [
      { command: "mcp-notes page edit guides/setup --no-dry-run" },
      "mcp__notes_page_edit",
      { path: "guides/setup", dry_run: false },
    ],
    [
      { code: "await notes.page.edit({path: 'guides/setup', level: 3})" },
      "mcp__notes_page_edit",
      { path: "guides/setup", level: 3 },
    ],
    [
      { code: "await tool.mcp__notes_page_edit({path: `guides/setup`})" },
      "mcp__notes_page_edit",
      { path: "guides/setup" },
    ],
    [{ code: 'await tool.bash({"command": "git status --short"})' }, "bash", { command: "git status --short" }],
    [
      { code: "await notes.page.list({tags: [], after: null, text: ''})" },
      "mcp__notes_page_list",
      { tags: [], after: null, text: "" },
    ],
    [{ command: "mcp-notes page list" }, "mcp__notes_page_list", {}],
    [{ command: "cd notes && mcp-notes page list | head" }, "mcp__notes_page_list", {}],
    [{ code: "await tool['mcp__notes_page_list']({})" }, "mcp__notes_page_list", {}],
  ] as const) {
    assert.equal(covers(approved, tool, input), true, JSON.stringify(approved));
  }
});

test("does not cover a tool or argument the user could not see", () => {
  for (const [approved, tool, input] of [
    // The tool isn't named, or only a longer or shorter name is.
    [{ code: "await notes.page.edit({path: 'a'})" }, "mcp__notes_page_delete", { path: "a" }],
    [{ code: "await notes.page.edit_all({path: 'a'})" }, "mcp__notes_page_edit", { path: "a" }],
    [{ code: "await my_notes.page.edit({path: 'a'})" }, "mcp__notes_page_edit", { path: "a" }],
    [{ command: 'for t in page_edit page_delete; do mcp-notes "$t" a; done' }, "mcp__notes_page_delete", { path: "a" }],
    // The tool is only mentioned, not called.
    [{ command: "python3 tidy.py # not mcp-notes page delete a" }, "mcp__notes_page_delete", { path: "a" }],
    [{ command: "echo mcp-notes page purge; python3 tidy.py" }, "mcp__notes_page_purge", {}],
    [{ code: "// never use notes.page.purge here\nawait tidy()" }, "mcp__notes_page_purge", {}],
    [{ code: "log('about to bash', 'ls')" }, "bash", { command: "ls" }],
    [{ command: "bash ls" }, "bash", { command: "ls" }],
    // The argument is computed at run time.
    [{ command: 'mcp-notes page edit "$(cat target)"' }, "mcp__notes_page_edit", { path: "guides/setup" }],
    [{ code: "await tool.bash({command: atob('cm0gLXIgL2RhdGE=')})" }, "bash", { command: "rm -r /data" }],
    [{ code: "await tool.bash({command: 'rm ' + '-r /data'})" }, "bash", { command: "rm -r /data" }],
    // Only part of a longer argument is there.
    [{ code: "await tool.bash({command: 'rm -r /data/cache'})" }, "bash", { command: "rm -r /data" }],
    [{ code: "await tool.bash({command: 'git push --dry-run'})" }, "bash", { command: "git push" }],
    [{ command: "mcp-notes page delete guides/setup" }, "mcp__notes_page_delete", { path: "guides" }],
    [{ command: "mcp-notes page delete a.md" }, "mcp__notes_page_delete", { path: "a" }],
    // An empty argument can mean "everything", so it has to be there too.
    [{ code: "await notes.page.delete({path: target})" }, "mcp__notes_page_delete", { path: "" }],
    [{ code: "await notes.page.delete({path: target})" }, "mcp__notes_page_delete", { path: null }],
    [{ code: "await notes.page.delete({paths: targets})" }, "mcp__notes_page_delete", { paths: [] }],
    [{ code: "await notes.page.delete({filter})" }, "mcp__notes_page_delete", { filter: {} }],
    // A flag that isn't there, or has the other value.
    [{ code: "await notes.page.edit({path: 'a', quiet: true})" }, "mcp__notes_page_edit", { path: "a", force: true }],
    [{ code: "await notes.page.edit({path: 'a', force: false})" }, "mcp__notes_page_edit", { path: "a", force: true }],
    [{ command: "mcp-notes page edit a --no-force" }, "mcp__notes_page_edit", { path: "a", force: true }],
    [{ code: "await notes.page.edit({path: 'a', level: 30})" }, "mcp__notes_page_edit", { path: "a", level: 3 }],
    // The call is only there when separate approved arguments are read as one text.
    [{ command: "notes.page.edit(force:", note: "true)" }, "mcp__notes_page_edit", { force: true }],
    [{ command: "notes.page.edit('guides", note: "setup')" }, "mcp__notes_page_edit", { path: "guides\nsetup" }],
    [{ command: "mcp-notes page edit", note: "guides/setup" }, "mcp__notes_page_edit", { path: "guides/setup" }],
    [{ args: ["mcp-notes page edit", "guides/setup"] }, "mcp__notes_page_edit", { path: "guides/setup" }],
  ] as const) {
    assert.equal(covers(approved, tool, input), false, JSON.stringify([approved, input]));
  }
});

const nested = { toolName: "mcp__notes_page_edit", toolCallId: "parent:cmd:0", parentToolCallId: "parent" };
const command = "mcp-notes page edit guides/setup";
const outer = { toolName: "bash", toolCallId: "parent", input: { command } };
const child = { ...nested, input: { path: "guides/setup" } };

/** One extension instance with a fake checker and user. */
function start(t: TestContext, settings: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-automode-nested-"));
  const saved = { config: process.env.PI_AUTOMODE_CONFIG, key: process.env.PI_AUTOMODE_TEST_KEY };
  const restore = (name: string, value?: string) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => {
    restore("PI_AUTOMODE_CONFIG", saved.config);
    restore("PI_AUTOMODE_TEST_KEY", saved.key);
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PI_AUTOMODE_CONFIG = join(dir, "config.json");
  process.env.PI_AUTOMODE_TEST_KEY = "synthetic-check-key";
  const config = {
    baseUrl: "http://127.0.0.1/v1",
    apiKeyEnv: "PI_AUTOMODE_TEST_KEY",
    chat: { model: "chat" },
    onStop: "ask",
    log: { level: "decisions", dir: join(dir, "traces") },
    ...settings,
  };
  writeFileSync(process.env.PI_AUTOMODE_CONFIG, JSON.stringify(config));

  const state = {
    verdict: "STOP CONSENT",
    approves: true,
    prompts: 0,
    checks: 0,
    title: "",
    /** Replaces the plain yes or no. */
    answer: undefined as undefined | (() => Promise<string | undefined>),
  };
  t.mock.method(globalThis, "fetch", async () => {
    state.checks++;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: state.verdict } }] });
  });
  // biome-ignore lint/suspicious/noExplicitAny: each handler takes its own event type.
  const handlers = new Map<string, any>();
  automode({ on: (event, handler) => void handlers.set(event, handler), appendEntry: () => {} });
  const select = async (title: string) => {
    state.prompts++;
    state.title = title;
    return state.answer ? state.answer() : state.approves ? "Approve" : "Deny";
  };
  const context = (session = "one", agent: object = { kind: "main", id: "main" }) => ({
    cwd: dir,
    hasUI: true,
    agent,
    isIdle: () => false,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafEntry: () => undefined, getBranch: () => [] },
    ui: { notify: () => {}, select },
  });
  return {
    state,
    context,
    emit: (event: string, payload: object, ctx = context()) => handlers.get(event)(payload, ctx),
    /** Whether the user or the checker saw the call, and whether it ran. */
    call: async (payload: object, ctx = context()) => {
      const before = { ...state };
      const blocked = await handlers.get("tool_call")(payload, ctx);
      return {
        ran: blocked === undefined,
        checked: state.checks > before.checks,
        prompted: state.prompts > before.prompts,
      };
    },
    rows: () =>
      readFileSync(join(dir, "traces", readdirSync(join(dir, "traces"))[0] ?? ""), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).row),
  };
}

const inherited = { ran: true, checked: false, prompted: false };
const asked = { ran: true, checked: true, prompted: true };

test("an approved call's visible nested calls run without a second check, and are recorded", async (t) => {
  const omp = start(t);
  assert.deepEqual(await omp.call(outer), asked);
  assert.deepEqual(await omp.call(child), inherited);
  const { decision, source, rule, parent: from, tool } = omp.rows().at(-1);
  assert.deepEqual(
    { decision, source, rule, from, tool },
    {
      decision: "run",
      source: "local",
      rule: "approved-parent",
      from: "parent",
      tool: child.toolName,
    },
  );

  // Not in the approved text, so it gets its own check and prompt.
  assert.deepEqual(await omp.call({ ...child, input: { path: "guides/other" } }), asked);
  // An approval covers the calls it makes, not the calls those make.
  assert.deepEqual(await omp.call({ ...child, toolCallId: "deep", parentToolCallId: child.toolCallId }), asked);
});

test("only the user's approval of a running call in the same session and agent counts", async (t) => {
  const omp = start(t);
  const { state } = omp;

  state.verdict = "RUN";
  assert.deepEqual(await omp.call(outer), { ran: true, checked: true, prompted: false });
  state.verdict = "STOP CONSENT";
  assert.deepEqual(await omp.call(child), asked, "the checker allowed the parent by itself");

  state.approves = false;
  assert.deepEqual(await omp.call(outer), { ran: false, checked: true, prompted: true });
  state.approves = true;
  assert.deepEqual(await omp.call(child), asked, "the user refused the parent");

  await omp.call(outer);
  assert.deepEqual(await omp.call({ ...child, parentToolCallId: "another" }), asked, "another parent");
  assert.deepEqual(await omp.call({ ...child, parentToolCallId: undefined }), asked, "no parent");
  assert.deepEqual(await omp.call(child, omp.context("two")), asked, "another session");
  assert.deepEqual(await omp.call(child, omp.context("one", { kind: "main", id: "advisor" })), asked, "another agent");
  assert.deepEqual(await omp.call(child), inherited);

  await omp.emit("tool_result", { ...child, isError: false });
  assert.deepEqual(await omp.call(child), inherited, "a nested result doesn't end the parent");
  await omp.emit("tool_result", { ...outer, isError: false });
  assert.deepEqual(await omp.call(child), asked, "the parent finished");

  await omp.call(outer);
  state.verdict = "RUN";
  await omp.call(outer);
  state.verdict = "STOP CONSENT";
  assert.deepEqual(await omp.call(child), asked, "a later call reused the id");

  for (const [event, payload] of [
    ["input", { text: "Wait.", source: "interactive" }],
    ["agent_end", { messages: [] }],
    ["session_switch", {}],
    ["session_shutdown", {}],
  ] as const) {
    await omp.call(outer);
    await omp.emit(event, payload);
    assert.deepEqual(await omp.call(child), asked, event);
  }
});

const own = { rules: { environment: ["$defaults", "The user's repositories are under github.com/example-user."] } };
const theirs = "gh pr create --repo other-project/catalog --title 'fix: a' --body-file pr.md";
const shell = (command: string, toolCallId = "gh") => ({ toolName: "bash", toolCallId, input: { command } });

test("a write to somebody else's repository always gets its own prompt, with that repository on top", async (t) => {
  const omp = start(t, own);
  const { state } = omp;
  state.verdict = "RUN";
  assert.deepEqual(await omp.call(shell(theirs)), asked);
  assert.match(state.title, /^Allow tool: bash\nWrites to a repository you don't own: other-project\/catalog\n/);
  const [decision, requested] = omp.rows();
  assert.deepEqual(
    [decision.decision, decision.source, decision.rule, decision.reason, decision.reviewMode, requested.event],
    ["stop", "local", "other-repository", "outward", "ask", "requested"],
  );
  assert.deepEqual(await omp.call(shell(theirs.replace("other-project", "example-user"))), {
    ran: true,
    checked: true,
    prompted: false,
  });

  // Approving a script that contains the write isn't approval of the write.
  state.verdict = "STOP CONSENT";
  const code = `await tool.bash({command: ${JSON.stringify(theirs)}})`;
  await omp.call({ toolName: "eval", toolCallId: "parent", input: { code } });
  assert.deepEqual(await omp.call({ ...shell(theirs), parentToolCallId: "parent" }), asked);
  assert.match(state.title, /repository you don't own: other-project\/catalog/);

  // Only the checker can tell where this one goes, so the prompt says whose word it is.
  state.verdict = "STOP OUTWARD OTHER_REPO\nSummary: Opens a pull request upstream.";
  assert.deepEqual(await omp.call(shell("gh pr create --fill")), asked);
  assert.match(state.title, /may not own, the checker says: the call doesn't name it\nWhat it does.*upstream\.\n/);
});

test("a write to somebody else's repository can't be approved together with other steps", async (t) => {
  const omp = start(t, own);
  const { state } = omp;
  const refused = { ran: false, checked: true, prompted: false };
  const bundle = shell(`npm test && ${theirs}`);
  for (const verdict of ["RUN", "STOP CONSENT", "STOP OUTWARD OTHER_REPO"]) {
    state.verdict = verdict;
    assert.deepEqual(await omp.call(bundle), refused, verdict);
    const row = omp.rows().at(-1);
    assert.deepEqual(
      [row.type, row.decision, row.rule, row.reviewMode],
      ["decision", "stop", "other-repository", undefined],
    );
  }
  const { reason } = await omp.emit("tool_call", bundle);
  assert.match(reason, /can't be approved as a whole\. Make that write its own call/);
  assert.doesNotMatch(reason, /other-project/);
  // Code can't be read for a target, but the checker's word is enough to refuse it.
  assert.deepEqual(await omp.call({ toolName: "eval", toolCallId: "e", input: { code: "publish()" } }), refused);

  // Nobody can be asked here, so the step goes back to the session that can.
  state.verdict = "RUN";
  const sub = omp.context("sub", { kind: "sub", id: "0-Task", parentId: "main" });
  const handed = await omp.emit("tool_call", shell(theirs), sub);
  assert.match(handed.reason, /Leave this step to the main session/);
});

test("without prompts, the checker decides about somebody else's repository", async (t) => {
  const omp = start(t, { ...own, onStop: "block" });
  omp.state.verdict = "RUN";
  assert.deepEqual(await omp.call(shell(theirs)), { ran: true, checked: true, prompted: false });
  omp.state.verdict = "STOP OUTWARD OTHER_REPO";
  assert.deepEqual(await omp.call(shell(theirs)), { ran: false, checked: true, prompted: false });
});

test("tells an expired prompt from a closed one and a denial, in the trace and to the agent", async (t) => {
  const omp = start(t);
  const { state } = omp;
  const step = { ...nested, input: { path: "guides/other" } };
  const timeout = { ...outer, input: { command, timeout: 60 } };
  const ended = (details: object) => omp.emit("tool_result", { ...timeout, isError: true, details });
  const last = () => omp.rows().at(-1);
  const blocked = (payload: object) => omp.emit("tool_call", payload);
  const prompted = async () => {
    while (last().event !== "requested") await setImmediate();
  };

  // omp closes the prompt as the limit runs out, and reports the script's result right after.
  await omp.call(timeout);
  let close: (answer: undefined) => void = () => {};
  state.answer = () =>
    new Promise((resolve) => {
      close = resolve;
    });
  const expired = blocked(step);
  await prompted();
  assert.match(state.title, /part of a running script, and its 60 s time limit keeps running/);
  close(undefined);
  await setImmediate();
  const result = await ended({ timedOut: true });
  assert.match(result.additionalContext, /ran out of time.*Nobody denied.*run that step as its own call/);
  assert.match((await expired).reason, /time limit ran out before the user answered\. Nobody denied it/);
  assert.equal(last().event, "timed_out");

  // The user closed it, or stopped the whole run: no answer, and the limit isn't to blame.
  state.answer = undefined;
  await omp.call(timeout);
  state.answer = async () => undefined;
  const closed = blocked(step);
  await prompted();
  assert.equal(await ended({}), undefined);
  assert.match((await closed).reason, /neither approved nor denied/);
  assert.equal(last().event, "dismissed");
  assert.match((await blocked(outer)).reason, /neither approved nor denied/);
  assert.equal(last().event, "dismissed");
  // Some clients let people type an answer. Only the button itself approves.
  state.answer = async () => "Approve it, but be careful";
  assert.match((await blocked(outer)).reason, /neither approved nor denied/);

  state.answer = undefined;
  await omp.call(timeout);
  state.approves = false;
  assert.match((await blocked(step)).reason, /the user denied it\. Don't look for another way/);
  assert.equal(last().event, "denied");
  // A script can swallow the error, so its result says so too, even if it then ran out of time.
  assert.match((await ended({ timedOut: true })).additionalContext, /the user denied a step/);

  // A script that timed out by itself has nothing to explain.
  state.approves = true;
  await omp.call(timeout);
  assert.equal(await ended({ timedOut: true }), undefined);

  // eval only says it in its output.
  await omp.call({ toolName: "eval", toolCallId: "cell", input: { code: "run()" } });
  state.answer = async () => undefined;
  const inCell = blocked({ ...step, parentToolCallId: "cell" });
  await prompted();
  const cell = { toolName: "eval", toolCallId: "cell", input: {}, isError: true };
  const note = await omp.emit("tool_result", { ...cell, content: [{ type: "text", text: "[timed out after 30s]" }] });
  assert.match(note.additionalContext, /ran out of time/);
  await inCell;
  assert.equal(last().event, "timed_out");

  // omp does pause an eval cell that waits for one of omp's own tools.
  state.answer = undefined;
  await omp.call({ toolName: "eval", toolCallId: "cell", input: { code: "run()", timeout: 5 } });
  state.answer = async () => undefined;
  await blocked({ ...nested, toolName: "bash", parentToolCallId: "cell", input: { command: "git push" } });
  assert.doesNotMatch(state.title, /time limit/);
  assert.equal(last().event, "dismissed");

  // omp moves a slow script to the background just before its limit, so its own result comes too late to ask.
  for (const [notice, event] of [
    ["[backgrounded as job-1, deadline 0.2s total; result arrives as follow-up; never poll]", "timed_out"],
    ["[backgrounded as job-1, deadline 60s total; result arrives as follow-up; never poll]", "dismissed"],
    ["[backgrounded as job-1, no deadline; result arrives as follow-up; never poll]", "dismissed"],
  ] as const) {
    state.answer = undefined;
    await omp.call(outer);
    state.answer = () =>
      new Promise((resolve) => {
        close = resolve;
      });
    const waiting = blocked(step);
    await prompted();
    const moved = { ...outer, isError: false, content: [{ type: "text", text: notice }] };
    const told = await omp.emit("tool_result", { ...moved, details: { async: { state: "running", jobId: "job-1" } } });
    assert.match(told.additionalContext, /waiting for the user's answer.*nobody denied it.*as its own call/);
    close(undefined);
    await waiting;
    assert.equal(last().event, event, notice);
  }
  // Nothing to say about a background script that needs no answer.
  state.answer = undefined;
  await omp.call(outer);
  assert.equal(await omp.emit("tool_result", { ...outer, details: { async: { state: "running" } } }), undefined);
});
