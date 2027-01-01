import { setTimeout as delay } from "node:timers/promises";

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

/** How long to wait for a script's own result after one of its prompts closed without an answer. */
const SCRIPT_END_MS = 2_000;
/** How much earlier than its limit a background script may close its prompts. */
const LIMIT_SLACK_MS = 250;

interface Script {
  tool: string;
  started: number;
  /** Seconds, once known. */
  limit?: number;
  /** Runs in the background: omp already returned its result, and reports the end in a message. */
  background: boolean;
  /** Prompts for calls it made that have no answer yet. */
  open: number;
  denied: boolean;
  /** Settles when the script's result arrives: whether its time ran out. */
  ended: Promise<boolean>;
  end: (expired: boolean) => void;
}

/**
 * Scripts in progress. omp doesn't pause a script's time limit while an extension's prompt is open, except for an
 * eval cell that waits for one of omp's own tools. It reports a prompt the limit closed like one the user closed. Only the script's own result tells them apart, or the clock if
 * omp moved the script to the background.
 */
export class RunningScripts {
  readonly #scripts = new Map<string, Script>();

  /** The call may run now, so its time limit starts. */
  start(ref: CallRef, tool: string, input: unknown): void {
    let end: Script["end"] = () => {};
    const ended = new Promise<boolean>((resolve) => {
      end = resolve;
    });
    const limit = (input as { timeout?: unknown } | undefined)?.timeout;
    this.#scripts.set(keyOf(ref), {
      tool,
      started: performance.now(),
      ...(typeof limit === "number" && limit > 0 && { limit }),
      background: false,
      open: 0,
      denied: false,
      ended,
      end,
    });
  }

  /** The limit that keeps running while a call this script made waits for the user, in seconds if it is known. */
  limit(ref: CallRef, tool: string): { limit?: number } | undefined {
    const script = this.#scripts.get(keyOf(ref));
    if (!script || (script.tool === "eval" && !tool.startsWith("mcp__"))) return undefined;
    return script.limit === undefined ? {} : { limit: script.limit };
  }

  /** Runs one prompt for a call the script made. An unanswered one counts as open until the script's fate is known. */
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
      if (answer !== "dismissed" || !limited) return answer;
      if (script.background) {
        const spent = performance.now() - script.started + LIMIT_SLACK_MS;
        return script.limit !== undefined && spent >= script.limit * 1_000 ? "timed_out" : "dismissed";
      }
      const waited = new AbortController();
      const expired = await Promise.race([
        script.ended,
        delay(SCRIPT_END_MS, false, { signal: waited.signal }).catch(() => false),
      ]);
      waited.abort();
      return expired ? "timed_out" : "dismissed";
    } finally {
      if (limited) script.open--;
    }
  }

  /** omp moved the script to the background. Says whether one of its steps is waiting for the user. */
  background(ref: CallRef, limit: number | undefined): boolean {
    const script = this.#scripts.get(keyOf(ref));
    if (!script) return false;
    script.background = true;
    script.limit ??= limit;
    return script.open > 0;
  }

  /** The script's result arrived. Says what the agent can't tell from it about the steps that needed the user. */
  end(ref: CallRef, expired: boolean): "expired" | "denied" | undefined {
    const script = this.#scripts.get(keyOf(ref));
    this.#scripts.delete(keyOf(ref));
    script?.end(expired);
    if (expired && script?.open) return "expired";
    return script?.denied ? "denied" : undefined;
  }

  clear(): void {
    this.#scripts.clear();
  }
}
