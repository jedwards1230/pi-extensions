/**
 * Web search and fetch tools for Pi.
 * Spec and configuration: ./README.md
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ConfigError, resolveConfig, type WebConfig } from "./config.ts";
import { fetchPage, formatPage, PageCache } from "./fetch.ts";
import { availableBackends, formatResults, type Recency, type SearchRequest, search } from "./search.ts";

type Env = Record<string, string | undefined>;

/** The `web` entry of the global settings file, or undefined if absent/unreadable. */
export function readSettingsEntry(agentDir: string): unknown {
  let text: string;
  try {
    text = readFileSync(join(agentDir, "settings.json"), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).web : undefined;
  } catch {
    return undefined; // Pi reports an invalid settings file itself.
  }
}

export function isOffline(env: Env): boolean {
  const v = env.PI_OFFLINE;
  return v !== undefined && !["", "0", "false", "no"].includes(v.toLowerCase());
}

/** Accept "example.com", "*.example.com" or a URL; return a bare lowercase host, or undefined. */
export function normalizeDomain(value: string): string | undefined {
  let v = value.trim().toLowerCase();
  if (v.includes("://")) {
    try {
      v = new URL(v).hostname;
    } catch {
      return undefined;
    }
  }
  v = v.replace(/^\*?\./, "").replace(/[/:].*$/, "");
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(v) ? v : undefined;
}

const text = (t: string) => [{ type: "text" as const, text: t }];

export function registerWebTools(pi: ExtensionAPI, cfg: WebConfig, env: Env = process.env): void {
  if (cfg.search && availableBackends(cfg, env).length > 0) {
    pi.registerTool({
      name: "web_search",
      label: "Web Search",
      description:
        "Search the web. Returns titles, URLs and snippets. Use web_fetch to read a result in full. " +
        "Optional filters: allowedDomains / blockedDomains (domain names, subdomains included) and recency.",
      promptSnippet: "Search the web for current information, documentation and sources",
      promptGuidelines: [
        "Use web_search for information that may be newer than your training data or that you are unsure of, then web_fetch the most relevant results before relying on them.",
        "Cite the URLs of web_search and web_fetch results you rely on.",
      ],
      parameters: Type.Object({
        query: Type.String({ minLength: 1, description: "The search query" }),
        count: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: cfg.maxResults,
            description: `Results to return (default ${cfg.maxResults})`,
          }),
        ),
        allowedDomains: Type.Optional(
          Type.Array(Type.String(), { description: "Only return results from these domains" }),
        ),
        blockedDomains: Type.Optional(
          Type.Array(Type.String(), { description: "Never return results from these domains" }),
        ),
        recency: Type.Optional(
          StringEnum(["day", "week", "month", "year"] as const, {
            description: "Only results from the last day/week/month/year",
          }),
        ),
      }),
      async execute(_id, params, signal) {
        if (isOffline(env))
          return {
            content: text("web_search is unavailable: Pi is offline (PI_OFFLINE)."),
            details: undefined,
            isError: true,
          };
        const req: SearchRequest = {
          query: params.query,
          count: Math.min(params.count ?? cfg.maxResults, cfg.maxResults),
          allowedDomains: (params.allowedDomains ?? [])
            .map(normalizeDomain)
            .filter((d): d is string => d !== undefined),
          blockedDomains: (params.blockedDomains ?? [])
            .map(normalizeDomain)
            .filter((d): d is string => d !== undefined),
          recency: params.recency as Recency | undefined,
        };
        try {
          const outcome = await search(cfg, req, signal ?? new AbortController().signal, env);
          return { content: text(formatResults(req, outcome)), details: undefined };
        } catch (error) {
          return { content: text(`web_search failed: ${(error as Error).message}`), details: undefined, isError: true };
        }
      },
    });
  }

  if (cfg.fetch) {
    const cache = new PageCache(cfg.fetchCacheTtlMs);
    pi.registerTool({
      name: "web_fetch",
      label: "Web Fetch",
      description:
        "Fetch a URL and return its readable text (HTML is converted to Markdown). Long pages come back in windows: " +
        "pass the offset the result names to read on. A redirect to another host is reported, not followed; fetch the new URL to continue. " +
        "Only text and HTML are read.",
      promptSnippet: "Read a web page or text URL as Markdown",
      promptGuidelines: [
        "Use web_fetch to read a specific URL, such as a web_search result or a link the user gave; do not guess URLs.",
      ],
      parameters: Type.Object({
        url: Type.String({ minLength: 1, description: "Absolute http(s) URL" }),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset to start from (default 0)" })),
        maxChars: Type.Optional(
          Type.Integer({
            minimum: Math.min(100, cfg.fetchMaxChars),
            maximum: cfg.fetchMaxChars,
            description: `Characters to return in this window (default and maximum ${cfg.fetchMaxChars})`,
          }),
        ),
      }),
      async execute(_id, params, signal) {
        if (isOffline(env))
          return {
            content: text("web_fetch is unavailable: Pi is offline (PI_OFFLINE)."),
            details: undefined,
            isError: true,
          };
        try {
          const outcome = await fetchPage(cfg, params.url, signal ?? new AbortController().signal, cache);
          if (outcome.kind === "redirect") {
            return {
              content: text(
                `${outcome.from} redirected (HTTP ${outcome.status}) to a different host: ${outcome.to}\n` +
                  "It was not followed. Call web_fetch with that URL to read it.",
              ),
              details: undefined,
            };
          }
          return {
            content: text(
              formatPage(
                outcome.page,
                params.offset ?? 0,
                Math.min(params.maxChars ?? cfg.fetchMaxChars, cfg.fetchMaxChars),
              ),
            ),
            details: undefined,
          };
        } catch (error) {
          return {
            content: text(`web_fetch failed for ${params.url}: ${(error as Error).message}`),
            details: undefined,
            isError: true,
          };
        }
      },
    });
  }
}

export default function web(pi: ExtensionAPI): void {
  let cfg: WebConfig;
  try {
    cfg = resolveConfig(process.env, readSettingsEntry(getAgentDir()));
  } catch (error) {
    if (error instanceof ConfigError) throw new Error(`web: ${error.message}`);
    throw error;
  }
  registerWebTools(pi, cfg);
}
