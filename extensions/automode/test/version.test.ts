import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { releaseCommit } from "../audit.ts";
import { parseConfig } from "../config.ts";
import { decide, PROMPTS } from "../decision.ts";
import { LOOKUP_TOOLS } from "../policy.ts";

const source = fileURLToPath(new URL("..", import.meta.url));
const modules = fileURLToPath(new URL("../../../node_modules", import.meta.url));
const first = "1".repeat(40);
const second = "2".repeat(40);

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omp-automode-version-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("traces name the release a session loaded and the wording it checks with", async (t) => {
  const dir = scratch(t);
  symlinkSync(modules, join(dir, "node_modules"));
  const oldConfig = process.env.PI_AUTOMODE_CONFIG;
  process.env.PI_AUTOMODE_CONFIG = join(dir, "config.json");
  t.after(() => {
    if (oldConfig === undefined) delete process.env.PI_AUTOMODE_CONFIG;
    else process.env.PI_AUTOMODE_CONFIG = oldConfig;
  });
  const logs = join(dir, "logs");
  const settings = { baseUrl: "http://127.0.0.1/v1", chat: { model: "chat" }, log: { dir: logs } };
  const configure = (extra: object = {}) =>
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...settings, ...extra }));
  configure();

  const install = (name: string, edit = (code: string) => code) => {
    const target = join(dir, name, "extensions", "automode");
    mkdirSync(target, { recursive: true });
    for (const file of readdirSync(source).filter((file) => file.endsWith(".ts"))) {
      cpSync(join(source, file), join(target, file));
    }
    const prompts = join(target, "decision.ts");
    writeFileSync(prompts, edit(readFileSync(prompts, "utf8")));
    return join(target, "omp.ts");
  };
  let links = 0;
  const start = async (target: string) => {
    // Node caches a module by the path it was asked for, so each start needs its own link.
    const link = join(dir, `automode-${links++}.ts`);
    symlinkSync(target, link);
    const { default: automode } = await import(pathToFileURL(link).href);
    unlinkSync(link);
    const handlers = new Map<string, (event: object, ctx: object) => Promise<unknown>>();
    automode({ on: (event: string, handler: never) => void handlers.set(event, handler) });
    return async () => {
      const ctx = { cwd: dir, agent: { kind: "main" }, sessionManager: { getSessionId: () => "scratch" } };
      rmSync(logs, { recursive: true, force: true });
      assert.equal(await handlers.get("tool_call")?.({ toolName: "read", toolCallId: "1", input: {} }, ctx), undefined);
      return JSON.parse(readFileSync(join(logs, readdirSync(logs)[0] ?? ""), "utf8")).row;
    };
  };

  const older = await start(install(first));
  const reworded = await start(
    install(second, (code) => {
      const edited = code.replace("the scope is unclear, stop.", "the scope is unclear, run.");
      assert.notEqual(edited, code);
      return edited;
    }),
  );
  const unnamed = await start(install("checkout"));

  const before = await older();
  assert.equal(before.extension, first);
  assert.equal((await reworded()).extension, second);
  assert.equal(Object.hasOwn(await unnamed(), "extension"), false);

  assert.match(before.policy, /^[0-9a-f]{64}$/);
  assert.equal((await unnamed()).policy, before.policy);
  assert.notEqual((await reworded()).policy, before.policy);
  configure({ rules: { environment: ["A synthetic environment."] } });
  assert.notEqual((await older()).policy, before.policy);
});

test("takes the commit only from a directory named after a full hash", (t) => {
  const dir = scratch(t);
  const commitOf = (...path: string[]) => {
    mkdirSync(join(dir, ...path.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...path), "");
    return releaseCommit(pathToFileURL(join(dir, ...path)).href);
  };
  assert.equal(commitOf(first, "omp.ts"), first);
  assert.equal(commitOf(first, second, "omp.ts"), second);
  assert.equal(commitOf("abcdef0", "omp.ts"), undefined);
  assert.equal(commitOf("A".repeat(40), "omp.ts"), undefined);
  assert.equal(commitOf(`${first}0`, "omp.ts"), undefined);
  assert.equal(commitOf("plain", first), undefined);
  assert.equal(releaseCommit(pathToFileURL(join(dir, first, "missing.ts")).href), undefined);
  assert.equal(releaseCommit("data:text/javascript,"), undefined);
});

test("the hashed prompts and rules hold all fixed text sent to the checkers", async (t) => {
  const config = parseConfig({ baseUrl: "http://127.0.0.1/v1", judge: { model: "jev" }, chat: { model: "chat" } }, "/");
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (body.questions) {
      sent.push(
        ...Object.values(body.questions as Record<string, { instructions: string }>).map((q) => q.instructions),
      );
    } else {
      sent.push(body.messages[0].content.split("\n")[0]);
    }
    return Response.json({});
  });
  const action = { working_directory: "/", user_messages_oldest_first: [], earlier_tool_calls: [] };
  const lookupTool = [...LOOKUP_TOOLS][0] ?? "";
  for (const [tool, extra] of [
    [
      "write",
      {
        assistant_proposal_for_latest_user_reply: { text: "x", truncated: false },
        user_form_selection: { context: "x", question: "x", answer: "x" },
        delegated_task: "x",
        automatic_notice: "x",
        ordinary_worktree_edit: true,
      },
    ],
    [lookupTool, {}],
    ["delete_heartbeat", { same_session_heartbeat_cleanup: true }],
  ] as const) {
    await decide(config, "synthetic-check-key", { ...action, ...extra, proposed_action: { tool, input: {} } }, []);
  }
  assert.equal(sent.length, 12);

  const { questions, ...guidance } = PROMPTS;
  const known = [...Object.values(questions), ...Object.values(guidance)];
  for (const text of known)
    assert(
      sent.some((message) => message.includes(text)),
      text,
    );
  for (const message of sent) assert.equal(known.reduce((rest, text) => rest.replace(text, ""), message).trim(), "");
});
