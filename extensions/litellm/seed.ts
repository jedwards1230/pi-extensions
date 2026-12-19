/**
 * The startup seed: one bounded model-list fetch while Pi loads the extension.
 *
 * Pi awaits an async extension factory before it continues startup, so a fetch here is
 * guaranteed to finish (or time out) before Pi resolves `--model` or lists models. Doing it
 * inside `refreshModels` instead races Pi's own superseding startup refreshes.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiteLLMConfig } from "./config.ts";
import { discover, type LiteLLMModel } from "./discover.ts";

type Env = Record<string, string | undefined>;

export function isOffline(env: Env): boolean {
  const v = env.PI_OFFLINE;
  return v !== undefined && !["", "0", "false", "no"].includes(v.toLowerCase());
}

/**
 * A plain API key saved with /login (auth.json, entry `<providerId>`), read-only.
 * Keys Pi would have to resolve (`!command`, `$VAR` templates) are skipped: running commands
 * is not this extension's job, and Pi resolves them itself for chat requests.
 */
export function readStoredKey(agentDir: string, providerId: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
  } catch {
    return undefined;
  }
  const entry = (parsed as Record<string, unknown> | null)?.[providerId] as
    | { type?: unknown; key?: unknown }
    | undefined;
  if (entry?.type !== "api_key" || typeof entry.key !== "string" || entry.key === "") return undefined;
  if (entry.key.startsWith("!") || entry.key.includes("$")) return undefined;
  return entry.key;
}

/** The seeded model list, or undefined when the seed is off, offline, keyless, or failed. */
export async function fetchSeed(
  cfg: LiteLLMConfig,
  env: Env,
  agentDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LiteLLMModel[] | undefined> {
  if (!cfg.seed || isOffline(env)) return undefined;
  const key = readStoredKey(agentDir, cfg.providerId) ?? (env[cfg.apiKeyEnv] || undefined);
  if (!key) return undefined;
  try {
    return await discover(cfg, key, AbortSignal.timeout(cfg.seedTimeoutMs), fetchImpl);
  } catch {
    return undefined;
  }
}
