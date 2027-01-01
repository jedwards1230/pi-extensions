/**
 * Lets a one-time approval cover the tool calls the approved call makes, so that one decision isn't asked twice.
 * The user approved the text in the prompt, and a script can build a call that never appeared there. So a nested
 * call is covered only if that text calls its tool and holds every one of its arguments. Anything else, including
 * an argument computed at run time, gets the normal check.
 */

/** Identifies a call among all agents that share the process. */
export interface CallRef {
  session: string;
  agentId?: string;
  call: string;
}

/** Every value in a tool input, with the name it was given under. Empty values count: they can mean "all". */
function* values(input: unknown, name = ""): Generator<[name: string, value: unknown]> {
  if (input === undefined) return;
  if (input === null || typeof input !== "object") yield [name, input];
  else if (Array.isArray(input)) {
    if (input.length === 0) yield [name, "[]"];
    for (const item of input) yield* values(item, name);
  } else {
    if (name && Object.keys(input).length === 0) yield [name, "{}"];
    for (const [key, value] of Object.entries(input)) yield* values(value, key);
  }
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };
const readEscapes = (text: string) =>
  text.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (_all, code?: string, char = "") =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : (ESCAPES[char] ?? char),
  );

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/**
 * Whether `text` calls the tool, rather than only mentioning it. `mcp__notes_page_edit` is `notes.page.edit(` or
 * `tool.mcp__notes_page_edit(` in code and `mcp-notes page edit` in a shell. This doesn't parse the script, so a
 * call written out in a comment or a string still counts.
 */
function callsTool(text: string, tool: string): boolean {
  const parts = tool
    .replace(/^mcp__/, "")
    .split("_")
    .filter(Boolean)
    .map(literal);
  const name = parts.join("[ ._-]{1,2}");
  const code = `(?<![\\w-])(?:mcp__)?${name}(?:["'\`]\\])?\\(`;
  const shell = `(?<=^|[;&|(\`]|\\b(?:do|then|else)\\s)\\s*mcp-${name}(?![\\w-])`;
  return parts.length > 0 && new RegExp(tool.startsWith("mcp__") ? `${code}|${shell}` : code, "m").test(text);
}

/** A bare `true` says nothing, so a flag has to appear with its name: `force: true`, `"force":true`, `--force`. */
function setsFlag(text: string, name: string, on: boolean): boolean {
  const flag = name.split("_").filter(Boolean).map(literal).join("[_-]");
  const pair = `(?<![\\w-])${flag}["']?\\s*[:=]\\s*${on}(?!\\w)`;
  return flag !== "" && new RegExp(`${pair}|(?<!\\S)--${on ? "" : "no-"}${flag}(?![\\w=-])`, "i").test(text);
}

/**
 * Whether `text` holds `value` as a whole: a quoted string, or a single word between separators. Part of a longer
 * string doesn't count, since `rm -r /data` also begins `rm -r /data/cache`.
 */
function holds(text: string, value: string): boolean {
  const exact = literal(value);
  const quoted = `(?<=(["'\`]))${exact}(?=\\1)`;
  const word = `(?<![^\\s"'\`=,:()[\\]{}])${exact}(?![^\\s"'\`,;:()[\\]{}|])`;
  return new RegExp(value === "" || /\s/.test(value) ? quoted : `${quoted}|${word}`).test(text);
}

function shows(texts: readonly string[], tool: string, input: unknown): boolean {
  return (
    texts.some((text) => callsTool(text, tool)) &&
    [...values(input)].every(([name, value]) =>
      texts.some((text) => (typeof value === "boolean" ? setsFlag(text, name, value) : holds(text, String(value)))),
    )
  );
}

/** Calls the user approved in one-time review that are still running. */
export class RunningApprovals {
  /** The approved text, as shown and with string escapes read. */
  readonly #texts = new Map<string, readonly string[]>();
  readonly #key = ({ session, agentId, call }: CallRef) => JSON.stringify([session, agentId, call]);

  add(ref: CallRef, input: unknown): void {
    const shown = [...values(input)].map(([, value]) => String(value)).join("\n");
    this.#texts.set(this.#key(ref), [shown, readEscapes(shown)]);
  }

  /** The call ended, or a new call reuses its id. */
  end(ref: CallRef): void {
    this.#texts.delete(this.#key(ref));
  }

  clear(): void {
    this.#texts.clear();
  }

  covers(parent: CallRef, tool: string, input: unknown): boolean {
    const texts = this.#texts.get(this.#key(parent));
    return texts !== undefined && shows(texts, tool, input);
  }
}
