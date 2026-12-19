/**
 * LiteLLM provider for Pi with dynamic model discovery.
 * Spec and configuration: ./README.md
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ConfigError, resolveConfig } from "./config.ts";
import { createLiteLLMProvider } from "./provider.ts";
import { fetchSeed } from "./seed.ts";

/** The `litellm` entry of the global settings file, or undefined if absent/unreadable. */
export function readSettingsEntry(agentDir: string): unknown {
  let text: string;
  try {
    text = readFileSync(join(agentDir, "settings.json"), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).litellm : undefined;
  } catch {
    // Pi reports an invalid settings file itself.
    return undefined;
  }
}

/**
 * Async on purpose: Pi awaits the factory before it resolves models, so the bounded startup
 * seed (seed.ts) lands before `pi -p` or `--list-models` look for them.
 */
export default async function litellm(pi: ExtensionAPI): Promise<void> {
  const agentDir = getAgentDir();
  let cfg: ReturnType<typeof resolveConfig>;
  try {
    cfg = resolveConfig(process.env, readSettingsEntry(agentDir));
  } catch (error) {
    if (error instanceof ConfigError) {
      // Surface as an extension load error, without registering a half-configured provider.
      throw new Error(`litellm: ${error.message}`);
    }
    throw error;
  }
  const seed = await fetchSeed(cfg, process.env, agentDir);
  pi.registerProvider(createLiteLLMProvider(cfg, { seed }));
}
