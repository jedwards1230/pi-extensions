import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const PREFIX = "agent_auto_mode_v1 ";
const POLL_MS = 8000;
const HEARTBEAT_MS = 60000;
const MAX_LINE = 256 * 1024;
const READ_WINDOW = MAX_LINE * 2;
const MAX_MS = 120000;
const MAX_STATE = 16 * 1024 * 1024;
const MAX_VERSIONS = 64 * 1024;
const RUNTIME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const VERSION_FIELDS = ["harness", "extension", "policy"];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const POLICY_HASH = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REVIEW_REASONS = new Set(["consent", "unaskedChange", "leak", "weaken", "outward", "unspecified"]);
// "not_approved" is from before omp recorded which of denied, dismissed and timed_out it was.
const REVIEW_RESULTS = new Set(["approved", "denied", "dismissed", "timed_out", "not_approved", "error"]);
/** Why omp ran a call without asking a checker, or stopped one whatever the checker said. */
const RULES = {
  allow: new Set(["worktree-edit", "approved-parent", "repeated-approval"]),
  block: new Set(["other-repository"]),
};
// Exact public names only. Never derive a label from a custom tool name or prefix.
const OMP_TOOLS = new Set([
  // OMP core tools
  "ask",
  "ast_edit",
  "ast_grep",
  "bash",
  "browser",
  "debug",
  "edit",
  "eval",
  "find",
  "git",
  "glob",
  "grep",
  "ls",
  "lsp",
  "read",
  "task",
  "think",
  "todo",
  "wait",
  "web_search",
  "write",
  "yield",
  // Paseo native registry
  "speak",
  "browser_list_hosts",
  "browser_list_tabs",
  "browser_new_tab",
  "browser_snapshot",
  "browser_click",
  "browser_fill",
  "browser_wait",
  "browser_type",
  "browser_keypress",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_screenshot",
  "browser_upload",
  "browser_hover",
  "browser_select",
  "browser_drag",
  "browser_logs",
  "browser_evaluate",
  "browser_scroll",
  "browser_resize",
  "browser_close_tab",
  "list_hosts",
  "create_workspace",
  "list_workspaces",
  "inspect_workspace",
  "archive_workspace",
  "rename_workspace",
  "update_workspace",
  "create_agent",
  "send_agent_prompt",
  "subscribe_agent",
  "unsubscribe_agent",
  "list_agent_subscriptions",
  "get_agent_status",
  "get_agent_activity",
  "list_agents",
  "cancel_agent",
  "archive_agent",
  "kill_agent",
  "update_agent",
  "set_agent_mode",
  "list_pending_permissions",
  "respond_to_permission",
  "list_providers",
  "list_models",
  "list_profiles",
  "inspect_provider",
  "list_workspace_scripts",
  "start_workspace_script",
  "stop_workspace_script",
  "list_terminals",
  "create_terminal",
  "kill_terminal",
  "capture_terminal",
  "send_terminal_keys",
  "create_schedule",
  "create_heartbeat",
  "delete_heartbeat",
  "list_schedules",
  "inspect_schedule",
  "pause_schedule",
  "resume_schedule",
  "delete_schedule",
  "update_schedule",
  "schedule_logs",
  "run_schedule_once",
  "subscribe_change_request",
  "unsubscribe_change_request",
]);
const CHECK_FAILURES = new Set([
  "credential-in-input",
  "deadline",
  "http",
  "invalid-json",
  "invalid-scores",
  "invalid-verdict",
  "rate-limit",
  "timeout",
  "unavailable",
]);
const TOKEN_FIELDS = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"];
const GUARD_REQUEST = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const GUARDS = new Set(["precommit-default-branch-guard", "worktree-remove-guard", "file-protection", "multiple"]);
const GUARD_REASONS = new Set(["default_branch", "unresolved_target", "guard_policy"]);
const TIMED_GUARD_EVENTS = new Set(["approved", "denied", "dismissed", "error"]);
const GUARD_BLOCK_CAUSES = new Set(["timeout", "error", "policy"]);
const PI_LOCAL_KINDS = new Set([
  "deterministic-hard-deny",
  "deterministic-path-deny",
  "inside-working-directory",
  "permissions.allow",
  "permissions.ask",
  "permissions.deny",
  "read-only",
  "setup",
]);
const ROOTS = [
  ["pi-sessions", "pi", [".pi", "agent", "sessions"], "-pi-automode.jsonl"],
  ["pi-ephemeral", "pi", [".pi", "agent", "extensions", "pi-automode", "logs"], "-pi-automode.jsonl"],
  ["omp", "omp", [".omp", "agent", "automode-log"], ".jsonl"],
];
const DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdPath = (handle) => `/proc/self/fd/${handle.fd}`;
const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP";
const decision = (agent, outcome, route) => ({ kind: "decision", agent, outcome, route });
const check = (agent, stage, status, ms) => ({ kind: "check", agent, stage, status, ms });
const outcome = (value) => (value === "allow" ? "allow" : value === "block" ? "block" : undefined);
const matching = (pattern, value) => typeof value === "string" && pattern.test(value);
const modelOf = (value) => (matching(MODEL, value) ? { model: value } : {});
const duration = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= MAX_MS;

// What omp recorded with the call. These replace the installed versions, which can be newer than a running session.
function recordedVersions(row) {
  return {
    ...(matching(COMMIT, row.extension) ? { extension: row.extension.slice(0, 7) } : {}),
    ...(matching(POLICY_HASH, row.policy) ? { policy: row.policy.slice(0, 8) } : {}),
  };
}

function projectReview(row) {
  const { reason, event, ms } = row;
  if (!REVIEW_REASONS.has(reason)) return;
  if (event === "requested") {
    if (ms !== undefined) return;
  } else if (!REVIEW_RESULTS.has(event) || !Number.isSafeInteger(ms) || ms < 0) return;
  return {
    kind: "review",
    agent: "omp",
    reason,
    event,
    ...(ms === undefined ? {} : { ms }),
    ...recordedVersions(row),
    ...(OMP_TOOLS.has(row.tool) && { tool: row.tool }),
  };
}

function projectGuard({ request, guard, reason, event, ms }) {
  if (!matching(GUARD_REQUEST, request) || !GUARDS.has(guard) || !GUARD_REASONS.has(reason)) return;
  if (event === "requested" || event === "unattended") {
    if (ms !== undefined) return;
  } else if (!TIMED_GUARD_EVENTS.has(event) || !Number.isSafeInteger(ms) || ms < 0) return;
  return { kind: "guard_approval", agent: "omp", request, guard, reason, event, ...(ms === undefined ? {} : { ms }) };
}

// "multiple" is for approvals only: each guard that blocks gets its own row.
function projectGuardBlock({ request, guard, cause }) {
  if (!matching(GUARD_REQUEST, request) || !GUARDS.has(guard) || guard === "multiple") return;
  if (!GUARD_BLOCK_CAUSES.has(cause)) return;
  return { kind: "guard_block", agent: "omp", request, guard, cause };
}

// Project only literals and validated values; never forward the source payload.
function* project(agent, record) {
  if (agent === "pi") {
    if (record?.type === "decision") {
      const result = outcome(record.outcome);
      if (result && record.kind === "classifier") yield decision("pi", result, "classifier");
      else if (result && PI_LOCAL_KINDS.has(record.kind)) yield decision("pi", result, "local");
    } else if (record?.type === "classifier" && duration(record.durationMs)) {
      const final = outcome(record.parsed?.decision);
      const attempt = Array.isArray(record.attempts) ? record.attempts.at(-1) : undefined;
      // A successful retry is OK. Fail-closed results also have parsed.decision=block,
      // so require a valid response from the final attempt, not just a final decision.
      const stop = attempt?.response?.stopReason;
      const text = attempt?.response?.text;
      const ok =
        final &&
        attempt?.response?.errorMessage === undefined &&
        attempt?.error === undefined &&
        ((attempt?.stage === "fast" &&
          stop === "stop" &&
          typeof text === "string" &&
          text.trim() === "0" &&
          final === "allow") ||
          (attempt?.stage === "detailed" && stop === "toolUse" && outcome(attempt.parsed?.decision) === final));
      yield { ...check("pi", "pi-classifier", ok ? "ok" : "error", record.durationMs), ...modelOf(record.model) };
    }
    return;
  }
  if (record?.version !== 1) return;
  const row = record.row;
  if (row?.type === "guard_approval") {
    const approval = projectGuard(row);
    if (approval) yield approval;
    return;
  }
  if (row?.type === "guard_block") {
    const block = projectGuardBlock(row);
    if (block) yield block;
    return;
  }
  if (row?.type === "review") {
    const review = projectReview(row);
    if (review) yield review;
    return;
  }
  if (row?.type !== "decision") return;
  const result =
    row.decision === "run"
      ? "allow"
      : row.decision === "stop"
        ? "block"
        : row.decision === "skip"
          ? "skip"
          : row.decision === "error"
            ? "error"
            : undefined;
  if (!result) return;
  const recorded = recordedVersions(row);
  const review = row.reviewMode === "ask" && outcome(result) ? { review_mode: "ask" } : {};
  const attempts = Array.isArray(row.attempts) ? row.attempts : [];
  let judge = false;
  let chat = false;
  let confirm = false;
  for (const attempt of attempts) {
    // omp produces at most one attempt per stage. Ignore duplicate or unknown stages.
    let stage;
    if (attempt?.stage === "judge" && !judge) {
      judge = true;
      confirm = attempt.stop === true;
      stage = "jev";
    } else if (attempt?.stage === "chat" && !chat) {
      chat = true;
      stage = "haiku";
    } else continue;
    if (duration(attempt.ms)) {
      const ok =
        attempt.error === undefined &&
        Number.isInteger(attempt.status) &&
        attempt.status >= 200 &&
        attempt.status < 300;
      const projected = {
        ...check("omp", stage, ok ? "ok" : "error", attempt.ms),
        ...recorded,
        // Older full traces only have the configured label in the request.
        ...modelOf(attempt.model ?? attempt.request?.model),
      };
      if (stage === "haiku" && attempt.effort === "low") projected.effort = "low";
      if (!ok && CHECK_FAILURES.has(attempt.error)) {
        projected.failure = attempt.error === "http" && attempt.status === 429 ? "rate-limit" : attempt.error;
      }
      for (const field of TOKEN_FIELDS) {
        const count = attempt.usage?.[field];
        if (Number.isSafeInteger(count) && count >= 0) projected[field] = count;
      }
      yield projected;
    }
  }
  let route;
  if (row.source === "judge") route = "jev";
  else if (row.source === "chat") route = confirm ? "confirm" : judge ? "fallback" : "haiku";
  else if (row.source === "local" || (row.source === undefined && result === "skip")) route = "local";
  else return;
  const rule =
    (result === "block" || route === "local") && RULES[result]?.has(row.rule) ? { rule: row.rule } : undefined;
  yield {
    ...decision("omp", result, route),
    ...recorded,
    ...((route !== "local" || rule) && review),
    ...rule,
    ...(OMP_TOOLS.has(row.tool) && { tool: row.tool }),
    ...(result === "block" && REVIEW_REASONS.has(row.reason) && { reason: row.reason }),
  };
}

// Pin each parent while opening its immediate child. O_NOFOLLOW alone on a full
// path only protects the last component and leaves directory replacement races.
async function openDirectory(path) {
  let directory = await open("/", DIR);
  try {
    for (const part of path.split("/").filter(Boolean)) {
      const parent = directory;
      directory = await open(`${fdPath(parent)}/${part}`, DIR);
      await parent.close();
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

async function* discover(directory, suffix, onError) {
  try {
    for await (const entry of await opendir(fdPath(directory))) {
      const path = `${fdPath(directory)}/${entry.name}`;
      if (entry.isDirectory()) {
        let child;
        try {
          child = await open(path, DIR);
          yield* discover(child, suffix, onError);
        } catch (error) {
          if (!missing(error)) onError();
        } finally {
          await child?.close();
        }
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        yield path;
      }
    }
  } catch (error) {
    if (!missing(error)) onError();
  }
}

// The device number can change when Kubernetes reattaches the same PVC.
const fileKey = (rootId, info) => `${rootId}:${info.ino}:${info.birthtimeNs}`;

async function readSpan(file, buffer, from, length) {
  let used = 0;
  while (used < length) {
    const { bytesRead } = await file.read(buffer, used, length - used, from + used);
    if (bytesRead === 0) break;
    used += bytesRead;
  }
  return buffer.subarray(0, used);
}

async function readChunk(rootId, path, key, previous, baseline, buffer) {
  const file = await open(path, FILE);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || key !== fileKey(rootId, info)) return;
    const size = Number(info.size);
    if (!Number.isSafeInteger(size)) throw new Error("unsupported file size");
    if (baseline) {
      if (size === 0 || (await readSpan(file, buffer, size - 1, 1))[0] === 10) {
        return { cursor: [size, false], size: info.size };
      }
      const start = Math.max(0, size - MAX_LINE - 1);
      const bytes = await readSpan(file, buffer, start, size - start);
      const lf = bytes.lastIndexOf(10);
      const end = start + bytes.length;
      return {
        cursor: lf < 0 ? (end > MAX_LINE ? [end, true] : [0, false]) : [start + lf + 1, false],
        size: info.size,
      };
    }

    // Append-only writers; reset a file if truncation was visible at the poll.
    const [start, dropping] = previous && size >= previous[0] ? previous : [0, false];
    const bytes = await readSpan(file, buffer, start, Math.min(READ_WINDOW, size - start));
    return { start, dropping, bytes, size: info.size, eof: start + bytes.length >= size };
  } finally {
    await file.close();
  }
}

async function consume(agent, { start, dropping, bytes }, emit) {
  let head = 0;
  for (let lf = bytes.indexOf(10); lf >= 0; lf = bytes.indexOf(10, head)) {
    if (!dropping && lf > head && lf - head <= MAX_LINE) {
      let record;
      try {
        record = JSON.parse(bytes.toString("utf8", head, lf));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      for (const row of project(agent, record)) await emit(row);
    }
    dropping = false;
    head = lf + 1;
  }
  // Do not advance past a partial eligible line. If it is already too large,
  // persist the discard flag so its suffix cannot be parsed after a restart.
  if (dropping || bytes.length - head > MAX_LINE) return [start + bytes.length, true];
  return [start + head, false];
}

async function readState(path, runtime) {
  let file;
  try {
    file = await open(path, FILE);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_STATE) throw new Error("invalid checkpoint file");
    const state = JSON.parse(await file.readFile("utf8"));
    if (state?.version !== 1 || state.runtime !== runtime || !Array.isArray(state.cursors)) {
      throw new Error("invalid checkpoint");
    }
    for (const [key, cursor] of state.cursors) {
      if (
        typeof key !== "string" ||
        !/^(pi-sessions|pi-ephemeral|omp):\d+:-?\d+$/.test(key) ||
        !Array.isArray(cursor) ||
        cursor.length !== 2 ||
        !Number.isSafeInteger(cursor[0]) ||
        cursor[0] < 0 ||
        typeof cursor[1] !== "boolean"
      )
        throw new Error("invalid checkpoint cursor");
    }
    return new Map(state.cursors);
  } finally {
    await file.close();
  }
}

// Written by whatever installs the agents. Reject anything that is not a short version string.
async function readVersions(path) {
  if (path === undefined) return {};
  if (!isAbsolute(path)) throw new Error("expected an absolute --versions path");
  let file;
  try {
    file = await open(path, FILE);
  } catch (error) {
    // Labels are optional: keep exporting without them if the installer wrote no file.
    if (error.code === "ENOENT") return {};
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_VERSIONS) throw new Error("invalid versions file");
    const source = JSON.parse(await file.readFile("utf8"));
    const versions = {};
    for (const agent of ["pi", "omp"]) {
      if (source?.[agent] === undefined) continue;
      versions[agent] = {};
      for (const field of VERSION_FIELDS) {
        const value = source[agent]?.[field];
        if (value === undefined) continue;
        if (!matching(VERSION, value)) throw new Error("invalid version");
        versions[agent][field] = value;
      }
    }
    return versions;
  } finally {
    await file.close();
  }
}

async function saveState(directory, path, runtime, cursors) {
  const temp = `${fdPath(directory)}/.automode-${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify({ version: 1, runtime, cursors: [...cursors] }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  await directory.sync();
}

// Skip what a file already holds without reading it. Resume at its last byte: if that
// is a newline, the next row is complete; otherwise drop the rest of the unfinished row.
const endOf = ({ size }) => (size === 0n ? [0, false] : [Number(size) - 1, true]);

export async function openCollector({ home, state, runtime, versions: versionsPath }, write) {
  if (typeof runtime !== "string" || !RUNTIME.test(runtime) || !isAbsolute(home ?? "") || !isAbsolute(state ?? "")) {
    throw new Error("expected absolute --home and --state and a valid --runtime label");
  }
  // Fail on a missing or symlinked home instead of treating every source tree as absent.
  await (await openDirectory(resolve(home))).close();
  const versions = await readVersions(versionsPath);
  const directory = await openDirectory(dirname(resolve(state)));
  const statePath = `${fdPath(directory)}/${basename(resolve(state))}`;
  let cursors;
  try {
    cursors = await readState(statePath, runtime);
  } catch (error) {
    await directory.close();
    throw error;
  }
  const buffer = Buffer.allocUnsafe(READ_WINDOW);
  const idle = new Map();
  let readErrors = 0;
  let heartbeatAt = 0;
  const onError = () => {
    readErrors++;
  };
  const emit = (row) => write(`${PREFIX}${JSON.stringify({ runtime, ...row })}\n`);

  return {
    async poll() {
      const baseline = cursors === undefined;
      const current = cursors ?? new Map();
      const seen = new Set();
      const scanned = new Set();
      let complete = true;
      let dirty = baseline;
      const onScanError = () => {
        onError();
        complete = false;
      };
      for (const [rootId, agent, parts, suffix] of ROOTS) {
        let root;
        try {
          root = await openDirectory(resolve(home, ...parts));
        } catch (error) {
          if (!missing(error)) onScanError();
          continue;
        }
        try {
          for await (const path of discover(root, suffix, onScanError)) {
            let key;
            let info;
            let chunk;
            try {
              info = await lstat(path, { bigint: true });
              if (!info.isFile()) continue;
              key = fileKey(rootId, info);
              if (seen.has(key)) continue;
              seen.add(key);
              if (info.nlink !== 1n) {
                if (baseline) current.set(key, endOf(info));
                continue;
              }
              if (current.has(key) && idle.get(key) === info.size) continue;
              chunk = await readChunk(rootId, path, key, current.get(key), baseline, buffer);
            } catch (error) {
              if (missing(error)) continue;
              if (key === undefined) {
                onScanError();
                continue;
              }
              onError();
              if (!baseline) continue;
              // One unreadable file must not hold up the first scan.
              chunk = { cursor: endOf(info), size: info.size };
            }
            if (!chunk) continue;
            const next =
              chunk.cursor ??
              (await consume(agent, chunk, (row) =>
                emit(row.kind.startsWith("guard_") ? row : { ...versions[agent], ...row }),
              ));
            const old = current.get(key);
            if (old?.[0] !== next[0] || old[1] !== next[1]) {
              current.set(key, next);
              dirty = true;
            }
            if (chunk.eof || baseline) idle.set(key, chunk.size);
            else idle.delete(key);
          }
          scanned.add(rootId);
        } finally {
          await root.close();
        }
      }
      // Keep offsets for a root that is missing now: its files may come back,
      // for example after a remount, and must not be exported again.
      if (complete) {
        for (const key of current.keys()) {
          if (seen.has(key) || !scanned.has(key.slice(0, key.indexOf(":")))) continue;
          current.delete(key);
          idle.delete(key);
          dirty = true;
        }
      }
      // Until the first scan has listed every directory, retry it rather than treating
      // files it missed as newly created and exporting their history.
      if (dirty && (!baseline || complete)) {
        await saveState(directory, statePath, runtime, current);
        cursors = current;
      }
      if (performance.now() >= heartbeatAt) {
        await emit({ kind: "heartbeat", read_errors: readErrors });
        for (const [agent, fields] of Object.entries(versions)) await emit({ kind: "version", agent, ...fields });
        heartbeatAt = performance.now() + HEARTBEAT_MS;
      }
    },
    close: () => directory.close(),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      state: { type: "string" },
      runtime: { type: "string" },
      versions: { type: "string" },
    },
  });
  const collector = await openCollector(
    values,
    (line) =>
      new Promise((resolveWrite, reject) =>
        process.stdout.write(line, (error) => (error ? reject(error) : resolveWrite())),
      ),
  );
  try {
    for (;;) {
      await collector.poll();
      await delay(POLL_MS);
    }
  } finally {
    await collector.close();
  }
}

if (import.meta.main) {
  // Never surface Node's exception messages: filesystem and JSON errors may
  // include private paths or input. A fatal startup/checkpoint/output error exits.
  process.stdout.on("error", () => {
    process.exitCode = 1;
  });
  try {
    await main();
  } catch {
    process.exitCode = 1;
  }
}
