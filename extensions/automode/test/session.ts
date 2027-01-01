import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import automode from "../omp.ts";

export const asked = { ran: true, checked: true, prompted: true };

/** One extension instance with a fake checker and user. */
export function start(t: TestContext, settings: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-session-"));
  const saved = { config: process.env.PI_AUTOMODE_CONFIG, key: process.env.PI_AUTOMODE_TEST_KEY };
  const restore = (name: string, value?: string) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => {
    restore("PI_AUTOMODE_CONFIG", saved.config);
    restore("PI_AUTOMODE_TEST_KEY", saved.key);
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PI_AUTOMODE_CONFIG = join(dir, "config.json");
  process.env.PI_AUTOMODE_TEST_KEY = "synthetic-check-key";
  const config = {
    baseUrl: "http://127.0.0.1/v1",
    apiKeyEnv: "PI_AUTOMODE_TEST_KEY",
    chat: { model: "chat" },
    onStop: "ask",
    log: { level: "decisions", dir: join(dir, "traces") },
    ...settings,
  };
  writeFileSync(process.env.PI_AUTOMODE_CONFIG, JSON.stringify(config));

  const state = {
    verdict: "STOP CONSENT",
    approves: true,
    prompts: 0,
    checks: 0,
    title: "",
    /** Replaces the plain yes or no. */
    answer: undefined as undefined | (() => Promise<string | undefined>),
  };
  let body = "";
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    state.checks++;
    body = init.body;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: state.verdict } }] });
  });
  // biome-ignore lint/suspicious/noExplicitAny: each handler takes its own event type.
  const handlers = new Map<string, any>();
  automode({ on: (event, handler) => void handlers.set(event, handler), appendEntry: () => {} });
  const select = async (title: string) => {
    state.prompts++;
    state.title = title;
    return state.answer ? state.answer() : state.approves ? "Approve" : "Deny";
  };
  const context = (session = "one", agent: object = { kind: "main", id: "main" }) => ({
    cwd: dir,
    hasUI: true,
    agent,
    isIdle: () => false,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafEntry: () => undefined, getBranch: () => [] },
    ui: { notify: () => {}, select },
  });
  return {
    state,
    context,
    emit: (event: string, payload: object, ctx = context()) => handlers.get(event)(payload, ctx),
    /** Whether the user or the checker saw the call, and whether it ran. */
    call: async (payload: object, ctx = context()) => {
      const before = { ...state };
      const blocked = await handlers.get("tool_call")(payload, ctx);
      return {
        ran: blocked === undefined,
        checked: state.checks > before.checks,
        prompted: state.prompts > before.prompts,
      };
    },
    /** What the checker was last sent about the call. */
    sent: () => JSON.parse(JSON.parse(body).messages[1].content),
    rows: () =>
      readFileSync(join(dir, "traces", readdirSync(join(dir, "traces"))[0] ?? ""), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).row),
  };
}
