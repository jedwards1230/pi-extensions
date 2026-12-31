import type { ActionState } from "./decision.ts";

const primaryFields = ["action", "helper_id", "entity_id", "config"] as const;

const escapeNote = "Nonprinting characters are shown as `\\u{…}`.";

function showNonprinting(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => {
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

/**
 * The same question in the format of omp's own approval prompt, which RPC clients such as Paseo show with
 * Approve and Deny buttons. Those clients show only the text from `Command:` or `Path:` on, so `note` repeats
 * the rest. Undefined when the format can't show the whole action.
 * No fences here: unlike `confirm`, omp's terminal and Paseo show this prompt as plain text, not Markdown.
 */
export function nativeApproval(
  { tool, input }: ActionState["proposed_action"],
  reason: string,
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
    `Reason: Auto mode stopped this ${tool} call. ${reason}`,
    ...(extra.length ? [`Other arguments: ${showNonprinting(extra.join(", "))}`] : []),
    ...(visible === shown ? [] : [`Note: ${escapeNote}`]),
  ];
  return { title: [`Allow tool: ${tool}`, ...facts, visible].join("\n"), note: facts.join("\n") };
}

export function reviewDetails({ tool, input }: ActionState["proposed_action"], reason: string): string {
  const label = /^[\w.:-]+$/.test(tool) ? `\`${tool}\`` : `\n\n${literalBlock(tool)}`;
  const header = `Tool: ${label}\n\nWhy it stopped: ${reason}`;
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
