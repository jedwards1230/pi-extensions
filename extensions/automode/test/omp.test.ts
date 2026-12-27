import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import automode from "../omp.ts";

test("blocks unchecked changes and offers one-time review only to the interactive main session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omp-automode-hook-"));
  const configPath = join(dir, "config.json");
  const oldConfig = process.env.PI_AUTOMODE_CONFIG;
  const oldKey = process.env.PI_AUTOMODE_TEST_KEY;
  process.env.PI_AUTOMODE_CONFIG = configPath;
  delete process.env.PI_AUTOMODE_TEST_KEY;
  t.after(() => {
    if (oldConfig === undefined) delete process.env.PI_AUTOMODE_CONFIG;
    else process.env.PI_AUTOMODE_CONFIG = oldConfig;
    if (oldKey === undefined) delete process.env.PI_AUTOMODE_TEST_KEY;
    else process.env.PI_AUTOMODE_TEST_KEY = oldKey;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    configPath,
    JSON.stringify({
      baseUrl: "http://127.0.0.1/v1",
      apiKeyEnv: "PI_AUTOMODE_TEST_KEY",
      chat: { model: "chat" },
      context: { maxActionChars: 100 },
      onStop: "ask",
      log: { level: "off" },
    }),
  );
  const handlers: Map<string, unknown> = new Map();
  automode({ on: (event, handler) => void handlers.set(event, handler) });
  const evaluate = handlers.get("tool_call");
  assert(typeof evaluate === "function");
  let confirmations = 0;
  const ctx = {
    cwd: dir,
    hasUI: false,
    agent: { kind: "main" },
    sessionManager: { getSessionId: () => "scratch" },
    ui: {
      confirm: async () => {
        confirmations++;
        return true;
      },
    },
  };
  let result = "STOP";
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content: result } }] }),
  );
  const change = { toolName: "write", toolCallId: "write", input: { path: "note.txt", content: "hi" } };
  assert.equal(await evaluate({ ...change, toolName: "read" }, ctx), undefined);
  assert.match((await evaluate(change, ctx)).reason, /missing-credential/);
  process.env.PI_AUTOMODE_TEST_KEY = "synthetic-check-key";
  assert.match((await evaluate({ ...change, input: "x".repeat(101) }, ctx)).reason, /action-too-large/);
  assert.equal(request.mock.callCount(), 0);
  assert.equal((await evaluate(change, ctx)).block, true);
  assert.equal((await evaluate(change, { ...ctx, hasUI: true, agent: { kind: "sub" } })).block, true);
  assert.equal(confirmations, 0);
  assert.equal(await evaluate(change, { ...ctx, hasUI: true }), undefined);
  assert.equal(confirmations, 1);
  result = "malformed";
  assert.equal((await evaluate(change, { ...ctx, hasUI: true })).block, true);
  assert.equal(confirmations, 1);
  assert.equal((await evaluate({ ...change, input: 1n }, ctx)).block, true);
});
