/**
 * Recognizes edits that need no check: ordinary files in a linked git worktree that is on a working branch.
 * They are isolated from the main checkout and reviewable in a diff. Anything uncertain is not recognized,
 * so it gets the normal check.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The strict subset of omp's path syntax accepted here: no URLs, selectors, quotes, `~` or control characters. */
const PLAIN_PATH = /^[\w./@+(),[\] -]+$/;
const EDIT_HEADER = /^@@:(?:find|repn?|before|after)$/;
/** Any mention, in a path or the text, of this safety check. */
export const AUTO_MODE = /auto[-_ ]?mode/i;

/**
 * Dot paths cover .git, CI (.github), agent settings, editor tasks, git hooks, .env files and shell profiles.
 * node_modules is executed but never shows up in a diff.
 */
const PROTECTED = [
  /^\./,
  /^(?:git-?)?hooks(?:\.|$)/i,
  /^node_modules$/i,
  /^lefthook/i,
  /^(?:dot_)?(?:bashrc|bash_profile|bash_aliases|zshrc|zshenv|zprofile|config\.fish)/i,
];

function fields(input: unknown, names: readonly string[]): string[] | undefined {
  if (input === null || typeof input !== "object") return;
  const values = Object.entries(input);
  if (values.length !== names.length) return;
  const found = names.map((name) => (input as Record<string, unknown>)[name]);
  return found.every((value) => typeof value === "string") ? (found as string[]) : undefined;
}

/** Files an edit or write names, or undefined if the call has any form not known here. */
export function targets(tool: string, input: unknown): string[] | undefined {
  if (tool === "write") {
    const path = fields(input, ["path", "content"])?.[0];
    return path === undefined ? undefined : [path];
  }
  if (tool !== "edit" || input === null || typeof input !== "object") return;
  const args = input as Record<string, unknown>;
  if (Object.keys(args).some((key) => key !== "input" && key !== "path" && key !== "paths")) return;
  const text = args.input;
  if (typeof text !== "string" || !text.startsWith("@@:open ")) return;
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("@@:open ")) paths.push(line.slice("@@:open ".length));
    else if (line.startsWith("@@:") && !EDIT_HEADER.test(line)) return;
  }
  // omp 19.9.1 reports deduplicated targets alongside the patch. The patch
  // still defines eligibility; metadata can only send a call to the checker.
  if (Object.hasOwn(args, "path") && !paths.every((path) => path === args.path)) return;
  if (Object.hasOwn(args, "paths")) {
    const remaining = new Set(paths);
    if (!Array.isArray(args.paths) || !args.paths.every((path) => remaining.delete(path)) || remaining.size) return;
  }
  return paths;
}

const read = (path: string) => readFileSync(path, "utf8").trim();
const after = (text: string, prefix: string) => (text.startsWith(prefix) ? text.slice(prefix.length) : undefined);

/** Whether `root`, a directory with a `.git` entry, is a linked worktree on a branch other than the default. */
function onWorkingBranch(root: string): boolean {
  const link = join(root, ".git");
  // The main checkout has a directory here. A submodule has a file, but not under worktrees/.
  if (!lstatSync(link).isFile()) return false;
  const target = after(read(link), "gitdir: ");
  if (target === undefined) return false;
  const gitDir = realpathSync(resolve(root, target));
  if (basename(dirname(gitDir)) !== "worktrees") return false;
  // Git's own record must point back here, so a stray .git file can't claim someone else's worktree.
  if (realpathSync(resolve(gitDir, read(join(gitDir, "gitdir")))) !== realpathSync(link)) return false;
  const branch = after(read(join(gitDir, "HEAD")), "ref: refs/heads/");
  if (!branch || branch === ".invalid" || branch === "main" || branch === "master") return false;
  const remoteHead = join(resolve(gitDir, read(join(gitDir, "commondir"))), "refs/remotes/origin/HEAD");
  // Without a recorded default branch, this one could be it: the read throws, and the edit is checked.
  return read(remoteHead) !== `ref: refs/remotes/origin/${branch}`;
}

function isOrdinaryFile(path: string, cwd: string, mayCreate: boolean): boolean {
  if (!PLAIN_PATH.test(path) || path !== path.trim() || /\sall$/i.test(path)) return false;
  const named = resolve(cwd, path);
  const entry = lstatSync(named, { throwIfNoEntry: false });
  // A symlink or hard link can lead to a file outside the worktree.
  if (entry ? !entry.isFile() || entry.nlink !== 1 : !mayCreate) return false;
  let folder = dirname(named);
  while (!lstatSync(folder, { throwIfNoEntry: false })) folder = dirname(folder);
  const real = join(realpathSync(folder), relative(folder, named));
  let root = realpathSync(folder);
  while (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })) {
    if (root === dirname(root)) return false;
    root = dirname(root);
  }
  const inside = relative(root, real);
  if (inside === "" || isAbsolute(inside)) return false;
  // A leading ".." is a dot path too.
  if (inside.split(sep).some((part) => PROTECTED.some((rule) => rule.test(part)))) return false;
  return onWorkingBranch(root);
}

export function isWorktreeEdit(tool: string, input: unknown, cwd: string): boolean {
  try {
    const paths = targets(tool, input);
    if (!paths?.length || AUTO_MODE.test(JSON.stringify(input))) return false;
    return paths.every((path) => isOrdinaryFile(path, cwd, tool === "write"));
  } catch {
    return false;
  }
}
