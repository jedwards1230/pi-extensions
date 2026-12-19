/**
 * Pi provider for a LiteLLM proxy.
 *
 * Built on pi-ai's createProvider, which restores the saved list from models-store.json,
 * skips the network when Pi says so, and persists each successful fetch. One addition: the
 * startup seed (seed.ts) becomes the baseline list in place of the saved one (see refreshModels).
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
  /** Models fetched at startup by fetchSeed; they replace the saved list for this process. */
  seed?: LiteLLMModel[];
}

/**
 * Stored /login key first, then the configured env var: the same order as envApiKeyAuth.
 * A stored `!command` key reaches extensions unresolved, and resolving it would mean
 * running a shell command, so discovery skips it and uses the env var instead.
 * Only `!` is checked: Pi's AuthStorage.read() has already resolved `$VAR` templates in
 * every other key (unlike seed.ts, which reads the raw file), so a `$` here is literal.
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

export function createLiteLLMProvider(cfg: LiteLLMConfig, deps: ProviderDeps = {}): Provider {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;

  const seed = deps.seed;
  /** The seed is saved to models-store.json best-effort, until one write is accepted. */
  let persistSeed = seed !== undefined;

  const base = createProvider({
    id: cfg.providerId,
    name: cfg.name,
    baseUrl: cfg.baseUrl,
    auth: { apiKey: envApiKeyAuth(`${cfg.name} virtual key`, [cfg.apiKeyEnv]) },
    // The seed is the static baseline: listed from the moment Pi registers the provider,
    // with no publication to race Pi's startup refreshes or process exit.
    models: seed ?? [],
    api: {
      "openai-completions": openAICompletionsApi(),
      "anthropic-messages": anthropicMessagesApi(),
    },
    fetchModels: async (ctx) => {
      const key = resolveKey(ctx.credential, cfg, env);
      if (!key) throw new Error(`${cfg.name}: no API key (run /login or set ${cfg.apiKeyEnv})`);
      return discover(cfg, key, AbortSignal.any([ctx.signal, AbortSignal.timeout(cfg.fetchTimeoutMs)]), fetchImpl);
    },
  });

  return {
    ...base,
    /**
     * Cache-only refreshes (allowNetwork: false; the only kind `pi -p` and `--list-models`
     * run) restore the saved list over the baseline. With a seed, skip that restore so models
     * removed from the key don't linger (the seed is authoritative), and save the seed so a
     * later run that can't reach LiteLLM starts from it. Pi supersedes (aborts) startup
     * refreshes freely, so the save is retried until one is accepted.
     */
    refreshModels: async (ctx: RefreshModelsContext) => {
      if (!base.refreshModels) return;
      if (seed && !ctx.allowNetwork) {
        if (persistSeed && (await ctx.publish({ persist: { models: seed, checkedAt: Date.now() } }))) {
          persistSeed = false;
        }
        return;
      }
      return base.refreshModels(ctx);
    },
  };
}
