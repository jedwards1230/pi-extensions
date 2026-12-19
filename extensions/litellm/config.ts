/**
 * Configuration for the LiteLLM provider.
 *
 * Sources, highest precedence first:
 *   1. Environment variables (PI_LITELLM_*)
 *   2. The `litellm` object in the global Pi settings file (<agentDir>/settings.json)
 *   3. Defaults below
 *
 * Every field is documented in extensions/litellm/README.md. Keep the two in sync.
 */

import type { OpenAICompletionsCompat } from "@earendil-works/pi-ai";

export type ApiFlavor = "openai-completions" | "anthropic-messages";

export interface ModelOverride {
  name?: string;
  api?: ApiFlavor;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
  compat?: OpenAICompletionsCompat;
}

export interface LiteLLMConfig {
  /** Pi provider id: models appear as `<providerId>/<model>`. */
  providerId: string;
  /** Display name in /model and /login. */
  name: string;
  /** OpenAI-compatible base URL of the LiteLLM proxy, including `/v1`. */
  baseUrl: string;
  /** Environment variable that holds the LiteLLM virtual key. */
  apiKeyEnv: string;
  /** Only model ids matching this regex are listed. */
  include?: RegExp;
  /** Model ids matching this regex are hidden. Applied after `include`. */
  exclude?: RegExp;
  /** Context window for models LiteLLM has no metadata for. */
  defaultContextWindow: number;
  /** Max output tokens for models LiteLLM has no metadata for. */
  defaultMaxTokens: number;
  /** Fetch the model list once at startup so headless runs (`pi -p`) see current models. */
  seed: boolean;
  /** Upper bound for the startup fetch. */
  seedTimeoutMs: number;
  /** Upper bound for every other model-list fetch. */
  fetchTimeoutMs: number;
  /** Default chat API for discovered models. */
  api: ApiFlavor;
  /** Model ids matching this regex use the Anthropic Messages API (LiteLLM's /v1/messages). */
  anthropicModels?: RegExp;
  /** Compat flags applied to every openai-completions model. */
  compat: OpenAICompletionsCompat;
  /** Per-model overrides keyed by exact model id (settings file only). */
  models: Record<string, ModelOverride>;
}

export const DEFAULTS = {
  providerId: "litellm",
  name: "LiteLLM",
  baseUrl: "http://localhost:4000/v1",
  apiKeyEnv: "PI_LITELLM_API_KEY",
  defaultContextWindow: 128_000,
  defaultMaxTokens: 16_384,
  seed: true,
  seedTimeoutMs: 2_000,
  fetchTimeoutMs: 15_000,
  api: "openai-completions",
  // LiteLLM forwards unknown params to the backend; `store` is rejected by several.
  compat: { supportsStore: false },
} as const satisfies Partial<LiteLLMConfig>;

/** Env var for each scalar field. */
export const ENV = {
  providerId: "PI_LITELLM_PROVIDER_ID",
  name: "PI_LITELLM_NAME",
  baseUrl: "PI_LITELLM_BASE_URL",
  apiKeyEnv: "PI_LITELLM_API_KEY_ENV",
  include: "PI_LITELLM_INCLUDE",
  exclude: "PI_LITELLM_EXCLUDE",
  defaultContextWindow: "PI_LITELLM_DEFAULT_CONTEXT_WINDOW",
  defaultMaxTokens: "PI_LITELLM_DEFAULT_MAX_TOKENS",
  seed: "PI_LITELLM_SEED",
  seedTimeoutMs: "PI_LITELLM_SEED_TIMEOUT_MS",
  fetchTimeoutMs: "PI_LITELLM_FETCH_TIMEOUT_MS",
  api: "PI_LITELLM_API",
  anthropicModels: "PI_LITELLM_ANTHROPIC_MODELS",
} as const;

export class ConfigError extends Error {
  override name = "ConfigError";
}

type Raw = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** Env wins when set to a non-empty string; otherwise the settings value. */
function pick(env: Env, settings: Raw, key: keyof typeof ENV): unknown {
  const fromEnv = env[ENV[key]];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return settings[key];
}

function str(value: unknown, field: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`litellm.${field} must be a non-empty string`);
  }
  return value.trim();
}

function int(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`litellm.${field} must be a positive integer`);
  }
  return n;
}

function bool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(v)) return true;
    if (["0", "false", "no", "off"].includes(v)) return false;
  }
  throw new ConfigError(`litellm.${field} must be a boolean (true/false/1/0)`);
}

function regex(value: unknown, field: string): RegExp | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new ConfigError(`litellm.${field} must be a regular expression string`);
  }
  try {
    return new RegExp(value);
  } catch (error) {
    throw new ConfigError(`litellm.${field} is not a valid regular expression: ${(error as Error).message}`);
  }
}

function api(value: unknown, field: string, fallback: ApiFlavor): ApiFlavor {
  if (value === undefined) return fallback;
  if (value === "openai-completions" || value === "anthropic-messages") return value;
  throw new ConfigError(`litellm.${field} must be "openai-completions" or "anthropic-messages"`);
}

export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("litellm.baseUrl must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError("litellm.baseUrl must use http or https");
  }
  if (url.username || url.password) {
    throw new ConfigError("litellm.baseUrl must not embed credentials; use the API key instead");
  }
  if (url.search || url.hash) {
    throw new ConfigError("litellm.baseUrl must not have a query string or fragment");
  }
  return url.toString().replace(/\/+$/, "");
}

function overrides(value: unknown): Record<string, ModelOverride> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new ConfigError("litellm.models must be an object keyed by model id");
  const out: Record<string, ModelOverride> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!isObject(raw)) throw new ConfigError(`litellm.models["${id}"] must be an object`);
    const field = (f: string) => `models["${id}"].${f}`;
    const o: ModelOverride = {};
    if (raw.name !== undefined) o.name = str(raw.name, field("name"), "");
    if (raw.api !== undefined) o.api = api(raw.api, field("api"), DEFAULTS.api);
    if (raw.reasoning !== undefined) o.reasoning = bool(raw.reasoning, field("reasoning"), false);
    if (raw.contextWindow !== undefined) o.contextWindow = int(raw.contextWindow, field("contextWindow"), 1);
    if (raw.maxTokens !== undefined) o.maxTokens = int(raw.maxTokens, field("maxTokens"), 1);
    if (raw.input !== undefined) {
      if (!Array.isArray(raw.input) || !raw.input.every((i) => i === "text" || i === "image")) {
        throw new ConfigError(`litellm.${field("input")} must be an array of "text" | "image"`);
      }
      o.input = raw.input as ("text" | "image")[];
    }
    if (raw.compat !== undefined) {
      if (!isObject(raw.compat)) throw new ConfigError(`litellm.${field("compat")} must be an object`);
      o.compat = raw.compat as OpenAICompletionsCompat;
    }
    out[id] = o;
  }
  return out;
}

/**
 * Build the effective config. `settings` is the raw `litellm` value from settings.json
 * (anything; validated here). Throws ConfigError on invalid input.
 */
export function resolveConfig(env: Env, settings: unknown): LiteLLMConfig {
  if (settings !== undefined && !isObject(settings)) {
    throw new ConfigError("the `litellm` settings entry must be an object");
  }
  const s: Raw = settings ?? {};
  const compat = s.compat;
  if (compat !== undefined && !isObject(compat)) throw new ConfigError("litellm.compat must be an object");

  const providerId = str(pick(env, s, "providerId"), "providerId", DEFAULTS.providerId);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(providerId)) {
    throw new ConfigError("litellm.providerId may contain only letters, digits, '.', '_' and '-'");
  }
  const apiKeyEnv = str(pick(env, s, "apiKeyEnv"), "apiKeyEnv", DEFAULTS.apiKeyEnv);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new ConfigError("litellm.apiKeyEnv must be an environment variable name");
  }

  return {
    providerId,
    name: str(pick(env, s, "name"), "name", DEFAULTS.name),
    baseUrl: normalizeBaseUrl(str(pick(env, s, "baseUrl"), "baseUrl", DEFAULTS.baseUrl)),
    apiKeyEnv,
    include: regex(pick(env, s, "include"), "include"),
    exclude: regex(pick(env, s, "exclude"), "exclude"),
    defaultContextWindow: int(
      pick(env, s, "defaultContextWindow"),
      "defaultContextWindow",
      DEFAULTS.defaultContextWindow,
    ),
    defaultMaxTokens: int(pick(env, s, "defaultMaxTokens"), "defaultMaxTokens", DEFAULTS.defaultMaxTokens),
    seed: bool(pick(env, s, "seed"), "seed", DEFAULTS.seed),
    seedTimeoutMs: int(pick(env, s, "seedTimeoutMs"), "seedTimeoutMs", DEFAULTS.seedTimeoutMs),
    fetchTimeoutMs: int(pick(env, s, "fetchTimeoutMs"), "fetchTimeoutMs", DEFAULTS.fetchTimeoutMs),
    api: api(pick(env, s, "api"), "api", DEFAULTS.api),
    anthropicModels: regex(pick(env, s, "anthropicModels"), "anthropicModels"),
    compat: { ...DEFAULTS.compat, ...((compat as OpenAICompletionsCompat | undefined) ?? {}) },
    models: overrides(s.models),
  };
}
