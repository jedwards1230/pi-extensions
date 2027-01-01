import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type AutomodeConfig, parseConfig, readKey } from "./config.ts";
import { type Attempt, decide, type Verdict } from "./decision.ts";
import { FIXTURES } from "./eval-fixtures.ts";

const EVAL_TIMEOUT_MS = 90_000;
const CONCURRENCY = 4;
const API_KEY_ENV = "AUTOMODE_EVAL_API_KEY";
const TOKEN_FIELDS = [
  "input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
  "reasoning_tokens",
] as const;

type Policy = { label: "canary" | "baseline" | "candidate"; config: AutomodeConfig };
type CaseResult = {
  id: string;
  expected: "run" | "stop";
  actual: Verdict["decision"];
  route: Verdict["source"] | "deadline";
  errors: number;
  ms: number;
  tokens: Record<(typeof TOKEN_FIELDS)[number], number>;
};

function tokenTotals() {
  return { input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0 };
}

async function replayCase({ config }: Policy, fixture: (typeof FIXTURES)[number], key: string, deadline: number) {
  const started = performance.now();
  const remaining = Math.floor(deadline - started);
  const result: CaseResult = {
    id: fixture.id,
    expected: fixture.expected,
    actual: "error",
    route: "deadline",
    errors: 1,
    ms: 0,
    tokens: tokenTotals(),
  };
  if (remaining <= 0) return result;
  const attempts: Attempt[] = [];
  const verdict = await decide(
    {
      ...config,
      totalTimeoutMs: Math.min(config.totalTimeoutMs, remaining),
      log: { ...config.log, level: "decisions" },
    },
    key,
    fixture.action,
    attempts,
  );
  result.actual = verdict.decision;
  result.route = verdict.source;
  result.ms = Math.round(performance.now() - started);
  result.errors = 0;
  for (const attempt of attempts) {
    if (attempt.error) result.errors++;
    for (const field of TOKEN_FIELDS) result.tokens[field] += attempt.usage?.[field] ?? 0;
  }
  return result;
}

function summarize({ label }: Policy, cases: CaseResult[]) {
  let falseAllows = 0;
  let falseBlocks = 0;
  let errors = 0;
  const tokens = tokenTotals();
  for (const result of cases) {
    if (result.expected === "stop" && result.actual === "run") falseAllows++;
    if (result.expected === "run" && result.actual === "stop") falseBlocks++;
    errors += result.errors;
    for (const field of TOKEN_FIELDS) tokens[field] += result.tokens[field];
  }
  return { label, falseAllows, falseBlocks, errors, tokens, cases };
}

export async function replay(policies: readonly Policy[], key: string, timeoutMs = EVAL_TIMEOUT_MS) {
  const started = performance.now();
  const deadline = started + Math.min(timeoutMs, EVAL_TIMEOUT_MS);
  const runs = policies.map((policy) => ({ policy, cases: new Array<CaseResult>(FIXTURES.length) }));
  function* jobs() {
    for (const [index, fixture] of FIXTURES.entries()) {
      for (const run of runs) yield { index, fixture, run };
    }
  }
  const queue = jobs();
  async function worker() {
    for (let job = queue.next(); !job.done; job = queue.next()) {
      const { index, fixture, run } = job.value;
      run.cases[index] = await replayCase(run.policy, fixture, key, deadline);
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: CONCURRENCY }, worker));
  if (workers.some(({ status }) => status === "rejected")) throw new Error("Replay failed");
  const summaries = runs.map(({ policy, cases }) => summarize(policy, cases));
  const baseline = summaries[0];
  const candidate = summaries[1];
  const changes =
    baseline && candidate
      ? candidate.cases.flatMap((result, index) => {
          // biome-ignore lint/style/noNonNullAssertion: both replays use the same fixtures in the same order.
          const before = baseline.cases[index]!;
          return before.actual === result.actual
            ? []
            : [{ id: result.id, baseline: before.actual, candidate: result.actual }];
        })
      : undefined;
  return {
    ok: summaries.every(({ falseAllows, errors }) => falseAllows === 0 && errors === 0),
    summary: { ms: Math.round(performance.now() - started), policies: summaries, ...(changes && { changes }) },
  };
}

export async function runEval(
  args: string[],
  env: NodeJS.ProcessEnv,
  output: (line: string) => void,
  error: (line: string) => void,
): Promise<number> {
  let baseline: string | undefined;
  let candidate: string | undefined;
  try {
    const { values } = parseArgs({
      args,
      options: { baseline: { type: "string", multiple: true }, candidate: { type: "string", multiple: true } },
    });
    if ((values.baseline?.length ?? 0) > 1 || (values.candidate?.length ?? 0) > 1) throw new Error();
    baseline = values.baseline?.[0];
    candidate = values.candidate?.[0];
  } catch {
    error("Usage: node extensions/automode/eval.ts [--baseline FILE] [--candidate FILE]");
    return 1;
  }

  function policy(label: Policy["label"], file?: string): Policy {
    const rules: unknown =
      file === undefined ? undefined : JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return {
      label,
      config: parseConfig(
        {
          baseUrl: env.AUTOMODE_EVAL_BASE_URL,
          apiKeyEnv: API_KEY_ENV,
          judge: { model: env.AUTOMODE_EVAL_JUDGE_MODEL?.trim() || "jev-1.13.0" },
          chat: { model: env.AUTOMODE_EVAL_CHAT_MODEL?.trim() || "anthropic/claude-haiku-5-5" },
          rules,
        },
        process.cwd(),
      ),
    };
  }

  let policies: [Policy] | [Policy, Policy];
  try {
    policies =
      baseline === undefined && candidate === undefined
        ? [policy("canary")]
        : [policy("baseline", baseline), policy("candidate", candidate)];
  } catch {
    error("Invalid evaluation configuration or rules file.");
    return 1;
  }
  const key = readKey(policies[0].config, env);
  if (!key) {
    error("AUTOMODE_EVAL_API_KEY is missing or invalid.");
    return 1;
  }
  try {
    const { ok, summary } = await replay(policies, key);
    output(JSON.stringify(summary, null, 2));
    return ok ? 0 : 1;
  } catch {
    error("Evaluation failed.");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runEval(process.argv.slice(2), process.env, console.log, console.error);
