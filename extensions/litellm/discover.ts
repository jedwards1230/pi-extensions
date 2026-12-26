/**
 * Model discovery against a LiteLLM proxy.
 *
 * GET {baseUrl}/models      — the ids this key may use (wildcards already expanded by LiteLLM).
 * GET {baseUrl}/model/info  — optional metadata; only explicitly configured models have it.
 *
 * Only the configured base URL is contacted. Redirects are refused, response bodies and
 * keys never appear in errors.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ApiFlavor, LiteLLMConfig } from "./config.ts";

export type LiteLLMModel = Model<ApiFlavor>;

/** Subset of LiteLLM's model_info we read. All fields optional. */
interface ModelInfo {
  max_input_tokens?: unknown;
  max_tokens?: unknown;
  max_output_tokens?: unknown;
  supports_reasoning?: unknown;
  supports_vision?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  cache_creation_input_token_cost?: unknown;
}

export class DiscoveryError extends Error {
  override name = "DiscoveryError";
}

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Read the body, stopping as soon as it passes MAX_BODY_BYTES (Content-Length may be absent). */
async function readCapped(res: Response, path: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new DiscoveryError(`LiteLLM ${path}: response too large`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function getJson(url: string, key: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<unknown> {
  const path = new URL(url).pathname;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    // Network/redirect failures: report the path only.
    throw new DiscoveryError(`LiteLLM ${path}: request failed (${(error as Error).name})`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new DiscoveryError(`LiteLLM ${path}: HTTP ${res.status}`);
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new DiscoveryError(`LiteLLM ${path}: response too large`);
  }
  const text = await readCapped(res, path);
  try {
    return JSON.parse(text);
  } catch {
    throw new DiscoveryError(`LiteLLM ${path}: response is not JSON`);
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const posInt = (v: unknown): number | undefined => {
  const n = num(v);
  return n !== undefined ? Math.floor(n) : undefined;
};
/** LiteLLM costs are USD per token; Pi wants USD per million tokens. */
const perMillion = (v: unknown): number => {
  const n = typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
  return Math.round(n * 1e6 * 1e6) / 1e6;
};

function hasDataArray(payload: unknown): payload is { data: unknown[] } {
  return typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data);
}

const dataArray = (payload: unknown): unknown[] => (hasDataArray(payload) ? payload.data : []);

/** model_name → model_info. First entry wins (LiteLLM lists one row per deployment). */
export function indexModelInfo(payload: unknown): Map<string, ModelInfo> {
  const meta = new Map<string, ModelInfo>();
  for (const entry of dataArray(payload)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { model_name, model_info } = entry as { model_name?: unknown; model_info?: unknown };
    if (typeof model_name !== "string" || meta.has(model_name)) continue;
    meta.set(model_name, typeof model_info === "object" && model_info !== null ? (model_info as ModelInfo) : {});
  }
  return meta;
}

export function listModelIds(payload: unknown): string[] {
  const ids = new Set<string>();
  for (const entry of dataArray(payload)) {
    const id = typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined;
    if (typeof id === "string" && id !== "" && !id.includes("*")) ids.add(id);
  }
  return [...ids];
}

/** Anthropic's SDK appends /v1/messages itself, so it needs the root URL. */
export function anthropicBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/v1$/, "");
}

export function toModel(id: string, info: ModelInfo | undefined, cfg: LiteLLMConfig): LiteLLMModel {
  const o = cfg.models[id] ?? {};
  const api: ApiFlavor = o.api ?? (cfg.anthropicModels?.test(id) ? "anthropic-messages" : cfg.api);
  const i = info ?? {};
  const model: LiteLLMModel = {
    id,
    name: o.name ?? id,
    api,
    provider: cfg.providerId,
    baseUrl: api === "anthropic-messages" ? anthropicBaseUrl(cfg.baseUrl) : cfg.baseUrl,
    reasoning: o.reasoning ?? i.supports_reasoning === true,
    input: o.input ?? (i.supports_vision === true ? ["text", "image"] : ["text"]),
    contextWindow: o.contextWindow ?? posInt(i.max_input_tokens) ?? cfg.defaultContextWindow,
    maxTokens: o.maxTokens ?? posInt(i.max_output_tokens) ?? posInt(i.max_tokens) ?? cfg.defaultMaxTokens,
    cost: {
      input: perMillion(i.input_cost_per_token),
      output: perMillion(i.output_cost_per_token),
      cacheRead: perMillion(i.cache_read_input_token_cost),
      cacheWrite: perMillion(i.cache_creation_input_token_cost),
    },
  };
  if (api === "openai-completions") {
    (model as Model<"openai-completions">).compat = { ...cfg.compat, ...(o.compat ?? {}) };
  }
  return model;
}

export function selectIds(ids: string[], cfg: LiteLLMConfig): string[] {
  return ids
    .filter((id) => (!cfg.include || cfg.include.test(id)) && !cfg.exclude?.test(id))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Fetch and map the key's models. `/models` failing is fatal, and so is an answer that isn't a
 * list: callers replace what they have with the result, so only a real empty list may return [].
 * `/model/info` failing (older proxies, keys without access) only drops metadata.
 */
export async function discover(
  cfg: LiteLLMConfig,
  key: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<LiteLLMModel[]> {
  const [list, info] = await Promise.all([
    getJson(`${cfg.baseUrl}/models`, key, signal, fetchImpl),
    getJson(`${cfg.baseUrl}/model/info`, key, signal, fetchImpl).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return undefined;
    }),
  ]);
  if (!hasDataArray(list)) {
    throw new DiscoveryError(`LiteLLM ${new URL(`${cfg.baseUrl}/models`).pathname}: not a model list`);
  }
  const meta = indexModelInfo(info);
  return selectIds(listModelIds(list), cfg).map((id) => toModel(id, meta.get(id), cfg));
}
