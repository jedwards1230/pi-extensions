/**
 * Pi provider for a LiteLLM proxy.
 *
 * Built on pi-ai's createProvider, which restores the saved list from models-store.json,
 * skips the network when Pi says so, and persists each successful fetch. One addition:
 * the startup seed (see refreshModels below).
 */

import type { Credential, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  anthropicMessagesApi,
  createProvider,
  envApiKeyAuth,
  openAICompletionsApi,
} from "@earendil-works/pi-ai/compat";
import type { LiteLLMConfig } from "./config.ts";
import { discover, type LiteLLMModel } from "./discover.ts";

export interface ProviderDeps {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

/**
 * Stored /login key first, then the configured env var: the same order as envApiKeyAuth.
 * A stored `!command` key reaches extensions unresolved, and resolving it would mean
 * running a shell command, so discovery skips it and uses the env var instead.
 */
export function resolveKey(
  credential: Credential | undefined,
  cfg: LiteLLMConfig,
  env: Record<string, string | undefined>,
): string | undefined {
  if (credential?.type === "api_key" && credential.key && !credential.key.startsWith("!")) return credential.key;
  const fromEnv = env[cfg.apiKeyEnv];
  return fromEnv ? fromEnv : undefined;
}

function isOffline(env: Record<string, string | undefined>): boolean {
  const v = env.PI_OFFLINE;
  return v !== undefined && !["", "0", "false", "no"].includes(v.toLowerCase());
}

/** Marks the refresh context that carries the seeded list into fetchModels. */
const SEEDED = Symbol("litellm.seeded");
type SeedContext = RefreshModelsContext & { [SEEDED]?: LiteLLMModel[] };

/** Resolve with the promise's value, or undefined as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      },
    );
  });
}

export function createLiteLLMProvider(cfg: LiteLLMConfig, deps: ProviderDeps = {}): Provider {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;

  /** True once the seed has been published, has failed, or does not apply. */
  let seedDone = !cfg.seed;
  /**
   * One seed fetch per process, shared across refreshes. Pi starts several cache-only
   * refreshes at startup and each supersedes (aborts) the previous one, so the seed must
   * not be tied to any single refresh's signal; it has its own deadline instead.
   */
  let seedFetch: Promise<LiteLLMModel[] | undefined> | undefined;

  const base = createProvider({
    id: cfg.providerId,
    name: cfg.name,
    baseUrl: cfg.baseUrl,
    auth: { apiKey: envApiKeyAuth(`${cfg.name} virtual key`, [cfg.apiKeyEnv]) },
    models: [],
    api: {
      "openai-completions": openAICompletionsApi(),
      "anthropic-messages": anthropicMessagesApi(),
    },
    fetchModels: async (ctx) => {
      const seeded = (ctx as SeedContext)[SEEDED];
      if (seeded) return seeded;
      const key = resolveKey(ctx.credential, cfg, env);
      if (!key) throw new Error(`${cfg.name}: no API key (run /login or set ${cfg.apiKeyEnv})`);
      return discover(cfg, key, AbortSignal.any([ctx.signal, AbortSignal.timeout(cfg.fetchTimeoutMs)]), fetchImpl);
    },
  });

  return {
    ...base,
    /**
     * Pi's first refresh after loading extensions is cache-only (allowNetwork: false), and
     * `pi -p` / `--list-models` never run a network refresh. So on that first call, fetch
     * once with a short deadline. On success the result replaces the saved list and is
     * persisted (authoritative: models removed from the key disappear). On any failure,
     * fall back to the normal cache-only restore.
     */
    refreshModels: async (ctx: RefreshModelsContext) => {
      if (!base.refreshModels) return;
      if (!seedDone && !ctx.allowNetwork) {
        const key = resolveKey(ctx.credential, cfg, env);
        if (!key || isOffline(env)) {
          seedDone = true;
        } else {
          seedFetch ??= discover(cfg, key, AbortSignal.timeout(cfg.seedTimeoutMs), fetchImpl).catch(() => undefined);
          const models = await untilAborted(seedFetch, ctx.signal);
          if (ctx.signal.aborted) return; // superseded; the newer refresh picks the seed up
          if (models) {
            // stored: undefined skips restoring the old list; allowNetwork: true makes
            // createProvider call fetchModels, which returns the seeded list and persists it.
            const seedCtx: SeedContext = { ...ctx, stored: undefined, allowNetwork: true, [SEEDED]: models };
            await base.refreshModels(seedCtx);
            if (!ctx.signal.aborted) seedDone = true;
            return;
          }
          seedDone = true;
        }
      }
      return base.refreshModels(ctx);
    },
  };
}
