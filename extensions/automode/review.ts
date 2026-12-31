import type { ActionState } from "./decision.ts";

const primaryFields = ["action", "helper_id", "entity_id", "config"] as const;

/** Display untrusted input as literal text, including commands that contain Markdown fences. */
function literalBlock(text: string): string {
  const visible = text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => {
    if (char === "\n" || char === "\t") return char;
    return `\\u{${char.codePointAt(0)?.toString(16)}}`;
  });
  let length = 3;
  for (const run of visible.matchAll(/`{3,}/g)) length = Math.max(length, run[0].length + 1);
  const fence = "`".repeat(length);
  const note = visible === text ? "" : "Nonprinting characters are shown as `\\u{…}`.\n\n";
  return `${note}${fence}\n${visible}\n${fence}`;
}

function argumentLines(args: Record<string, unknown>, omit?: string): string[] {
  const line = (key: string) => `${/^[\w.-]+$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(args[key])}`;
  const lines: string[] = [];
  for (const key of primaryFields) if (Object.hasOwn(args, key)) lines.push(line(key));
  for (const key of Object.keys(args)) {
    if (key !== omit && !primaryFields.some((field) => field === key)) lines.push(line(key));
  }
  return lines;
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
    const extra = argumentLines(args, "command");
    return extra.length ? `${command}\n\nOther arguments:\n\n${literalBlock(extra.join("\n"))}` : command;
  }
  return `${header}\n\nArguments:\n\n${literalBlock(argumentLines(args).join("\n") || "(none)")}`;
}
