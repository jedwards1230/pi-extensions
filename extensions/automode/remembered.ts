/**
 * What counts as the same step on the same target, so that one approval isn't asked for again in the same request.
 * Only a step that names its target in full is recognized. Anything else has no key, and is always asked about.
 */
import { readShell } from "./repos.ts";
import { AUTO_MODE, targets } from "./worktree.ts";

/** Commands whose words alone say what they act on. A script, a manifest or the current branch could change. */
const NAMED = [
  /^git push [^-\s]\S* [^-\s]/,
  /^gh (?:pr|issue|release|run|workflow) [a-z-]+ [^-\s]/,
  /^kubectl (?:scale|delete|cordon|uncordon|drain|rollout [a-z]+) [^-\s]/,
  /^systemctl (?:start|stop|restart|reload) [^-\s]/,
  /^argocd app [a-z]+ [^-\s]/,
];
/** Words that make the shell, a file, a selector or the current branch decide on the target. */
const OPEN = /[$`*?[\]{}!\\…]|^(?:-[fFklA]|--(?:all|selector|filename|file|kustomize|body-file)\b)|^\+?HEAD\b/;
/** A script that mentions one of these can change what a name such as `origin`, or a command without a cluster, means. */
const RETARGETS = /\b(?:remotes?|config|kubeconfig|contexts?|set-default|auth|login)\b/i;
/** So can an edit of a file in one of these places. */
const SETTINGS = /(?:^|\/)\.(?:git|kube|config|ssh)/;
/** What an edit puts into its target, which can differ from one edit to the next. */
const CONTENT = new Set(["content", "operations", "edits"]);

/** Steps that neither act nor read a file, so they can stand next to the one that counts. */
const harmless = ([program = "", ...args]: readonly string[]) =>
  ["cd", "set", "true", ":", "echo"].includes(program) ||
  (["head", "tail"].includes(program) && args.every((arg) => arg.startsWith("-")));

/** Whether the call can give the words of an approved step another target. */
export function retargets(tool: string, input: unknown): boolean {
  if (tool.startsWith("mcp__")) return false;
  const paths = targets(tool, input);
  return paths ? paths.some((path) => SETTINGS.test(path)) : RETARGETS.test(JSON.stringify(input) ?? "");
}

/** The first step that does something, after the folders it changes to, if it names its target. */
function shellStep(command: string, flagged?: string): string[][] | undefined {
  const { steps, plain } = readShell(command);
  const all = steps.filter((words) => words.length > 0);
  const at = all.findIndex((words) => !harmless(words));
  const step = all[at];
  if (!step || !NAMED.some((pattern) => pattern.test(step.join(" ")))) return undefined;
  const alone = plain && all.slice(at + 1).every(harmless);
  if (!alone) {
    // In a longer script the user judged the flagged step, not the rest.
    const quote = readShell(flagged ?? "");
    const quoted = quote.steps.filter((words) => words.length > 0);
    if (!quote.plain || JSON.stringify(quoted) !== JSON.stringify([step])) return undefined;
  }
  if ((alone ? all : all.slice(0, at + 1)).flat().some((word) => OPEN.test(word))) return undefined;
  return [...all.slice(0, at).filter(([program]) => program === "cd"), step];
}

/**
 * Identifies the kind of action and its target, or undefined if the call doesn't make both clear. `scope` is where the
 * key is valid. `flagged` is the part of an approved call that its prompt pointed at; without it, the step has to be
 * all the call does.
 */
export function stepKey(scope: string, tool: string, input: unknown, flagged?: string): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const args = Object.entries(input).filter(([, value]) => value !== undefined);
  let target: unknown;
  if (tool === "bash") {
    const { command } = input as { command?: unknown };
    if (typeof command !== "string" || args.some(([name]) => name !== "command" && name !== "timeout"))
      return undefined;
    target = shellStep(command, flagged);
  } else if (tool === "edit" || tool === "write") {
    target = targets(tool, input)?.sort();
  } else if (tool.startsWith("mcp__")) {
    const named = args.filter(([name]) => !CONTENT.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
    if (named.some(([, value]) => typeof value === "string" && value !== "")) target = named;
  }
  return target === undefined || AUTO_MODE.test(JSON.stringify([scope, input]))
    ? undefined
    : JSON.stringify([scope, tool, target]);
}
