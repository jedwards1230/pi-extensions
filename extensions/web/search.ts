/**
 * web_search backends. Each talks only to the endpoint the user configured, refuses redirects,
 * caps the response size, and never puts a key or response body in an error.
 */

import { readFileSync } from "node:fs";
import { type Backend, matchesDomain, type WebConfig } from "./config.ts";
import { decodeEntities } from "./html.ts";

export type Recency = "day" | "week" | "month" | "year";

export interface SearchRequest {
  query: string;
  count: number;
  allowedDomains: string[];
  blockedDomains: string[];
  recency?: Recency;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  published?: string;
}

export interface SearchOutcome {
  backend: Backend;
  results: SearchResult[];
  /** Backends that were tried first and failed or came back empty, with why. */
  failures: string[];
  /** Usable results the domain filters removed from the answering backend's list. */
  filteredOut: number;
}

export class SearchError extends Error {
  override name = "SearchError";
}

type Env = Record<string, string | undefined>;
type FetchFn = typeof fetch;

const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The Brave key from its env var, else from the key file; undefined when neither is set. */
export function braveKey(cfg: WebConfig, env: Env): string | undefined {
  const fromEnv = env[cfg.braveApiKeyEnv]?.trim();
  if (fromEnv) return fromEnv;
  if (!cfg.braveApiKeyFile) return undefined;
  try {
    return readFileSync(cfg.braveApiKeyFile, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Configured backends, in the configured order. */
export function availableBackends(cfg: WebConfig, env: Env): Backend[] {
  return cfg.backends.filter((b) =>
    b === "searxng" ? cfg.searxngUrl !== undefined : braveKey(cfg, env) !== undefined,
  );
}

async function getJson(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
  fetchFn: FetchFn,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (error) {
    if (signal.aborted) throw new SearchError("cancelled");
    if ((error as Error).name === "TimeoutError") throw new SearchError(`timed out after ${timeoutMs}ms`);
    throw new SearchError("request failed (unreachable, or it redirected)");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new SearchError(`HTTP ${res.status}`);
  }
  const text = await readCapped(res);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SearchError("the response was not JSON");
  }
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new SearchError(`the response exceeded ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Query text for the backend. A single allowed domain becomes a `site:` operator, which narrows
 * the search where engines support it. Blocked domains are filtered locally only: many SearXNG
 * engines return nothing for `-site:`, which turned blocklists into empty results.
 */
export function withSiteOperators(req: SearchRequest): string {
  let q = req.query.trim();
  if (req.allowedDomains.length === 1) q += ` site:${req.allowedDomains[0]}`;
  return q;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const plain = (html: string): string =>
  decodeEntities(html.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();

function searxngParams(req: SearchRequest): URLSearchParams {
  const params = new URLSearchParams({ q: withSiteOperators(req), format: "json", pageno: "1", safesearch: "0" });
  if (req.recency) params.set("time_range", req.recency);
  return params;
}

async function searchSearxng(
  cfg: WebConfig,
  req: SearchRequest,
  signal: AbortSignal,
  fetchFn: FetchFn,
): Promise<SearchResult[]> {
  const url = `${cfg.searxngUrl}/search?${searxngParams(req)}`;
  let data: unknown;
  try {
    data = await getJson(url, {}, signal, cfg.searchTimeoutMs, fetchFn);
  } catch (error) {
    if (error instanceof SearchError && error.message === "HTTP 403") {
      throw new SearchError("HTTP 403 (is `json` listed in the instance's search.formats?)");
    }
    throw error;
  }
  const results = (data as { results?: unknown })?.results;
  if (!Array.isArray(results)) throw new SearchError("unexpected response shape (no results array)");
  return results.map((r: Record<string, unknown>) => ({
    title: plain(str(r.title)),
    url: str(r.url),
    snippet: plain(str(r.content)),
    published: str(r.publishedDate) || undefined,
  }));
}

const BRAVE_FRESHNESS: Record<Recency, string> = { day: "pd", week: "pw", month: "pm", year: "py" };

async function searchBrave(
  cfg: WebConfig,
  req: SearchRequest,
  key: string,
  signal: AbortSignal,
  fetchFn: FetchFn,
): Promise<SearchResult[]> {
  // Brave's maximum, so local domain filtering and deduplication have room.
  const params = new URLSearchParams({ q: withSiteOperators(req), count: "20" });
  if (req.recency) params.set("freshness", BRAVE_FRESHNESS[req.recency]);
  const data = await getJson(
    `${cfg.braveBaseUrl}/web/search?${params}`,
    { "x-subscription-token": key },
    signal,
    cfg.searchTimeoutMs,
    fetchFn,
  );
  const web = (data as { web?: { results?: unknown } })?.web;
  if (web === undefined) return []; // Brave omits `web` when nothing matched
  if (!Array.isArray(web.results)) throw new SearchError("unexpected response shape (no web.results array)");
  return web.results.map((r: Record<string, unknown>) => ({
    title: plain(str(r.title)),
    url: str(r.url),
    snippet: plain(str(r.description)),
    published: str(r.page_age) || str(r.age) || undefined,
  }));
}

/** Query parameters that only track the click, ignored when comparing result URLs. */
const TRACKING_PARAM =
  /^(utm_[a-z_]+|gclid|gclsrc|dclid|fbclid|msclkid|yclid|twclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|ref_src|srsltid)$/i;

/** The URL with its fragment, tracking parameters and trailing slash removed, for deduplication. */
export function dedupeKey(url: URL): string {
  const u = new URL(url.toString());
  u.hash = "";
  for (const name of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(name)) u.searchParams.delete(name);
  u.searchParams.sort();
  return `${u.protocol}//${u.host.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

export interface Filtered {
  results: SearchResult[];
  /** Usable results removed by allowedDomains / blockedDomains. */
  filteredOut: number;
}

/** Drop unusable, duplicate and filtered results; keep at most `count`. */
export function filterResults(results: SearchResult[], req: SearchRequest): Filtered {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  let filteredOut = 0;
  for (const r of results) {
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const key = dedupeKey(u);
    if (seen.has(key)) continue;
    seen.add(key);
    const host = u.hostname;
    const allowed = req.allowedDomains.length === 0 || req.allowedDomains.some((d) => matchesDomain(host, d));
    if (!allowed || req.blockedDomains.some((d) => matchesDomain(host, d))) {
      filteredOut++;
      continue;
    }
    if (out.length < req.count) out.push({ ...r, title: r.title || r.url });
  }
  return { results: out, filteredOut };
}

/** Try each configured backend in order until one answers. */
export async function search(
  cfg: WebConfig,
  req: SearchRequest,
  signal: AbortSignal,
  env: Env = process.env,
  fetchFn: FetchFn = fetch,
): Promise<SearchOutcome> {
  const failures: string[] = [];
  const backends = availableBackends(cfg, env);
  let empty: { outcome: SearchOutcome; note: string } | undefined;
  for (const [i, backend] of backends.entries()) {
    if (signal.aborted) throw new SearchError("cancelled");
    let raw: SearchResult[];
    try {
      if (backend === "searxng") raw = await searchSearxng(cfg, req, signal, fetchFn);
      else raw = await searchBrave(cfg, req, braveKey(cfg, env) as string, signal, fetchFn);
    } catch (error) {
      if (signal.aborted) throw new SearchError("cancelled");
      failures.push(`${backend}: ${(error as Error).message}`);
      continue;
    }
    const { results, filteredOut } = filterResults(raw, req);
    const outcome: SearchOutcome = { backend, results, failures: [...failures], filteredOut };
    // An empty answer is weak evidence (an engine may not support a filter or the recency), so
    // the next backend gets a turn unless fallbackOnEmpty is off.
    if (results.length > 0 || !cfg.fallbackOnEmpty || i === backends.length - 1) return outcome;
    const note = `${backend}: no results${filteredOut > 0 ? ` (${filteredOut} removed by domain filters)` : ""}`;
    empty ??= { outcome, note };
    failures.push(note);
  }
  // Every later backend failed: answer with the first empty result, reporting the others' errors.
  if (empty) return { ...empty.outcome, failures: failures.filter((f) => f !== empty?.note) };
  if (failures.length === 0) throw new SearchError("no search backend is configured");
  throw new SearchError(`every search backend failed (${failures.join("; ")})`);
}

/** The text the model sees. */
export function formatResults(req: SearchRequest, outcome: SearchOutcome): string {
  const lines = [`Search results for "${req.query}" (via ${outcome.backend}):`];
  if (outcome.failures.length > 0) lines.push(`(fell back after: ${outcome.failures.join("; ")})`);
  if (outcome.filteredOut > 0) {
    lines.push(
      `(${outcome.filteredOut} other result${outcome.filteredOut === 1 ? " was" : "s were"} removed by the domain filters)`,
    );
  }
  if (outcome.results.length === 0) {
    lines.push("", "No results.");
    return lines.join("\n");
  }
  outcome.results.forEach((r, i) => {
    lines.push("", `${i + 1}. ${r.title}`, `   ${r.url}`);
    if (r.published) lines.push(`   Published: ${r.published}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
  });
  return lines.join("\n");
}
