/**
 * Configuration for the web extension.
 *
 * Sources, highest precedence first:
 *   1. Environment variables (PI_WEB_*)
 *   2. The `web` object in the global Pi settings file (<agentDir>/settings.json)
 *   3. Defaults below
 *
 * Every field is documented in extensions/web/README.md. Keep the two in sync.
 */

export type Backend = "searxng" | "brave";
const BACKENDS: readonly Backend[] = ["searxng", "brave"];

export interface WebConfig {
  /** SearXNG instance root (JSON output must be enabled). Unset: the backend is off. */
  searxngUrl?: string;
  /** Brave Search API base URL. Used only when a Brave key is configured. */
  braveBaseUrl: string;
  /** Environment variable that holds the Brave Search API key. */
  braveApiKeyEnv: string;
  /** File whose trimmed contents are the Brave key, when the env var is unset. */
  braveApiKeyFile?: string;
  /** Order in which configured backends are tried; the next is used when one fails. */
  backends: Backend[];
  /** When a backend returns no usable results, try the next configured backend. */
  fallbackOnEmpty: boolean;
  /** Upper bound on results per search, and the default count. */
  maxResults: number;
  /** Timeout for one search request. */
  searchTimeoutMs: number;
  /** Register the web_search tool (when a backend is configured). */
  search: boolean;
  /** Register the web_fetch tool. */
  fetch: boolean;
  /** Timeout for one fetch, all redirects included. */
  fetchTimeoutMs: number;
  /** Largest response body web_fetch reads, after decompression. */
  fetchMaxBytes: number;
  /** Characters of page text returned per web_fetch call; the model pages with `offset`. */
  fetchMaxChars: number;
  /** How long a fetched page is reused for follow-up calls (paging). 0 disables the cache. */
  fetchCacheTtlMs: number;
  /** Same-host redirects followed per fetch. Cross-host redirects are reported, not followed. */
  fetchMaxRedirects: number;
  /** Allow web_fetch to reach loopback, private, link-local and other non-public addresses. */
  fetchAllowPrivate: boolean;
  /** User-Agent sent by web_fetch. */
  fetchUserAgent: string;
  /** When non-empty, web_fetch only fetches these domains (and their subdomains). */
  fetchAllowedDomains: string[];
  /** web_fetch never fetches these domains (and their subdomains). */
  fetchBlockedDomains: string[];
}

export const DEFAULTS = {
  braveBaseUrl: "https://api.search.brave.com/res/v1",
  braveApiKeyEnv: "PI_WEB_BRAVE_API_KEY",
  backends: ["searxng", "brave"] as Backend[],
  fallbackOnEmpty: true,
  maxResults: 10,
  searchTimeoutMs: 10_000,
  search: true,
  fetch: true,
  fetchTimeoutMs: 20_000,
  fetchMaxBytes: 5 * 1024 * 1024,
  fetchMaxChars: 40_000,
  fetchCacheTtlMs: 15 * 60_000,
  fetchMaxRedirects: 5,
  fetchAllowPrivate: false,
  fetchUserAgent: "Mozilla/5.0 (compatible; pi-web-extension)",
} as const;

/** Env var for each field. */
export const ENV = {
  searxngUrl: "PI_WEB_SEARXNG_URL",
  braveBaseUrl: "PI_WEB_BRAVE_BASE_URL",
  braveApiKeyEnv: "PI_WEB_BRAVE_API_KEY_ENV",
  braveApiKeyFile: "PI_WEB_BRAVE_API_KEY_FILE",
  backends: "PI_WEB_BACKENDS",
  fallbackOnEmpty: "PI_WEB_FALLBACK_ON_EMPTY",
  maxResults: "PI_WEB_MAX_RESULTS",
  searchTimeoutMs: "PI_WEB_SEARCH_TIMEOUT_MS",
  search: "PI_WEB_SEARCH",
  fetch: "PI_WEB_FETCH",
  fetchTimeoutMs: "PI_WEB_FETCH_TIMEOUT_MS",
  fetchMaxBytes: "PI_WEB_FETCH_MAX_BYTES",
  fetchMaxChars: "PI_WEB_FETCH_MAX_CHARS",
  fetchCacheTtlMs: "PI_WEB_FETCH_CACHE_TTL_MS",
  fetchMaxRedirects: "PI_WEB_FETCH_MAX_REDIRECTS",
  fetchAllowPrivate: "PI_WEB_FETCH_ALLOW_PRIVATE",
  fetchUserAgent: "PI_WEB_FETCH_USER_AGENT",
  fetchAllowedDomains: "PI_WEB_FETCH_ALLOWED_DOMAINS",
  fetchBlockedDomains: "PI_WEB_FETCH_BLOCKED_DOMAINS",
} as const;

export class ConfigError extends Error {
  override name = "ConfigError";
}

type Raw = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

function pick(env: Env, settings: Raw, key: keyof typeof ENV): unknown {
  const fromEnv = env[ENV[key]];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return settings[key];
}

function optStr(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "")
    throw new ConfigError(`web.${field} must be a non-empty string`);
  return value.trim();
}

function str(value: unknown, field: string, fallback: string): string {
  return optStr(value, field) ?? fallback;
}

function int(value: unknown, field: string, fallback: number, min = 1): number {
  if (value === undefined) return fallback;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min) {
    throw new ConfigError(`web.${field} must be an integer >= ${min}`);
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
  throw new ConfigError(`web.${field} must be a boolean (true/false/1/0)`);
}

/** A comma-separated string (env) or an array of strings (settings). */
function list(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  const items = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(items) || !items.every((i) => typeof i === "string")) {
    throw new ConfigError(`web.${field} must be a list of strings`);
  }
  return items.map((i) => i.trim()).filter((i) => i !== "");
}

function domains(value: unknown, field: string): string[] {
  return list(value, field).map((d) => {
    const host = d.toLowerCase().replace(/^\*?\./, "");
    if (!/^[a-z0-9.-]+$/.test(host) || !host.includes(".")) {
      throw new ConfigError(`web.${field} entries must be domain names, e.g. example.com (got "${d}")`);
    }
    return host;
  });
}

function backends(value: unknown): Backend[] {
  if (value === undefined) return [...DEFAULTS.backends];
  const out = list(value, "backends");
  for (const b of out) {
    if (!BACKENDS.includes(b as Backend)) {
      throw new ConfigError(`web.backends entries must be one of ${BACKENDS.join(", ")} (got "${b}")`);
    }
  }
  if (out.length === 0) throw new ConfigError("web.backends must name at least one backend");
  return [...new Set(out)] as Backend[];
}

/** An absolute http(s) URL without credentials, query or fragment; trailing slashes removed. */
export function normalizeUrl(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`web.${field} must be an absolute http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ConfigError(`web.${field} must use http or https`);
  if (url.username || url.password) throw new ConfigError(`web.${field} must not embed credentials`);
  if (url.search || url.hash) throw new ConfigError(`web.${field} must not have a query string or fragment`);
  return url.toString().replace(/\/+$/, "");
}

/** Build the effective config. `settings` is the raw `web` value from settings.json. */
export function resolveConfig(env: Env, settings: unknown): WebConfig {
  if (settings !== undefined && !isObject(settings)) {
    throw new ConfigError("the `web` settings entry must be an object");
  }
  const s: Raw = settings ?? {};
  const searxng = optStr(pick(env, s, "searxngUrl"), "searxngUrl");
  const braveApiKeyEnv = str(pick(env, s, "braveApiKeyEnv"), "braveApiKeyEnv", DEFAULTS.braveApiKeyEnv);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(braveApiKeyEnv)) {
    throw new ConfigError("web.braveApiKeyEnv must be an environment variable name");
  }
  return {
    searxngUrl: searxng === undefined ? undefined : normalizeUrl(searxng, "searxngUrl"),
    braveBaseUrl: normalizeUrl(
      str(pick(env, s, "braveBaseUrl"), "braveBaseUrl", DEFAULTS.braveBaseUrl),
      "braveBaseUrl",
    ),
    braveApiKeyEnv,
    braveApiKeyFile: optStr(pick(env, s, "braveApiKeyFile"), "braveApiKeyFile"),
    backends: backends(pick(env, s, "backends")),
    fallbackOnEmpty: bool(pick(env, s, "fallbackOnEmpty"), "fallbackOnEmpty", DEFAULTS.fallbackOnEmpty),
    maxResults: int(pick(env, s, "maxResults"), "maxResults", DEFAULTS.maxResults),
    searchTimeoutMs: int(pick(env, s, "searchTimeoutMs"), "searchTimeoutMs", DEFAULTS.searchTimeoutMs),
    search: bool(pick(env, s, "search"), "search", DEFAULTS.search),
    fetch: bool(pick(env, s, "fetch"), "fetch", DEFAULTS.fetch),
    fetchTimeoutMs: int(pick(env, s, "fetchTimeoutMs"), "fetchTimeoutMs", DEFAULTS.fetchTimeoutMs),
    fetchMaxBytes: int(pick(env, s, "fetchMaxBytes"), "fetchMaxBytes", DEFAULTS.fetchMaxBytes),
    fetchMaxChars: int(pick(env, s, "fetchMaxChars"), "fetchMaxChars", DEFAULTS.fetchMaxChars),
    fetchCacheTtlMs: int(pick(env, s, "fetchCacheTtlMs"), "fetchCacheTtlMs", DEFAULTS.fetchCacheTtlMs, 0),
    fetchMaxRedirects: int(pick(env, s, "fetchMaxRedirects"), "fetchMaxRedirects", DEFAULTS.fetchMaxRedirects, 0),
    fetchAllowPrivate: bool(pick(env, s, "fetchAllowPrivate"), "fetchAllowPrivate", DEFAULTS.fetchAllowPrivate),
    fetchUserAgent: str(pick(env, s, "fetchUserAgent"), "fetchUserAgent", DEFAULTS.fetchUserAgent),
    fetchAllowedDomains: domains(pick(env, s, "fetchAllowedDomains"), "fetchAllowedDomains"),
    fetchBlockedDomains: domains(pick(env, s, "fetchBlockedDomains"), "fetchBlockedDomains"),
  };
}

/** True when `host` is `domain` or one of its subdomains. */
export function matchesDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith(`.${domain}`);
}
