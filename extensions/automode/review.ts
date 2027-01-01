import type { ActionState, Explanation } from "./decision.ts";
import { values } from "./nested.ts";

const primaryFields = ["action", "helper_id", "entity_id", "config"] as const;

const escapeNote = "Nonprinting characters are shown as `\\u{…}`.";

function showNonprinting(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    if (char === "\n" || char === "\t") return char;
    return `\\u{${char.codePointAt(0)?.toString(16)}}`;
  });
}

/** Display untrusted input as literal text, including commands that contain Markdown fences. */
function literalBlock(text: string): string {
  const visible = showNonprinting(text);
  let length = 3;
  for (const run of visible.matchAll(/`{3,}/g)) length = Math.max(length, run[0].length + 1);
  const fence = "`".repeat(length);
  const note = visible === text ? "" : `${escapeNote}\n\n`;
  return `${note}${fence}\n${visible}\n${fence}`;
}

function argumentLines(args: Record<string, unknown>, omit: string[] = []): string[] {
  const line = (key: string) => `${/^[\w.-]+$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(args[key])}`;
  const lines: string[] = [];
  for (const key of primaryFields) if (Object.hasOwn(args, key)) lines.push(line(key));
  for (const key of Object.keys(args)) {
    if (!omit.includes(key) && !primaryFields.some((field) => field === key)) lines.push(line(key));
  }
  return lines;
}

export const APPROVE = "Approve";
export const DENY = "Deny";

export interface Stop {
  /** Fixed local wording. */
  reason: string;
  /** What the checker wrote, as received. */
  explanation?: Explanation;
  /** Set when the call writes to somebody else's repository: which, and whether that's more than the checker's word. */
  otherRepo?: { names: readonly string[]; certain: boolean };
  /** Set for a call made by a script, whose own time limit, in seconds, runs on while the prompt is open. */
  script?: { limit?: number };
  /** Set when an approval also covers the same step later in the request. */
  repeats?: boolean;
}

const MAX_LINE = 200;
const short = (text: string) => (text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text);

/**
 * The checker's description as one plain line. The command it describes can steer it, so it can't add lines, markup or
 * links, and one that argues for an answer is dropped.
 */
function describe(summary = ""): string | undefined {
  const plain = summary
    .replace(/[\p{C}\p{Z}]+/gu, " ")
    .replace(/[`*~|<>#\\[\]]|[a-z][a-z+.-]*:\/\//gi, "")
    .trim();
  if (!/\p{L}{2}/u.test(plain) || /\b(?:approv|authori[sz]|safe|harmless|no risk|trust)/i.test(plain)) return undefined;
  return short(plain);
}

/** The part the checker pointed at, if it really is in the call, and where a long argument has it. */
function locate(quote = "", input: unknown): { text: string; where: string } | undefined {
  if (quote.trim().length < 4) return undefined;
  const text = short(showNonprinting(quote));
  for (const [, value] of values(input)) {
    if (typeof value !== "string") continue;
    const at = value.indexOf(quote);
    if (at < 0) continue;
    const lines = value.split("\n").length;
    const where =
      lines > 1 && value.indexOf(quote, at + 1) < 0
        ? ` (line ${value.slice(0, at).split("\n").length} of ${lines})`
        : "";
    return { text, where };
  }
  // The checker reads the input as JSON, so it may quote it that way.
  return JSON.stringify(input)?.includes(quote) ? { text, where: "" } : undefined;
}

/** What the user has to judge, most important first. Each is one line, so that none can pass for the action. */
function headlines(
  { reason, explanation, otherRepo, script, repeats }: Stop,
  why: string,
  input: unknown,
  quote = (text: string) => text,
): string[] {
  const summary = describe(explanation?.summary);
  const flagged = locate(explanation?.flagged, input);
  const limit = script?.limit === undefined ? "its time limit" : `its ${script.limit} s time limit`;
  return [
    ...(otherRepo
      ? [
          `Writes to a repository ${otherRepo.certain ? "you don't own" : "you may not own, the checker says"}: ` +
            (otherRepo.names.join(", ") || "the call doesn't name it"),
        ]
      : []),
    ...(summary ? [`What it does, as the checker describes it (may be wrong): ${summary}`] : []),
    ...(flagged ? [`Flagged part${flagged.where}: ${quote(flagged.text)}`] : []),
    `${why} ${reason}`,
    ...(script
      ? [
          `Time limit: this step is part of a running script, and ${limit} keeps running. If it runs out, this step doesn't run.`,
        ]
      : []),
    ...(repeats
      ? [
          `If you approve: ${flagged ? "the flagged step" : "this step"} can run again on the same target until you write again or the run ends.`,
        ]
      : []),
  ];
}

/**
 * The same question in the format of omp's own approval prompt, which RPC clients such as Paseo show with
 * Approve and Deny buttons. Those clients show only the text from `Command:` or `Path:` on, so `note` repeats
 * the rest. Undefined when the format can't show the whole action.
 * No fences here: unlike the plain question below, omp's terminal and Paseo show this prompt as plain text, not Markdown.
 */
export function nativeApproval(
  { tool, input }: ActionState["proposed_action"],
  stop: Stop,
): { title: string; note: string } | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const args = input as Record<string, unknown>;
  let shown: string;
  let extra: string[];
  if (tool === "bash" && typeof args.command === "string" && args.command.trim()) {
    shown = `Command: ${args.command}`;
    extra = argumentLines(args, ["command"]);
  } else if (
    tool === "write" &&
    typeof args.path === "string" &&
    typeof args.content === "string" &&
    // Clients read the path as one trimmed line.
    args.path &&
    args.path === args.path.trim() &&
    !/[\r\n]/.test(args.path)
  ) {
    shown = `Path: ${args.path}\nContent:\n${args.content}`;
    extra = argumentLines(args, ["path", "content"]);
  } else return undefined;
  const visible = showNonprinting(shown);
  // One line each, so that an argument can't pass for the start of the action.
  const facts = [
    ...headlines(stop, `Reason: Auto mode stopped this ${tool} call.`, input),
    ...(extra.length ? [`Other arguments: ${showNonprinting(extra.join(", "))}`] : []),
    ...(visible === shown ? [] : [`Note: ${escapeNote}`]),
  ];
  return { title: [`Allow tool: ${tool}`, ...facts, visible].join("\n"), note: facts.join("\n") };
}

/** The plain question for every other call. Terminals show it as text, Paseo as Markdown, so arguments are fenced. */
export function reviewDetails({ tool, input }: ActionState["proposed_action"], stop: Stop): string {
  const label = /^[\w.:-]+$/.test(tool) ? `\`${tool}\`` : `\n\n${literalBlock(tool)}`;
  const lines = headlines(stop, "Why it stopped:", input, (text) => `\n\n${literalBlock(text)}`);
  const header = ["Auto mode stopped this action. Run it once?", ...lines, `Tool: ${label}`].join("\n\n");
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return `${header}\n\nArguments:\n\n${literalBlock(JSON.stringify(input) ?? "(none)")}`;
  }
  const args = input as Record<string, unknown>;
  if (tool === "bash" && typeof args.command === "string") {
    const command = `${header}\n\nCommand:\n\n${literalBlock(args.command)}`;
    const extra = argumentLines(args, ["command"]);
    return extra.length ? `${command}\n\nOther arguments:\n\n${literalBlock(extra.join("\n"))}` : command;
  }
  return `${header}\n\nArguments:\n\n${literalBlock(argumentLines(args).join("\n") || "(none)")}`;
}
