/**
 * web_fetch: download one URL and return readable text, a page of it at a time.
 */

import { matchesDomain, type WebConfig } from "./config.ts";
import { htmlToMarkdown } from "./html.ts";
import { FetchError, getOnce, type RawResponse, type RequestOptions } from "./net.ts";

export interface Page {
  /** URL after same-host redirects. */
  url: string;
  title?: string;
  contentType: string;
  text: string;
  /** True when the body was cut at fetchMaxBytes. */
  truncated: boolean;
}

export type FetchOutcome =
  { kind: "page"; page: Page; cached: boolean } | { kind: "redirect"; from: string; to: string; status: number };

type GetFn = (url: URL, opts: RequestOptions) => Promise<RawResponse>;

const ACCEPT =
  "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, text/plain;q=0.8, application/json;q=0.7, */*;q=0.1";
const CACHE_LIMIT = 50;

export class PageCache {
  private readonly entries = new Map<string, { page: Page; expires: number }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }
  get(url: string): Page | undefined {
    const hit = this.entries.get(url);
    if (!hit) return undefined;
    if (hit.expires <= this.now()) {
      this.entries.delete(url);
      return undefined;
    }
    return hit.page;
  }
  set(url: string, page: Page): void {
    if (this.ttlMs <= 0) return;
    this.entries.delete(url);
    this.entries.set(url, { page, expires: this.now() + this.ttlMs });
    while (this.entries.size > CACHE_LIMIT) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }
}

/** Parse and vet a URL the model asked for. Throws FetchError. */
export function checkUrl(cfg: WebConfig, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new FetchError("not a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchError(`only http and https URLs can be fetched (got ${url.protocol})`);
  }
  if (url.username || url.password) throw new FetchError("URLs with embedded credentials are not fetched");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (cfg.fetchBlockedDomains.some((d) => matchesDomain(host, d))) {
    throw new FetchError(`${host} is blocked by web.fetchBlockedDomains`);
  }
  if (cfg.fetchAllowedDomains.length > 0 && !cfg.fetchAllowedDomains.some((d) => matchesDomain(host, d))) {
    throw new FetchError(`${host} is not in web.fetchAllowedDomains`);
  }
  url.hash = "";
  return url;
}

/** Same site for redirect purposes: identical host, or only a leading "www." differs. */
export function sameHost(a: URL, b: URL): boolean {
  const strip = (h: string) => h.toLowerCase().replace(/^www\./, "");
  return strip(a.hostname) === strip(b.hostname);
}

function charsetOf(contentType: string): string {
  const m = contentType.match(/charset\s*=\s*"?([\w.:-]+)/i);
  return m?.[1] ?? "utf-8";
}

function decode(body: Buffer, contentType: string): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charsetOf(contentType));
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(body);
}

type Kind = "html" | "text";

function classify(contentType: string, body: Buffer): Kind | undefined {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type.startsWith("text/")) return "text";
  if (/^application\/(json|xml|javascript|ecmascript|x-yaml|yaml|toml|x-sh|sql|graphql)$/.test(type)) return "text";
  if (/\+(json|xml)$/.test(type)) return "text";
  if (type === "" || type === "application/octet-stream") {
    const head = body.subarray(0, 1024);
    if (head.includes(0)) return undefined;
    return /^\s*</.test(head.toString("utf8")) ? "html" : "text";
  }
  return undefined;
}

/** Fetch a URL, following same-host redirects. Throws FetchError. */
export async function fetchPage(
  cfg: WebConfig,
  rawUrl: string,
  signal: AbortSignal,
  cache: PageCache,
  get: GetFn = getOnce,
): Promise<FetchOutcome> {
  let url = checkUrl(cfg, rawUrl);
  const requested = url.toString();
  const hit = cache.get(requested);
  if (hit) return { kind: "page", page: hit, cached: true };

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(cfg.fetchTimeoutMs)]);
  for (let hop = 0; ; hop++) {
    const res = await get(url, {
      headers: { "user-agent": cfg.fetchUserAgent, accept: ACCEPT },
      maxBytes: cfg.fetchMaxBytes,
      allowPrivate: cfg.fetchAllowPrivate,
      signal: deadline,
      discardBody: (status) => status >= 300 && status < 400,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location;
      if (!location) throw new FetchError(`HTTP ${res.status} without a Location header`);
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new FetchError(`HTTP ${res.status} to an invalid Location`);
      }
      if (!sameHost(url, next))
        return { kind: "redirect", from: url.toString(), to: next.toString(), status: res.status };
      if (hop >= cfg.fetchMaxRedirects) throw new FetchError(`stopped after ${cfg.fetchMaxRedirects} redirects`);
      url = checkUrl(cfg, next.toString());
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new FetchError(`HTTP ${res.status}`);

    const contentType = String(res.headers["content-type"] ?? "");
    const kind = classify(contentType, res.body);
    if (!kind) {
      throw new FetchError(
        `unsupported content type ${contentType.split(";")[0] || "(binary)"}; only text and HTML are read`,
      );
    }
    const decoded = decode(res.body, contentType);
    const page: Page =
      kind === "html"
        ? { url: url.toString(), contentType, truncated: res.truncated, ...convert(decoded, url.toString()) }
        : { url: url.toString(), contentType, truncated: res.truncated, text: decoded.trim() };
    cache.set(requested, page);
    return { kind: "page", page, cached: false };
  }
}

function convert(html: string, url: string): { title?: string; text: string } {
  const { title, markdown } = htmlToMarkdown(html, url);
  return { title, text: markdown };
}

/** The text the model sees for one window of the page. */
export function formatPage(page: Page, offset: number, maxChars: number): string {
  const total = page.text.length;
  const start = Math.min(Math.max(0, offset), total);
  let end = Math.min(total, start + maxChars);
  // Don't split a surrogate pair.
  if (end < total && /[\uD800-\uDBFF]/.test(page.text[end - 1] ?? "")) end--;
  const lines = [`URL: ${page.url}`];
  if (page.title) lines.push(`Title: ${page.title}`);
  lines.push(`Content-Type: ${page.contentType.split(";")[0] || "unknown"}`);
  if (total === 0) lines.push("", "(the page has no readable text)");
  else if (start === 0 && end === total) lines.push(`Length: ${total} characters`);
  else {
    lines.push(`Showing characters ${start}-${end} of ${total}.`);
    if (end < total) lines.push(`More: call web_fetch again with the same url and offset=${end}.`);
  }
  if (page.truncated)
    lines.push("Note: the response was larger than the size limit, so the end of the page is missing.");
  if (total > 0) lines.push("", "---", "", page.text.slice(start, end));
  return lines.join("\n");
}
