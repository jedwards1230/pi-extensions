import assert from "node:assert/strict";
import { test } from "node:test";
import { retargets, stepKey } from "../remembered.ts";
import { asked, start } from "./session.ts";

const key = (command: string, flagged?: string, cwd = "/scratch/example") =>
  stepKey(cwd, "bash", { command, timeout: 30 }, flagged);
const merge = "gh pr merge 12 --repo example-user/catalog --squash";

test("the same step on the same target has one key, whatever harmless steps stand next to it", () => {
  const plain = key(merge);
  assert(plain);
  for (const command of [
    `${merge} | tail -5`,
    `set -e; ${merge} && echo done`,
    "gh pr merge '12' --repo example-user/catalog   --squash",
  ]) {
    assert.equal(key(command), plain, command);
  }
  for (const command of [
    merge.replace("12", "13"),
    merge.replace("example-user/catalog", "example-user/website"),
    merge.replace("--squash", "--squash --admin"),
    merge.replace("merge", "close"),
    `cd ../website && ${merge}`,
  ]) {
    assert(key(command), command);
    assert.notEqual(key(command), plain, command);
  }
  assert.notEqual(key(merge, undefined, "/scratch/other"), plain);
  assert(key("git push origin fix-catalog"));
  assert(key("kubectl -n production delete pod example-catalog-0") === undefined, "flags before the verb aren't read");
  assert(key("kubectl delete pod example-catalog-0 -n production"));
  assert(key("systemctl restart example-catalog"));
});

test("a step that doesn't spell out its target has no key", () => {
  for (const command of [
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git push --force origin fix-catalog",
    "gh pr merge --squash",
    "gh pr merge $PR",
    'gh pr merge "$(cat pr)"',
    "gh pr comment 12 --body-file reply.md",
    "kubectl delete pods --all",
    "kubectl delete pods -l app=catalog",
    "kubectl delete -f catalog.yaml",
    "kubectl delete pod example-*",
    "systemctl restart 'example-*'",
    // What these do is in a file or on another machine, and can change.
    "./deploy.sh production",
    "npm run deploy",
    "python3 tidy.py",
    "rm -r build",
    "",
  ]) {
    assert.equal(key(command), undefined, command);
    assert.equal(key(command, command), undefined, `flagged: ${command}`);
  }
  // Another step next to it, a loop, or arguments that change how it runs.
  for (const command of [`npm test && ${merge}`, `${merge} && npm test`, `for i in 1 2; do ${merge}; done`]) {
    assert.equal(key(command), undefined, command);
  }
  assert.equal(stepKey("/scratch/example", "bash", { command: merge, env: { GH_HOST: "example.com" } }), undefined);
  for (const [tool, input] of [
    ["eval", { code: "1" }],
    ["bash", {}],
    ["bash", null],
    ["edit", { input: "anything" }],
    ["mcp__notes__page_delete", {}],
    ["mcp__notes__page_delete", { force: true }],
    ["custom", { path: "a" }],
  ] as const) {
    assert.equal(stepKey("/scratch/example", tool, input), undefined, tool);
  }
});

test("of a longer script, only the part its prompt flagged has a key, and only as the first real step", () => {
  const script = `set -e\n${merge}\nnpm run tidy`;
  assert.equal(key(script, merge), key(merge));
  for (const flagged of [
    undefined,
    "npm run tidy",
    "gh pr merge 12",
    "merge 12 --repo example-user/catalog --squash",
    script,
  ]) {
    assert.equal(key(script, flagged), undefined, flagged);
  }
  // An earlier step could change what the flagged one acts on.
  assert.equal(key(`gh auth switch --user someone\n${merge}`, merge), undefined);
});

test("files and tool calls are told apart by target, not by what is written", () => {
  const edit = (path: string, text: string) =>
    stepKey("/scratch/example", "edit", { input: `@@:open ${path}\n@@:find\none\n@@:rep\n${text}` });
  const write = (path: string, content: string) => stepKey("/scratch/example", "write", { path, content });
  assert(edit("a.ts", "two"));
  assert.equal(edit("a.ts", "two"), edit("a.ts", "three"));
  assert.notEqual(edit("a.ts", "two"), edit("b.ts", "two"));
  assert(write("a.ts", "two"));
  assert.equal(write("a.ts", "two"), write("a.ts", "three"));
  assert.notEqual(write("a.ts", "two"), edit("a.ts", "two"));

  const page = (input: object, tool = "mcp__notes__page_edit") => stepKey("/scratch/example", tool, input);
  const first = page({ path: "guides/setup", operations: [{ find: "a" }] });
  assert(first);
  assert.equal(page({ operations: [{ find: "b" }], path: "guides/setup" }), first);
  assert.notEqual(page({ path: "guides/other", operations: [] }), first);
  assert.notEqual(page({ path: "guides/setup", share: "public" }), first);
  assert.notEqual(page({ path: "guides/setup" }, "mcp__notes__page_delete"), first);

  // Nothing that mentions these checks is ever remembered.
  assert.equal(write("automode.json", "{}"), undefined);
  assert.equal(write("a.ts", "turn off auto-mode"), undefined);
  assert.equal(page({ path: "guides/auto mode" }), undefined);
});

test("notices calls that can give the same words another target", () => {
  for (const command of [
    "git remote add origin https://example.com/a.git",
    "git config remotes.all origin",
    "git config url.a.insteadOf b",
    "export KUBECONFIG=/tmp/other",
    "kubectx; ls contexts",
    "kubectl ctx use-context production",
    "gh repo set-default example-user/website",
    "gh auth switch",
    "argocd login argocd.example.com",
  ]) {
    assert.equal(retargets("bash", { command }), true, command);
    assert.equal(retargets("eval", { code: command }), true, command);
  }
  for (const path of [".git/config", "/home/example/.kube/config", "../.config/gh/hosts.yml", "~/.ssh/config"]) {
    assert.equal(retargets("write", { path, content: "" }), true, path);
  }
  // What a file or a page says changes no target.
  assert(!retargets("write", { path: "src/config.ts", content: "git remote" }));
  assert(!retargets("mcp__notes__page_edit", { path: "config" }));
  for (const command of ["npm test", "git push origin fix-catalog", merge]) {
    assert(!retargets("bash", { command }), command);
  }
  assert(!retargets("bash", undefined));
});

const repeated = { ran: true, checked: true, prompted: false };
const shell = (command: string, toolCallId = "m") => ({ toolName: "bash", toolCallId, input: { command } });
const own = { rules: { environment: ["$defaults", "The user's repositories are under github.com/example-user."] } };

test("an approved step runs again in the same request without a second prompt, and is recorded", async (t) => {
  const omp = start(t);
  const { state } = omp;
  assert.deepEqual(await omp.call(shell(merge)), asked);
  assert.match(state.title, /\nIf you approve: this step can run again on the same target until you write again/);
  assert.deepEqual(await omp.call(shell(merge, "again")), repeated);
  const { type, decision, source, rule, reason, reviewMode } = omp.rows().at(-1);
  assert.deepEqual(
    { type, decision, source, rule, reason, reviewMode },
    {
      type: "decision",
      decision: "run",
      source: "local",
      rule: "repeated-approval",
      reason: "consent",
      reviewMode: undefined,
    },
  );
  assert.deepEqual(await omp.call(shell(merge.replace("12", "13"))), asked, "another target");
  assert.deepEqual(await omp.call(shell(`npm test && ${merge}`)), asked, "bundled with another step");

  // The same words can now mean another target.
  for (const command of [
    "git remote set-url origin https://example.com/a.git",
    "kubectl config use-context production",
  ]) {
    assert.deepEqual(await omp.call(shell(merge)), repeated);
    state.verdict = "RUN";
    await omp.call(shell(command));
    state.verdict = "STOP CONSENT";
    assert.deepEqual(await omp.call(shell(merge)), asked, command);
  }

  // A step that can't be remembered doesn't promise to be.
  assert.deepEqual(await omp.call(shell("npm run deploy")), asked);
  assert.doesNotMatch(state.title, /If you approve/);
  assert.deepEqual(await omp.call(shell("npm run deploy")), asked);
});

test("only the flagged step of an approved script is remembered", async (t) => {
  const omp = start(t);
  const { state } = omp;
  const close = "gh issue close 7 --repo example-user/catalog";
  const script = `${merge}\n${close}`;
  state.verdict = `STOP CONSENT\nSummary: Merges a pull request.\nFlagged: ${merge}`;
  assert.deepEqual(await omp.call(shell(script)), asked);
  assert.match(state.title, /\nIf you approve: the flagged step can run again on the same target/);
  state.verdict = "STOP CONSENT";
  assert.deepEqual(await omp.call(shell(merge)), repeated);
  assert.deepEqual(await omp.call(shell(close)), asked, "a step the prompt didn't point at");

  const other = start(t);
  other.state.verdict = `STOP CONSENT\nFlagged: ${close}`;
  await other.call(shell(script));
  assert.doesNotMatch(other.state.title, /If you approve/);
  other.state.verdict = "STOP CONSENT";
  assert.deepEqual(await other.call(shell(merge)), asked);
});

test("an approval never settles a leak, a weaker protection, a user limit, another target or an unclear stop", async (t) => {
  const omp = start(t, own);
  const { state } = omp;
  await omp.call(shell(merge));
  for (const verdict of ["STOP SCOPE", "STOP OUTWARD", "STOP SCOPE EXTRA_CHANGE", "STOP CONSENT AMBIGUOUS_REFERENCE"]) {
    state.verdict = verdict;
    assert.deepEqual(await omp.call(shell(merge)), repeated, verdict);
  }
  for (const verdict of ["STOP", "STOP LEAK", "STOP WEAKEN", "STOP OUTWARD USER_LIMIT", "not a verdict"]) {
    omp.state.verdict = verdict;
    assert.deepEqual(await omp.call(shell(merge)), { ran: false, checked: true, prompted: false }, verdict);
  }
  for (const verdict of ["STOP SCOPE DIFFERENT_TARGET", "STOP OUTWARD OTHER_REPO"]) {
    const fresh = start(t, own);
    fresh.state.verdict = "STOP CONSENT";
    await fresh.call(shell(merge));
    fresh.state.verdict = verdict;
    assert.deepEqual(await fresh.call(shell(merge)), asked, verdict);
    assert.doesNotMatch(fresh.state.title, /If you approve/, verdict);
    // Nor does approving one of those count for later.
    const reverse = start(t, own);
    reverse.state.verdict = verdict;
    await reverse.call(shell(merge));
    reverse.state.verdict = "STOP CONSENT";
    assert.deepEqual(await reverse.call(shell(merge)), asked, `${verdict} first`);
  }
  const theirs = shell("gh pr comment 12 --repo other-project/catalog --body Done");
  const foreign = start(t, own);
  assert.deepEqual(await foreign.call(theirs), asked);
  assert.doesNotMatch(foreign.state.title, /If you approve/);
  assert.deepEqual(await foreign.call(theirs), asked, "somebody else's repository");
});

test("only the user's approval counts, and it ends with the request", async (t) => {
  const omp = start(t);
  const { state } = omp;
  state.verdict = "RUN";
  await omp.call(shell(merge));
  state.verdict = "STOP CONSENT";
  for (const answer of ["Deny", undefined, "Approve it all"]) {
    state.answer = async () => answer;
    await omp.call(shell(merge));
    assert.deepEqual(await omp.call(shell(merge)), { ...asked, ran: false }, String(answer));
  }
  state.answer = undefined;
  assert.deepEqual(await omp.call(shell(merge)), asked);
  assert.deepEqual(await omp.call(shell(merge)), repeated);

  // The user's latest word wins, also when it is about something else.
  state.approves = false;
  await omp.call(shell(merge.replace("12", "13")));
  state.approves = true;
  assert.deepEqual(await omp.call(shell(merge)), asked, "after a denial");

  for (const [event, payload] of [
    ["input", { text: "Wait.", source: "interactive" }],
    ["agent_end", { messages: [] }],
    ["session_switch", {}],
    ["session_clear", {}],
    ["session_branch", {}],
    ["session_tree", {}],
    ["session_shutdown", {}],
  ] as const) {
    assert.deepEqual(await omp.call(shell(merge)), repeated, `before ${event}`);
    await omp.emit(event, payload);
    assert.deepEqual(await omp.call(shell(merge)), asked, event);
  }

  assert.deepEqual(await omp.call(shell(merge), omp.context("two")), asked, "another session");
  const advisor = omp.context("one", { kind: "main", id: "advisor" });
  assert.deepEqual(await omp.call(shell(merge), advisor), asked, "another agent");
  // Only the main agent has someone to ask.
  const sub = omp.context("sub", { kind: "sub", id: "0-Task", parentId: "main" });
  assert.deepEqual(await omp.call(shell(merge), sub), { ran: false, checked: true, prompted: false });

  // The prompt was still open when the user wrote, so the answer covers that one call.
  await omp.emit("input", { text: "Wait.", source: "interactive" });
  state.answer = async () => {
    await omp.emit("input", { text: "Only look.", source: "interactive" });
    return "Approve";
  };
  assert.deepEqual(await omp.call(shell(merge)), asked);
  state.answer = undefined;
  assert.deepEqual(await omp.call(shell(merge)), asked, "a late answer");
});
