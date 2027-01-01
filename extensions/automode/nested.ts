/**
 * Lets a one-time approval cover the tool calls the approved call makes, so that one decision isn't asked twice.
 * The user approved the text in the prompt, and a script can build a call that never appeared there. So a nested
 * call is covered only if one approved argument calls its tool and holds every one of its arguments. Anything else,
 * including an argument computed at run time, gets the normal check.
 */

/** Identifies a call among all agents that share the process. */
export interface CallRef {
  session: string;
  agentId?: string;
  call: string;
}

const keyOf = ({ session, agentId, call }: CallRef) => JSON.stringify([session, agentId, call]);

/** Every value in a tool input, with the name it was given under. Empty values count: they can mean "all". */
export function* values(input: unknown, name = ""): Generator<[name: string, value: unknown]> {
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

/** Whether one approved argument, in any of its readings, has the whole call. */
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
  /**
   * Each approved argument on its own, as shown and with string escapes read. They are never joined: a call pieced
   * together from two arguments isn't one the user saw.
   */
  readonly #arguments = new Map<string, readonly (readonly string[])[]>();

  add(ref: CallRef, input: unknown): void {
    const shown = [...values(input)].map(([, value]) => String(value));
    this.#arguments.set(
      keyOf(ref),
      shown.map((text) => [text, readEscapes(text)]),
    );
  }

  /** The call ended, or a new call reuses its id. */
  end(ref: CallRef): void {
    this.#arguments.delete(keyOf(ref));
  }

  clear(): void {
    this.#arguments.clear();
  }

  covers(parent: CallRef, tool: string, input: unknown): boolean {
    return this.#arguments.get(keyOf(parent))?.some((texts) => shows(texts, tool, input)) ?? false;
  }
}

/** How much earlier than its limit a script may close its prompts. */
const LIMIT_SLACK_MS = 250;

interface Script {
  tool: string;
  started: number;
  /** Seconds, once known. */
  limit?: number;
  /** Prompts for calls it made that have no answer yet. */
  open: number;
  denied: boolean;
  /** The limit closed one of its prompts. */
  expired: boolean;
}

const ranOut = ({ started, limit }: Script) =>
  limit !== undefined && performance.now() - started + LIMIT_SLACK_MS >= limit * 1_000;

/**
 * Scripts in progress. omp doesn't pause a script's time limit while an extension's prompt is open, except for an
 * eval cell that waits for one of omp's own tools. It reports a prompt the limit closed like one the user closed, so
 * the clock has to tell them apart. What the script prints can't: it could claim anything.
 */
export class RunningScripts {
  readonly #scripts = new Map<string, Script>();

  /** The call may run now, so its time limit starts. */
  start(ref: CallRef, tool: string, input: unknown): void {
    const limit = (input as { timeout?: unknown } | undefined)?.timeout;
    this.#scripts.set(keyOf(ref), {
      tool,
      started: performance.now(),
      ...(typeof limit === "number" && limit > 0 && { limit }),
      open: 0,
      denied: false,
      expired: false,
    });
  }

  /** The limit that keeps running while a call this script made waits for the user, in seconds if it is known. */
  limit(ref: CallRef, tool: string): { limit?: number } | undefined {
    const script = this.#scripts.get(keyOf(ref));
    if (!script || (script.tool === "eval" && !tool.startsWith("mcp__"))) return undefined;
    return script.limit === undefined ? {} : { limit: script.limit };
  }

  /** Runs one prompt for a call the script made. */
  async prompt(
    ref: CallRef,
    tool: string,
    ask: () => Promise<"approved" | "denied" | "dismissed">,
  ): Promise<"approved" | "denied" | "dismissed" | "timed_out"> {
    const script = this.#scripts.get(keyOf(ref));
    if (!script) return ask();
    const limited = this.limit(ref, tool) !== undefined;
    if (limited) script.open++;
    try {
      const answer = await ask();
      if (answer === "denied") script.denied = true;
      if (answer !== "dismissed" || !limited || !ranOut(script)) return answer;
      script.expired = true;
      return "timed_out";
    } finally {
      if (limited) script.open--;
    }
  }

  /**
   * omp returned a result for the script. Says what the agent can't tell from it about the steps that needed the user.
   * `limit` is the one omp applied, if it says so. In the background, the script itself goes on.
   */
  result(ref: CallRef, background: boolean, limit?: number): "waiting" | "expired" | "denied" | undefined {
    const script = this.#scripts.get(keyOf(ref));
    if (!script) return undefined;
    script.limit = limit ?? script.limit;
    if (background) return script.open > 0 ? "waiting" : undefined;
    this.#scripts.delete(keyOf(ref));
    if (script.expired || (script.open > 0 && ranOut(script))) return "expired";
    return script.denied ? "denied" : undefined;
  }

  clear(): void {
    this.#scripts.clear();
  }
}
