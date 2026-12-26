/**
 * The `/model` walkthrough in docs/TESTING.md, driven through tmux: start Pi's interactive UI
 * (run.ts), change what the mock serves, reopen /model, pick a new model, confirm the next request
 * uses it, then drop a model and confirm /model no longer lists it. Prints the screen at each step.
 * Not part of CI.
 *
 * Needs tmux. It runs on a private tmux socket and touches no other tmux session.
 *
 * Run: npm run tui:check
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecordedRequest } from "../mock-litellm.ts";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "run.ts");
const SOCKET = `pi-tui-check-${process.pid}`;
const STEP_TIMEOUT_MS = 30_000;

function tmux(...args: string[]): string {
  return execFileSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...args], { encoding: "utf8" });
}

const screen = () => tmux("capture-pane", "-p").replace(/\n\s*\n+/g, "\n");
const type = (text: string) => tmux("send-keys", "-l", text);
const press = (key: string) => tmux("send-keys", key);

/** Poll until `done` returns a value; on timeout, fail with the screen as it was. */
async function until<T>(what: string, done: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. Screen:\n${screen()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Wait for every pattern to be on screen together, then print that screen. */
async function see(what: string, ...patterns: RegExp[]): Promise<string> {
  const text = await until(what, () => {
    const now = screen();
    return patterns.every((p) => p.test(now)) ? now : undefined;
  });
  console.log(`\n=== ${what}\n${text}`);
  return text;
}

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address() as AddressInfo;
probe.close();
await once(probe, "close");
const control = `http://127.0.0.1:${port}/mock`;

/** Send a prompt and return the model id of the chat request it caused. */
async function chat(prompt: string): Promise<unknown> {
  type(prompt);
  press("Enter");
  const request = await until(`a chat request for "${prompt}"`, async () => {
    const all = (await (await fetch(`${control}/requests`)).json()) as RecordedRequest[];
    return all.find((r) => r.path === "/v1/chat/completions" && JSON.stringify(r.body).includes(prompt));
  });
  return (request.body as { model?: unknown }).model;
}

/** Change the models the mock serves. */
async function serve(...ids: string[]): Promise<void> {
  const res = await fetch(`${control}/models`, { method: "PUT", body: JSON.stringify(ids) });
  assert.equal(res.status, 200);
}

async function closeModelSelector(): Promise<void> {
  press("Escape");
  await until("/model to close", () => !/Enter to select/.test(screen()));
}

async function openModelSelector(what: string, ...patterns: RegExp[]): Promise<string> {
  type("/model");
  await until("/model in the editor", () => /^\/model/m.test(screen()));
  press("Enter");
  return see(what, /Model catalogs refreshed\./, ...patterns);
}

try {
  const command = `'${process.execPath}' '${RUN}' --port ${port}`;
  // remain-on-exit keeps an early failure's output on screen for the timeout message.
  tmux(
    ...["start-server", ";", "set-option", "-g", "remain-on-exit", "on", ";"],
    ...["new-session", "-d", "-x", "110", "-y", "40", command],
  );

  await see("Pi started on alpha", /\(auto\) +alpha\s*$/);
  assert.equal(await chat("first prompt"), "alpha");
  await see("first reply", /mock reply/);

  const before = await openModelSelector(
    "/model lists what the mock serves",
    /✓ alpha \[litellm\]/,
    / beta \[litellm\]/,
  );
  assert.doesNotMatch(before, /gamma/);
  await closeModelSelector();

  await serve("alpha", "beta", "gamma");
  await openModelSelector("/model lists the new model", / gamma \[litellm\]/);
  type("gamma");
  await see("the filter highlights it", /→ +gamma \[litellm\]/);
  press("Enter");
  await see("Pi switched to it", /Model: gamma/, /\(auto\) +gamma\s*$/);
  assert.equal(await chat("second prompt"), "gamma");

  await serve("alpha", "gamma");
  const after = await openModelSelector(
    "/model without the dropped model",
    /✓ gamma \[litellm\]/,
    / alpha \[litellm\]/,
  );
  assert.doesNotMatch(after, /beta/, "beta was dropped from the mock but /model still lists it");
  await closeModelSelector();
  console.log("\nOK: /model followed the mock's list, and the request after the switch used gamma");

  press("C-d");
  await until("Pi to exit", () => tmux("display-message", "-p", "#{pane_dead}").trim() === "1");
} finally {
  try {
    tmux("kill-server");
  } catch {
    // tmux is missing or never started; the original error says so.
  }
}
