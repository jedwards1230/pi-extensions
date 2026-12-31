/**
 * Configuration for the automode extension: one JSON file, `<agent dir>/automode.json`, or the
 * path in PI_AUTOMODE_CONFIG. No file means the extension is off.
 *
 * Every field is documented in extensions/automode/README.md. Keep the two in sync.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_RULES, DEFAULTS_MARKER, QUESTION_IDS, type Rules } from "./policy.ts";

type Env = Record<string, string | undefined>;

export const CONFIG_ENV = "PI_AUTOMODE_CONFIG";
export const LOG_LEVELS = ["off", "decisions", "full"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface AutomodeConfig {
  /** Start each session with checks on. */
  enabled: boolean;
  /** API root, e.g. https://llm.example.com/v1. */
  baseUrl: string;
  /** Environment variable that holds the API key. */
  apiKeyEnv: string;
  /** File whose trimmed contents are the key, when the variable is unset. */
  apiKeyFile?: string;
  /** Stage 1, the decision model. No model: every check goes straight to stage 2. */
  judge: { model?: string; runBelow: number; stopFrom: number; timeoutMs: number };
  /** Stage 2, the chat model. An unset effort leaves the provider's default unchanged. */
  chat: { model: string; maxTokens: number; timeoutMs: number; reasoningEffort?: "low" };
  /** Limit for one whole check. */
  totalTimeoutMs: number;
  onStop: "block" | "ask";
  /** Tools that run unchecked. */
  skipTools: string[];
  context: {
    userMessages: number;
    userMessageChars: number;
    /** Maximum visible assistant text paired with a direct reply; zero disables excerpts. */
    assistantProposalChars: number;
    toolCalls: number;
    toolCallChars: number;
    /** A larger action is stopped, not clipped. */
    maxActionChars: number;
    /** A longer subagent task is clipped. */
    delegatedTaskChars: number;
  };
  rules: Rules;
  log: { level: LogLevel; dir: string };
}

/** omp gives a tool_call handler 30 s by default; leave room for everything around the requests. */
export const MAX_TOTAL_TIMEOUT_MS = 28_000;

export const DEFAULTS = {
  enabled: true,
  apiKeyEnv: "PI_AUTOMODE_API_KEY",
  judge: { runBelow: 0.2, stopFrom: 0.8, timeoutMs: 5_000 },
  chat: { maxTokens: 3_000, timeoutMs: 15_000 },
  totalTimeoutMs: 25_000,
  onStop: "block",
  skipTools: ["read", "grep", "find", "ls", "glob", "ast_grep", "todo", "ask", "wait", "think", "yield"],
  context: {
    userMessages: 6,
    userMessageChars: 8_000,
    assistantProposalChars: 2_000,
    toolCalls: 8,
    toolCallChars: 1_000,
    maxActionChars: 60_000,
    delegatedTaskChars: 12_000,
  },
  log: { level: "decisions", dir: "automode-log" },
} as const;

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;

function object(value: unknown, name: string, keys: readonly string[]): Obj {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ConfigError(`${name} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      throw new ConfigError(`unknown setting ${name === "automode.json" ? "" : `${name}.`}${key}`);
  }
  return value as Obj;
}

function text(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${name} must be a non-empty string`);
  return value.trim();
}

function int(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function share(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new ConfigError(`${name} must be from 0 to 1`);
  return value;
}

function oneOf<T extends string>(value: unknown, name: string, options: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (!options.includes(value as T)) throw new ConfigError(`${name} must be one of ${options.join(", ")}`);
  return value as T;
}

function list(value: unknown, name: string, defaults: readonly string[]): string[] {
  if (value === undefined) return [...defaults];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === ""))
    throw new ConfigError(`${name} must be a list of non-empty strings`);
  return (value as string[]).flatMap((v) => (v === DEFAULTS_MARKER ? defaults : [v]));
}

function url(value: unknown): string {
  const raw = text(value, "baseUrl");
  if (raw === undefined) throw new ConfigError("baseUrl is required");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError("baseUrl is not a valid URL");
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(parsed.hostname))
  ) {
    throw new ConfigError("baseUrl must use HTTPS or numeric loopback HTTP");
  }
  if (parsed.username || parsed.password) throw new ConfigError("baseUrl must not hold credentials");
  if (parsed.search || parsed.hash) throw new ConfigError("baseUrl must not have a query or fragment");
  return raw.replace(/\/+$/, "");
}

/** Absolute path; `~/` is the home directory, anything relative is under the agent dir. */
function path(value: string, agentDir: string): string {
  if (value === "~" || value.startsWith("~/")) return join(homedir(), value.slice(1));
  return isAbsolute(value) ? value : resolve(agentDir, value);
}

function rules(value: unknown): Rules {
  const raw = object(value, "rules", ["environment", ...QUESTION_IDS]);
  const out: Rules = structuredClone(DEFAULT_RULES);
  out.environment = list(raw.environment, "rules.environment", DEFAULT_RULES.environment);
  for (const id of QUESTION_IDS) {
    const group = object(raw[id], `rules.${id}`, ["stop", "run"]);
    out[id] = {
      stop: list(group.stop, `rules.${id}.stop`, DEFAULT_RULES[id].stop),
      run: list(group.run, `rules.${id}.run`, DEFAULT_RULES[id].run),
    };
    if (out[id].stop.length === 0) throw new ConfigError(`rules.${id}.stop must not be empty`);
  }
  return out;
}

export function parseConfig(value: unknown, agentDir: string): AutomodeConfig {
  if (value === undefined) throw new ConfigError("automode.json is empty");
  const raw = object(value, "automode.json", [
    "enabled",
    "baseUrl",
    "apiKeyEnv",
    "apiKeyFile",
    "judge",
    "chat",
    "totalTimeoutMs",
    "onStop",
    "skipTools",
    "context",
    "rules",
    "log",
  ]);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean")
    throw new ConfigError("enabled must be true or false");
  const judge = object(raw.judge, "judge", ["model", "runBelow", "stopFrom", "timeoutMs"]);
  const chat = object(raw.chat, "chat", ["model", "maxTokens", "timeoutMs", "reasoningEffort"]);
  const context = object(raw.context, "context", Object.keys(DEFAULTS.context));
  const log = object(raw.log, "log", ["level", "dir"]);

  const chatModel = text(chat.model, "chat.model");
  if (chatModel === undefined) throw new ConfigError("chat.model is required");
  const reasoningEffort = chat.reasoningEffort;
  if (reasoningEffort !== undefined && reasoningEffort !== "low")
    throw new ConfigError('chat.reasoningEffort must be "low" when set');
  const runBelow = share(judge.runBelow, "judge.runBelow", DEFAULTS.judge.runBelow);
  const stopFrom = share(judge.stopFrom, "judge.stopFrom", DEFAULTS.judge.stopFrom);
  if (runBelow > stopFrom) throw new ConfigError("judge.runBelow must not be above judge.stopFrom");
  const skipTools = list(raw.skipTools, "skipTools", DEFAULTS.skipTools);
  const mcp = skipTools.find((name) => /^mcp([_-]|$)/i.test(name));
  if (mcp !== undefined) throw new ConfigError(`skipTools must not list an MCP tool (${mcp})`);
  const keyFile = text(raw.apiKeyFile, "apiKeyFile");
  const d = DEFAULTS.context;

  return {
    enabled: raw.enabled ?? DEFAULTS.enabled,
    baseUrl: url(raw.baseUrl),
    apiKeyEnv: text(raw.apiKeyEnv, "apiKeyEnv") ?? DEFAULTS.apiKeyEnv,
    ...(keyFile !== undefined && { apiKeyFile: path(keyFile, agentDir) }),
    judge: {
      ...(judge.model !== undefined && { model: text(judge.model, "judge.model") as string }),
      runBelow,
      stopFrom,
      timeoutMs: int(judge.timeoutMs, "judge.timeoutMs", DEFAULTS.judge.timeoutMs, 100, MAX_TOTAL_TIMEOUT_MS),
    },
    chat: {
      model: chatModel,
      maxTokens: int(chat.maxTokens, "chat.maxTokens", DEFAULTS.chat.maxTokens, 64, 32_000),
      timeoutMs: int(chat.timeoutMs, "chat.timeoutMs", DEFAULTS.chat.timeoutMs, 100, MAX_TOTAL_TIMEOUT_MS),
      ...(reasoningEffort === "low" && { reasoningEffort }),
    },
    totalTimeoutMs: int(raw.totalTimeoutMs, "totalTimeoutMs", DEFAULTS.totalTimeoutMs, 100, MAX_TOTAL_TIMEOUT_MS),
    onStop: oneOf(raw.onStop, "onStop", ["block", "ask"] as const, DEFAULTS.onStop),
    skipTools,
    context: {
      userMessages: int(context.userMessages, "context.userMessages", d.userMessages, 1, 100),
      userMessageChars: int(context.userMessageChars, "context.userMessageChars", d.userMessageChars, 100, 200_000),
      assistantProposalChars: int(
        context.assistantProposalChars,
        "context.assistantProposalChars",
        d.assistantProposalChars,
        0,
        8_000,
      ),
      toolCalls: int(context.toolCalls, "context.toolCalls", d.toolCalls, 0, 100),
      toolCallChars: int(context.toolCallChars, "context.toolCallChars", d.toolCallChars, 50, 200_000),
      maxActionChars: int(context.maxActionChars, "context.maxActionChars", d.maxActionChars, 100, 1_000_000),
      delegatedTaskChars: int(
        context.delegatedTaskChars,
        "context.delegatedTaskChars",
        d.delegatedTaskChars,
        0,
        200_000,
      ),
    },
    rules: rules(raw.rules),
    log: {
      level: oneOf(log.level, "log.level", LOG_LEVELS, DEFAULTS.log.level),
      dir: path(text(log.dir, "log.dir") ?? DEFAULTS.log.dir, agentDir),
    },
  };
}

export function configPath(agentDir: string, env: Env): string {
  const override = env[CONFIG_ENV]?.trim();
  return override ? path(override, agentDir) : join(agentDir, "automode.json");
}

/**
 * undefined: not configured. A file that exists but can't be used throws, so the caller can stop
 * calls instead of quietly running without checks. So does a missing file named by the variable.
 */
export function configReader(agentDir: string, env: Env): () => AutomodeConfig | undefined {
  const file = configPath(agentDir, env);
  const required = !!env[CONFIG_ENV]?.trim();
  let cached: { body: string; config: AutomodeConfig } | undefined;
  return () => {
    let body: string;
    try {
      body = readFileSync(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !required) return undefined;
      throw new ConfigError(`can't read the config file (${code ?? "error"})`);
    }
    if (cached?.body === body) return cached.config;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.replace(/^\uFEFF/, ""));
    } catch {
      throw new ConfigError("automode.json is not valid JSON");
    }
    const config = parseConfig(parsed, agentDir);
    cached = { body, config };
    return config;
  };
}

export function loadConfig(agentDir: string, env: Env): AutomodeConfig | undefined {
  return configReader(agentDir, env)();
}

/** The key, read for each check so a rotated file works without a restart. Never put it in an error. */
export function readKey(cfg: AutomodeConfig, env: Env): string | undefined {
  let key = env[cfg.apiKeyEnv]?.trim();
  if (!key && cfg.apiKeyFile !== undefined) {
    try {
      key = readFileSync(cfg.apiKeyFile, "utf8").trim();
    } catch {
      return undefined;
    }
  }
  return key && /^[A-Za-z0-9._~+/-]+=*$/.test(key) ? key : undefined;
}
