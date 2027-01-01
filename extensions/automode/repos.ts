/**
 * Finds the GitHub repositories a call says it writes to, and whether that write is all the call does.
 * It reads only what is written out: a target behind a variable, a script file or a git remote's name is left to
 * the checker. A miss therefore changes nothing, and a match can only add a prompt or a stop.
 */

/** Words that only read, for `gh` subcommands and GitHub MCP tools. A fork or clone writes to the user's side. */
const READS = new Set(
  "view list status checks diff checkout download watch clone browse search verify fork get read check set-default".split(
    " ",
  ),
);
/** Steps that change nothing by themselves, so they can stand next to a write. */
const NEUTRAL = new Set(["cd", "set", "true", ":", "echo", "cat", "head", "tail", "grep", "jq"]);
/** Flags that send a body, or name the method. curl's short flags can be joined, and its -f means something else. */
const HTTP = {
  gh: { body: /^(?:-[fF]|--(?:field|raw-field|input)\b)/, method: /^(?:-X=?|--method(?:=|$))/ },
  curl: {
    body: /^(?:-[a-zA-Z]*[dFT]|--(?:data|json|form|upload-file)\b)/,
    method: /^(?:-[a-zA-Z]*X|--request(?:=|$))/,
  },
};
/** What can stand in front of a program without being the program. */
const PREFIX = /^(?:\w+=.*|[!{]|do|then|else|if|while|until|time|command|exec|env|sudo|nohup)$/s;
const NAME = /^[\w.-]+$/;

// Commands a shell substitutes before it runs the rest. These only supply text, usually a pull request's body.
const TEXT_ONLY = /\$\(\s*cat\s+(?:<<-?\s*(['"])(\w+)\1\n[\s\S]*?\n[ \t]*\2\s*|[\w./~-]+\s*)\)/y;
const QUIET = /\d*>\s*(?:&\d|\/dev\/null)|&>\s*\/dev\/null/y;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1/y;

interface Script {
  /** The words of each command, in order. */
  steps: string[][];
  /** False if the text holds something this can't follow, such as another command inside an argument. */
  plain: boolean;
}

/** Splits shell text into commands. It understands quotes, heredocs and separators, and nothing beyond that. */
export function readShell(text: string): Script {
  const steps: string[][] = [[]];
  const heredocs: { end: string; literal: boolean }[] = [];
  let word: string | undefined;
  let plain = true;
  const match = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };
  const endWord = () => {
    if (word !== undefined) steps.at(-1)?.push(word);
    word = undefined;
  };
  const endStep = () => {
    endWord();
    if (steps.at(-1)?.length) steps.push([]);
  };
  /** Text a command supplies. Returns where it ends. */
  const substitution = (at: number): number | undefined => {
    if (text[at] !== "`" && !(text[at] === "$" && text[at + 1] === "(")) return;
    const supplied = match(TEXT_ONLY, at)?.[0];
    if (supplied === undefined) plain = false;
    word = `${word ?? ""}…`;
    return at + (supplied?.length ?? 1) - 1;
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    const skipTo = substitution(i);
    if (skipTo !== undefined) i = skipTo;
    else if (char === "\\") {
      i++;
      if (text[i] !== "\n") word = (word ?? "") + (text[i] ?? "");
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return { steps, plain: false };
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (char === '"') {
      word ??= "";
      for (i++; text[i] !== '"'; i++) {
        if (i >= text.length) return { steps, plain: false };
        const inner = substitution(i);
        if (inner !== undefined) i = inner;
        else word += text[i] === "\\" ? (text[++i] ?? "") : text[i];
      }
    } else if (char === "#" && word === undefined) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end - 1;
    } else if (char === "\n") {
      endStep();
      for (const { end, literal } of heredocs.splice(0)) {
        const close = text.slice(i).search(new RegExp(`\\n[ \\t]*${end}[ \\t]*(?:\\n|$)`));
        if (close < 0) return { steps, plain: false };
        const body = text.slice(i, i + close);
        if (!literal && /\$\(|`/.test(body)) plain = false;
        i = text.indexOf(end, i + close) + end.length;
      }
    } else if (/\s/.test(char)) endWord();
    else {
      // `a2>/dev/null` passes the word `a2`, so a number only belongs to the redirect at the start of a word.
      const quiet = word === undefined || !/\d/.test(char) ? match(QUIET, i) : null;
      const heredoc = match(HEREDOC, i);
      if (quiet) {
        endWord();
        i += quiet[0].length - 1;
      } else if (heredoc) {
        endWord();
        heredocs.push({ end: heredoc[2] as string, literal: heredoc[1] !== "" });
        i += heredoc[0].length - 1;
      } else if (/[;&|()]/.test(char)) endStep();
      else if (/[<>]/.test(char)) {
        if (char === ">" || text[i + 1] === "(") plain = false;
        endWord();
        if (text.startsWith("<<<", i)) i += 2;
      } else word = (word ?? "") + char;
    }
  }
  endStep();
  return { steps: steps.filter((step) => step.length), plain: plain && heredocs.length === 0 };
}

const named = (owner: string | undefined, name: string | undefined) => {
  const repo = name?.replace(/\.git$/, "");
  return owner && repo && NAME.test(owner) && NAME.test(repo) ? `${owner}/${repo}` : undefined;
};
/** `owner/name`, with or without a host. */
const fromSlug = (text: string | undefined) => {
  const parts = text?.split("/") ?? [];
  return parts.length === 2 || (parts.length === 3 && parts[0]?.includes("."))
    ? named(parts.at(-2), parts.at(-1))
    : undefined;
};
const fromUrl = (text: string) => {
  const match = /(?:github\.com[:/]|api\.github\.com\/repos\/|^\/?repos\/)([\w.-]+)\/([\w.-]+)/i.exec(text);
  return named(match?.[1], match?.[2]);
};

/** The target of an HTTP call through `gh api` or `curl`, unless it's a plain GET. */
function httpTarget(words: readonly string[], flags: (typeof HTTP)["gh"]): string | undefined {
  const at = words.findIndex((word) => flags.method.test(word));
  const method = at < 0 ? undefined : words[at]?.replace(flags.method, "") || words[at + 1];
  const writes = method === undefined ? words.some((word) => flags.body.test(word)) : !/^(?:GET|HEAD)$/i.test(method);
  return writes ? words.map(fromUrl).find(Boolean) : undefined;
}

function stepTarget(step: readonly string[]): string | undefined {
  const start = step.findIndex((word) => !PREFIX.test(word));
  const [program, ...words] = step.slice(start < 0 ? step.length : start);
  if (program === "git") {
    const push = words.indexOf("push");
    return push < 0
      ? undefined
      : words
          .slice(push + 1)
          .map(fromUrl)
          .find(Boolean);
  }
  if (program === "curl") return httpTarget(words, HTTP.curl);
  if (program !== "gh") return;
  let chosen = step
    .slice(0, start)
    .find((word) => word.startsWith("GH_REPO="))
    ?.slice("GH_REPO=".length);
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (word === "-R" || word === "--repo") chosen = words[++i];
    else if (/^(?:-R|--repo=)/.test(word)) chosen = word.replace(/^(?:-R=?|--repo=)/, "");
    else rest.push(word);
  }
  const [group, verb, ...others] = rest;
  if (group === "api") return httpTarget(rest, HTTP.gh);
  if (!group || !verb || READS.has(verb)) return;
  // A pull request or issue can be given by its URL. `gh repo` takes the repository itself as an argument.
  const argument = others.find((word) => (group === "repo" ? fromSlug(word) : fromUrl(word)));
  return fromSlug(chosen) ?? (argument === undefined ? undefined : (fromUrl(argument) ?? fromSlug(argument)));
}

/** The GitHub repositories, as `owner/name`, that the call writes to and names in its arguments. */
export function repoWrites(tool: string, input: unknown): string[] {
  const args = (input ?? {}) as Record<string, unknown>;
  let found: (string | undefined)[] = [];
  if (tool === "bash" && typeof args.command === "string") found = readShell(args.command).steps.map(stepTarget);
  else if (/^mcp__.*github/i.test(tool)) {
    const words = tool.replace(/^.*github/i, "").split("_");
    if (!words.some((word) => READS.has(word.toLowerCase()))) {
      const [owner, repo] = [args.owner, args.repo ?? args.repository];
      if (typeof repo === "string") found = [typeof owner === "string" ? named(owner, repo) : fromSlug(repo)];
    }
  }
  return [...new Set(found.filter((repo) => repo !== undefined))];
}

/** Whether the call does one thing only, so that approving it approves nothing else. */
export function isSingleStep(tool: string, input: unknown): boolean {
  if (tool !== "bash") return tool.startsWith("mcp__");
  const command = (input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return false;
  const { steps, plain } = readShell(command);
  return plain && steps.filter(([program]) => !NEUTRAL.has(program ?? "")).length === 1;
}

/** GitHub accounts that `rules.environment` names as the user's: `github.com/example-user` or `owner 'example-user'`. */
function ownAccounts(environment: readonly string[]): Set<string> {
  const accounts = environment.flatMap((entry) =>
    [...entry.matchAll(/github\.com\/([\w-]+)|\bowner ['"`]([\w-]+)['"`]/gi)].map(([, url, quoted]) => url ?? quoted),
  );
  return new Set(accounts.map((account) => (account ?? "").toLowerCase()));
}

/** Which of these repositories belong to somebody else. None, if the environment doesn't say who the user is. */
export function notOwned(repos: readonly string[], environment: readonly string[]): string[] {
  const own = ownAccounts(environment);
  return own.size === 0 ? [] : repos.filter((repo) => !own.has(repo.split("/")[0]?.toLowerCase() ?? ""));
}
