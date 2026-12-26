/**
 * Pi provider for a LiteLLM proxy.
 *
 * pi-ai's createProvider supplies auth and streaming. The model list is kept here, because
 * createProvider can only merge a refreshed list over its static `models`, never drop one of
 * them, and a model removed from the key has to go. Pi's contract for a complete Provider covers
 * this: state changes go through ctx.publish({ update }) and getModels() returns the result.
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
  /** Models fetched at startup by fetchSeed; used instead of the saved list in this process. */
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

  /** What Pi sees. Starts as the seed, so it is listed as soon as Pi registers the provider. */
  let models: readonly LiteLLMModel[] = deps.seed ?? [];
  const replaceWith = (next: readonly LiteLLMModel[]) => () => {
    models = next;
  };
  /** Saving the seed to models-store.json is best effort, so it is retried until one is accepted. */
  let unsavedSeed = deps.seed;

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
  });

  /**
   * Cache-only phase: the only one `pi -p` and `--list-models` run. pi-ai's Models.refresh also runs
   * it before every network phase, so a failed first fetch still leaves the saved list.
   *
   * Without a seed, restore the saved list. With one, the list in memory is newer than the saved
   * one, so leave it alone, and save the seed for a later run that can't reach LiteLLM.
   */
  async function restore(ctx: RefreshModelsContext): Promise<void> {
    if (!deps.seed) {
      if (!ctx.stored) return;
      const saved = ctx.stored.models.filter((m) => m.provider === cfg.providerId) as LiteLLMModel[];
      await ctx.publish({ update: replaceWith(saved) });
    } else if (unsavedSeed && (await ctx.publish({ persist: { models: unsavedSeed, checkedAt: Date.now() } }))) {
      unsavedSeed = undefined;
    }
  }

  /** Network phase: the fetched list replaces the current one. A failed fetch throws before that. */
  async function fetchList(ctx: RefreshModelsContext): Promise<void> {
    const key = resolveKey(ctx.credential, cfg, env);
    if (!key) throw new Error(`${cfg.name}: no API key (run /login or set ${cfg.apiKeyEnv})`);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(cfg.fetchTimeoutMs)]);
    const fetched = await discover(cfg, key, signal, fetchImpl);
    // Pi drops this publication if the refresh was aborted or superseded meanwhile.
    const accepted = await ctx.publish({
      persist: { models: fetched, checkedAt: Date.now() },
      update: replaceWith(fetched),
    });
    if (accepted) unsavedSeed = undefined;
  }

  return {
    ...base,
    getModels: () => models,
    getAllModels: () => models,
    refreshModels: (ctx) => (ctx.allowNetwork ? fetchList(ctx) : restore(ctx)),
  };
}
