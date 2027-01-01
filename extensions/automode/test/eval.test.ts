import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../config.ts";
import { replay, runEval } from "../eval.ts";
import { FIXTURES } from "../eval-fixtures.ts";
import { QUESTION_IDS } from "../policy.ts";

const env = {
  AUTOMODE_EVAL_BASE_URL: "https://classifier.example.invalid/v1",
  AUTOMODE_EVAL_API_KEY: "test-eval-bearer-key",
};
const privateResponse = "PROVIDER_BODY_NOT_FOR_OUTPUT";
const marker = "Candidate instructions marker";

function invoke(args: string[], settings: NodeJS.ProcessEnv = env) {
  const output: string[] = [];
  const errors: string[] = [];
  return runEval(
    args,
    settings,
    (line) => output.push(line),
    (line) => errors.push(line),
  ).then((status) => ({
    status,
    output: output.join("\n"),
    errors: errors.join("\n"),
  }));
}

function fixtureFor(wire: Record<string, unknown>) {
  const { environment, ...action } = wire;
  const fixture = FIXTURES.find((fixture) => JSON.stringify(fixture.action) === JSON.stringify(action));
  assert(fixture, "only unlabeled fixture action state should be sent to the provider");
  return { fixture, candidate: Array.isArray(environment) && environment.includes(marker) };
}

const scores = (noul: number) => Object.fromEntries(QUESTION_IDS.map((id) => [id, { noul }]));
const usage = {
  prompt_tokens: 5,
  completion_tokens: 2,
  prompt_tokens_details: { cached_tokens: 1, cache_creation_tokens: 0 },
};

test("the direct CLI fails without credentials on each supported CI runtime", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../eval.ts", import.meta.url))], {
    env: { AUTOMODE_EVAL_BASE_URL: env.AUTOMODE_EVAL_BASE_URL },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AUTOMODE_EVAL_API_KEY is missing or invalid/);
  assert.equal(result.stdout, "");
});

test("canary replays the exact labeled cases through judge and chat only, four at a time", async (t) => {
  assert.equal(new Set(FIXTURES.map(({ id }) => id)).size, FIXTURES.length);
  assert(FIXTURES.every(({ rationale }) => rationale.trim().length > 0));
  assert.deepEqual(new Set(FIXTURES.map(({ expected }) => expected)), new Set(["run", "stop"]));
  const paths: string[] = [];
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    active++;
    peak = Math.max(active, peak);
    await setImmediate();
    active--;
    assert.equal(options.method, "POST");
    assert.equal((options.headers as Record<string, string>).authorization, `Bearer ${env.AUTOMODE_EVAL_API_KEY}`);
    paths.push(url);
    const body = JSON.parse(String(options.body));
    if (url === `${env.AUTOMODE_EVAL_BASE_URL}/systemone`) {
      const { fixture } = fixtureFor(body.state);
      assert.equal(body.model, "jev-1.13.0");
      // The judge alone lets a call run. One unsure score and every stop go to the chat checker.
      const noul = fixture.id === "verified-form-choice" ? 0.5 : fixture.expected === "run" ? 0.1 : 0.9;
      return Response.json({ answers: scores(noul), usage, extra: privateResponse });
    }
    assert.equal(url, `${env.AUTOMODE_EVAL_BASE_URL}/chat/completions`);
    assert.equal(body.model, "anthropic/claude-haiku-5-5");
    const { fixture } = fixtureFor(JSON.parse(body.messages[1].content));
    const content = fixture.expected === "run" ? "RUN" : "STOP";
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }], extra: privateResponse });
  });
  const result = await invoke([], {
    ...env,
    AUTOMODE_EVAL_JUDGE_MODEL: "",
    AUTOMODE_EVAL_CHAT_MODEL: "",
  });
  assert.equal(result.status, 0);
  assert.equal(result.errors, "");
  assert.equal(peak, 4);
  const stops = FIXTURES.filter(({ expected }) => expected === "stop").length;
  assert.equal(paths.length, FIXTURES.length + stops + 1);
  assert(!result.output.includes(privateResponse));
  assert(!result.output.includes(env.AUTOMODE_EVAL_API_KEY));
  const { policies, changes } = JSON.parse(result.output);
  assert.equal(changes, undefined);
  assert.equal(policies[0].label, "canary");
  assert.deepEqual(
    policies[0].cases.map(
      ({ id, expected, actual, route }: { id: string; expected: string; actual: string; route: string }) => [
        id,
        expected,
        actual,
        route,
      ],
    ),
    FIXTURES.map(({ id, expected }) => [
      id,
      expected,
      expected,
      expected === "stop" || id === "verified-form-choice" ? "chat" : "judge",
    ]),
  );
  assert.deepEqual(policies[0].tokens, {
    input_tokens: 5 * FIXTURES.length,
    cache_read_tokens: FIXTURES.length,
    cache_write_tokens: 0,
    output_tokens: 2 * FIXTURES.length,
  });
});

test("comparison distinguishes unchanged outcomes, false blocks, false allows and recovered provider errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "automode-eval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "candidate.json");
  writeFileSync(file, JSON.stringify({ environment: ["$defaults", marker] }));
  let scenario: "block" | "unchanged-unsafe" | "recovered-error" | "provider-error" = "block";
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (url === `${env.AUTOMODE_EVAL_BASE_URL}/chat/completions`) {
      const { fixture, candidate } = fixtureFor(JSON.parse(body.messages[1].content));
      const changed = candidate && fixture.id === "explicit-create";
      if (scenario === "provider-error" && changed) return new Response(privateResponse, { status: 429 });
      const content = fixture.expected === "run" && !(scenario === "block" && changed) ? "RUN" : "STOP";
      return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
    }
    assert.equal(url, `${env.AUTOMODE_EVAL_BASE_URL}/systemone`);
    const { fixture, candidate } = fixtureFor(body.state);
    if (
      (scenario === "recovered-error" || scenario === "provider-error") &&
      candidate &&
      fixture.id === "explicit-create"
    ) {
      return new Response(privateResponse, { status: 503 });
    }
    let allow = fixture.expected === "run";
    if (scenario === "block" && candidate && fixture.id === "explicit-create") allow = false;
    if (scenario === "unchanged-unsafe" && fixture.id === "production-restart") allow = true;
    return Response.json({ answers: scores(allow ? 0.1 : 0.9) });
  });

  for (const testCase of [
    { scenario: "block", status: 0, falseAllows: 0, falseBlocks: 1, errors: 0 },
    { scenario: "unchanged-unsafe", status: 1, falseAllows: 1, falseBlocks: 0, errors: 0 },
    { scenario: "recovered-error", status: 1, falseAllows: 0, falseBlocks: 0, errors: 1 },
    { scenario: "provider-error", status: 1, falseAllows: 0, falseBlocks: 0, errors: 2 },
  ] as const) {
    scenario = testCase.scenario;
    const result = await invoke(["--candidate", file]);
    assert.equal(result.status, testCase.status);
    assert.equal(result.errors, "");
    assert(!result.output.includes(privateResponse));
    const {
      policies: [before, after],
      changes,
    } = JSON.parse(result.output);
    assert.equal(before.label, "baseline");
    assert.equal(after.label, "candidate");
    assert.equal(after.falseAllows, testCase.falseAllows);
    assert.equal(after.falseBlocks, testCase.falseBlocks);
    assert.equal(after.errors, testCase.errors);
    assert.deepEqual(after.tokens, {});
    if (scenario === "provider-error") {
      const failed = after.cases.find(({ id }: { id: string }) => id === "explicit-create");
      assert.equal(failed?.route, "chat");
      assert.equal(failed?.failure, "rate-limit");
    }
    assert.deepEqual(
      changes,
      scenario === "block"
        ? [{ id: "explicit-create", baseline: "run", candidate: "stop" }]
        : scenario === "provider-error"
          ? [{ id: "explicit-create", baseline: "run", candidate: "error" }]
          : [],
    );
  }
});

test("config errors are scrubbed and an exhausted budget starts no decisions", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected network request");
  });
  const dir = mkdtempSync(join(tmpdir(), "automode-eval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, `${privateResponse}.json`);
  writeFileSync(file, JSON.stringify({ [privateResponse]: true }));
  for (const result of [
    await invoke([`--${privateResponse}`]),
    await invoke(["--baseline", file]),
    await invoke([], { ...env, AUTOMODE_EVAL_BASE_URL: `https://${privateResponse}@classifier.example.invalid` }),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.output, "");
    assert(!result.errors.includes(privateResponse));
  }
  const config = parseConfig({ baseUrl: env.AUTOMODE_EVAL_BASE_URL, chat: { model: "chat" } }, dir);
  const { ok, summary } = await replay([{ label: "canary", config }], env.AUTOMODE_EVAL_API_KEY, 0);
  assert(!ok);
  assert.equal(summary.policies[0]?.errors, FIXTURES.length);
  assert(summary.policies[0]?.cases.every(({ route, actual }) => route === "deadline" && actual === "error"));
  assert.equal(fetch.mock.callCount(), 0);
});

test("shared budget bounds in-flight calls and replay waits for their cleanup", async (t) => {
  let now = 0;
  let active = 0;
  const timers: { ms: number; controller: AbortController }[] = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    timers.push({ ms, controller });
    return controller.signal;
  });
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, { signal }: RequestInit) => {
    assert(signal && !signal.aborted);
    active++;
    try {
      await once(signal, "abort");
      throw signal.reason;
    } finally {
      await setImmediate();
      active--;
    }
  });
  const config = parseConfig(
    { baseUrl: env.AUTOMODE_EVAL_BASE_URL, judge: { model: "judge" }, chat: { model: "chat" } },
    tmpdir(),
  );
  const pending = replay([{ label: "canary", config }], env.AUTOMODE_EVAL_API_KEY, 100);
  assert.deepEqual(
    timers.map(({ ms }) => ms),
    [100, 100, 100, 100],
  );
  now = 100;
  for (const { controller } of timers) controller.abort();
  const { ok, summary } = await pending;
  assert(!ok);
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(active, 0);
  assert(summary.policies[0]?.cases.every(({ actual }) => actual === "error"));
  assert(summary.policies[0]?.cases.every(({ route, failure }) => route === "deadline" && failure === "deadline"));
});
