/**
 * Pi's interactive UI against a mock LiteLLM, for checking `/model` by hand (docs/TESTING.md).
 *
 * Installs this repo as a Pi package into a throwaway HOME and agent dir, starts the mock on
 * 127.0.0.1, and hands the terminal to the pinned `pi` CLI. Everything is removed when Pi exits.
 *
 * Run: npm run tui [-- --port <port>]
 */

import { type SpawnOptions, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startMock } from "../mock-litellm.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PI = join(REPO, "node_modules/.bin/pi");
const KEY = "sk-tui-key";
/**
 * All Pi inherits. An allowlist, because any provider credential in the environment would add that
 * provider's models to /model and make Pi fetch their catalogs from the internet.
 */
const INHERITED = ["PATH", "TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "TMUX"];

const { values } = parseArgs({ options: { port: { type: "string", default: "4010" } } });

// First, so a port in use fails before there is anything to clean up.
const mock = await startMock({
  key: KEY,
  models: [{ id: "alpha" }, { id: "beta" }],
  port: Number(values.port),
});

const root = mkdtempSync(join(tmpdir(), "pi-tui-"));
const home = join(root, "home");
const pkg = join(root, "pkg");
const env: Record<string, string> = {};
for (const name of INHERITED) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}

function pi(args: string[], stdio: SpawnOptions["stdio"]): Promise<number | null> {
  return new Promise((done, reject) => {
    const child = spawn(PI, args, { cwd: home, env, stdio });
    child.once("error", reject);
    child.once("close", done);
  });
}

// Pi shares this terminal, so it gets these too. Outlive it, to clean up once it has exited.
for (const signal of ["SIGINT", "SIGHUP"] as const) process.on(signal, () => {});

try {
  mkdirSync(join(home, "agent"), { recursive: true });
  mkdirSync(join(root, "tmp"));
  // What consumers get: package.json and extensions/, no node_modules (see the smoke test).
  cpSync(join(REPO, "package.json"), join(pkg, "package.json"));
  cpSync(join(REPO, "extensions"), join(pkg, "extensions"), { recursive: true });
  Object.assign(env, {
    HOME: home,
    TMPDIR: join(root, "tmp"),
    PI_CODING_AGENT_DIR: join(home, "agent"),
    PI_SKIP_VERSION_CHECK: "1",
    PI_LITELLM_BASE_URL: mock.baseUrl,
    PI_LITELLM_API_KEY: KEY,
  });
  if ((await pi(["install", pkg], ["ignore", "ignore", "inherit"])) !== 0) throw new Error("pi install failed");
  console.log(`Mock LiteLLM: ${mock.url}  HOME: ${home}`);
  process.exitCode = (await pi(["--model", "litellm/alpha"], "inherit")) ?? 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
