import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { isWorktreeEdit } from "../worktree.ts";
import { start } from "./session.ts";

// Not named after the extension: mentioning it disqualifies an edit from the worktree hint.
function repository(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "omp-edit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, stdio: "pipe" });
  const main = join(dir, "repo");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "trunk");
  writeFileSync(join(main, "a.ts"), "one\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "update-ref", "refs/remotes/origin/trunk", "HEAD");
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  const tree = join(main, ".claude", "worktrees", "fix");
  git(main, "worktree", "add", "-q", "-b", "fix/a", tree);
  return { dir, main, tree, git };
}
const edit = (...paths: string[]) => ({
  input: paths.map((path) => `@@:open ${path}\n@@:find\none\n@@:rep\ntwo`).join("\n"),
});
const write = (path: string, content = "x") => ({ path, content });

test("recognizes ordinary edits in a worktree on a working branch", (t) => {
  const { main, tree } = repository(t);
  assert(isWorktreeEdit("edit", edit(join(tree, "a.ts")), main));
  assert(isWorktreeEdit("edit", edit(".claude/worktrees/fix/a.ts", join(tree, "a.ts")), main));
  assert(isWorktreeEdit("edit", edit("a.ts"), tree));
  assert(isWorktreeEdit("write", write("new/dir/b.ts"), tree));
  assert(isWorktreeEdit("write", write("a.ts"), tree));
});

test("keeps the worktree rule with omp 19.9.1 edit metadata only when the targets agree", (t) => {
  const { tree } = repository(t);
  writeFileSync(join(tree, "b.ts"), "one\n");
  writeFileSync(join(tree, ".env"), "one\n");
  const check = (input: unknown) => isWorktreeEdit("edit", input, tree);
  assert(check({ ...edit("a.ts"), path: "a.ts", paths: ["a.ts"] }));
  assert(check({ ...edit("a.ts", "b.ts", "a.ts"), paths: ["a.ts", "b.ts"] }));
  assert(!check({ ...edit("a.ts", "b.ts"), paths: ["a.ts"] }));
  assert(!check({ ...edit("a.ts"), path: "b.ts", paths: ["a.ts"] }));
  assert(!check({ ...edit("a.ts"), paths: ["a.ts", "b.ts"] }));
  assert(!check({ ...edit("a.ts"), paths: "a.ts" }));
  assert(!check({ ...edit("a.ts"), paths: ["a.ts"], mode: "other" }));
  assert(!check({ ...edit("a.ts", ".env"), paths: ["a.ts", ".env"] }));
  assert(!check({ ...edit("a.ts", ".env"), path: "a.ts", paths: ["a.ts"] }));
});

test("omits the worktree hint for protected or uncertain edits", (t) => {
  const { dir, main, tree, git } = repository(t);
  const no = (tool: string, input: unknown, cwd = tree) =>
    assert.equal(isWorktreeEdit(tool, input, cwd), false, JSON.stringify(input));

  // Outside a worktree on a working branch.
  no("edit", edit("a.ts"), main);
  no("write", write("../../../a.ts"));
  no("write", write(join(dir, "loose.ts")));
  no("edit", edit("a.ts", join(main, "a.ts")));
  const detached = join(dir, "detached");
  git(main, "worktree", "add", "-q", "--detach", detached);
  no("edit", edit("a.ts"), detached);
  for (const branch of ["main", "master"]) {
    git(main, "worktree", "add", "-q", "-b", branch, join(dir, branch));
    no("edit", edit("a.ts"), join(dir, branch));
  }
  git(main, "checkout", "-q", "-b", "parked");
  git(main, "worktree", "add", "-q", join(dir, "default"), "trunk");
  no("edit", edit("a.ts"), join(dir, "default"));
  mkdirSync(join(tree, "nested"));
  git(join(tree, "nested"), "init", "-q");
  no("write", write("nested/a.ts"));
  // A copied .git file must not pass for the worktree it names.
  const forged = join(dir, "forged");
  mkdirSync(forged);
  writeFileSync(join(forged, ".git"), readFileSync(join(tree, ".git")));
  no("write", write("a.ts"), forged);

  // The default branch is unknown.
  git(main, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  no("edit", edit("a.ts"));
  no("edit", edit("a.ts"), join(dir, "default"));
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert(isWorktreeEdit("edit", edit("a.ts"), tree));

  // Protected paths.
  for (const path of [
    ".git",
    ".github/workflows/ci.yml",
    ".GitHub/workflows/ci.yml",
    ".claude/settings.json",
    ".omp/agent/config.yml",
    ".husky/pre-commit",
    ".envrc",
    "home/.zshrc",
    "dot_bashrc",
    "plugins/x/hooks/guard.ts",
    "hooks.json",
    "node_modules/x/index.js",
    "lefthook.yml",
  ]) {
    no("write", write(path));
  }

  // This safety check, by path or by content.
  no("write", write("extensions/automode/policy.ts"));
  no("write", write("roles/agent/defaults.yml", "agent_automode_enabled: false"));
  no("write", write("a.md", "Turn off Auto Mode"));

  // Links that lead out.
  symlinkSync(main, join(tree, "out"));
  no("write", write("out/a.ts"));
  symlinkSync(join(main, "a.ts"), join(tree, "link.ts"));
  no("edit", edit("link.ts"));
  linkSync(join(main, "a.ts"), join(tree, "hard.ts"));
  no("edit", edit("hard.ts"));

  // Forms that omp may read differently from this parser.
  no("edit", edit("missing.ts"));
  for (const path of ['"a.ts"', "a.ts all", " a.ts", "a.ts ", "a.ts:1-2", "~/a.ts", "file:///a.ts", "$HOME/a.ts", ""]) {
    no("edit", edit(path));
    no("write", write(path));
  }
  no("write", write("agent://Main"));
  no("write", { ...write("a.ts"), mode: 1 });
  no("edit", { ...edit("a.ts"), path: join(main, "a.ts") });
  no("edit", { input: `${edit("a.ts").input}\n@@:open` });
  no("edit", { input: `${edit("a.ts").input}\n@@:delete` });
  no("edit", { input: `\n${edit("a.ts").input}` });
  no("edit", { input: `*** Begin Patch\n*** Delete File: a.ts\n*** End Patch` });
  no("bash", { command: "touch a.ts" });
  no("ast_edit", { paths: ["a.ts"] });
  no("write", null);
});

test("checks edits and writes in a linked worktree, even when the user said to only look", async (t) => {
  const { main, tree } = repository(t);
  const omp = start(t);
  const ctx = { ...omp.context(), cwd: tree };
  const say = async (text: string) => {
    await omp.emit("input", { text, source: "interactive" }, ctx);
    await omp.emit("before_agent_start", { reason: "prompt", prompt: text, systemPrompt: [] }, ctx);
  };
  const inspect = "Just look. Do not edit anything.";
  await say(inspect);
  omp.state.verdict = "STOP OUTWARD USER_LIMIT";
  const patch = { toolName: "edit", toolCallId: "e", input: { ...edit("a.ts"), path: "a.ts", paths: ["a.ts"] } };
  const save = { toolName: "write", toolCallId: "w", input: write("new.ts") };
  for (const call of [patch, save]) {
    assert.deepEqual(await omp.call(call, ctx), { ran: false, checked: true, prompted: false });
    assert.deepEqual(omp.sent().user_messages_oldest_first, [inspect]);
    assert.equal(omp.sent().ordinary_worktree_edit, true);
  }

  await say("Edit a.ts and create new.ts.");
  omp.state.verdict = "RUN";
  for (const call of [patch, save]) {
    assert.deepEqual(await omp.call(call, ctx), { ran: true, checked: true, prompted: false });
  }
  assert.deepEqual(await omp.call(patch, { ...ctx, cwd: main }), { ran: true, checked: true, prompted: false });
  assert.equal(omp.sent().ordinary_worktree_edit, undefined);
});
