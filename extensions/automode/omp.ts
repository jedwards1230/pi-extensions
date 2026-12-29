import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendTrace } from "./audit.ts";
import { type AutomodeConfig, loadConfig, readKey } from "./config.ts";
import { type ActionState, type Attempt, decide, type Verdict } from "./decision.ts";
import { hashOf } from "./policy.ts";

// The small omp-specific surface differs from upstream Pi's ExtensionAPI.
interface Context {
  cwd: string;
  agent: { kind: "main" | "sub"; id?: string; parentId?: string };
  sessionManager: { getSessionId(): string };
  hasUI: boolean;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}

interface Call {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: unknown;
}

interface Events {
  input: { text: string; source: "interactive" | "rpc" | "extension" };
  before_agent_start: { reason: "prompt" | "revive"; prompt: string };
  tool_call: Call;
  tool_result: Call & { isError: boolean; content?: unknown };
  session_shutdown: unknown;
}

interface SessionState {
  submitted?: string;
  messages: string[];
  /** What the parent agent asked a subagent to do. */
  task?: string;
  previous: ActionState["earlier_tool_calls"];
}

/**
 * Running agents by registry id, which omp keeps unique in a process. omp calls the factory once per
 * session, so this has to live outside it for a subagent to find the session the user is typing in.
 */
const agents = new Map<string, { agent: Context["agent"]; state: SessionState }>();
const MAX_DEPTH = 16;

/** The direct user messages of the main session above this agent; none if the chain can't be followed. */
function userMessages(agent: Context["agent"], own: SessionState): string[] {
  if (agent.kind === "main") return [...own.messages];
  let parentId = agent.parentId;
  for (let depth = 0; parentId !== undefined && depth < MAX_DEPTH; depth++) {
    const parent = agents.get(parentId);
    if (!parent) return [];
    if (parent.agent.kind === "main") return [...parent.state.messages];
    parentId = parent.agent.parentId;
  }
  return [];
}

interface OmpExtension {
  on<K extends keyof Events>(
    event: K,
    handler: (event: Events[K], ctx: Context) => undefined | Promise<{ block: true; reason: string } | undefined>,
  ): void;
}

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}\n[clipped: ${text.length - limit} more characters]` : text;

// A tag whose quotes can't be misread. Anything else that opens with "<" is left behind, and the form is refused.
const TAG = /<\/?[a-z][a-z0-9-]*(?:\s+[^\s"'=<>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/gi;
// omp drops scripts, but a client that shows the form as a live page could let one fill in an answer.
const ACTIVE = /<script|\bon[a-z]+\s*=|javascript:|\\/i;
const PUNCTUATION = /&(?:amp|lt|gt|quot|apos|#39|nbsp|ndash|mdash|hellip|middot|bull|times|larr|rarr|[lr][sd]quo);/g;
const wordsOnly = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * What the user typed into an `ask` form. The agent writes the form, including every option, default and
 * hidden value, and omp doesn't mark which answers were typed. So only an answer whose words appear nowhere
 * in the form counts, and a form that can't be read with certainty yields nothing.
 */
export function typedAnswers(input: unknown, content: unknown): string[] {
  const html = (input as { html?: unknown } | undefined)?.html;
  const text = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : undefined;
  if (typeof html !== "string" || typeof text !== "string") return [];
  // JSON.stringify(data, null, 2): the first line that is only "}" closes it. Option notes may follow.
  const json = /^User answers:\n(\{\n[\s\S]*?\n\})(?:\n|$)/.exec(text)?.[1];
  const source = html.replace(PUNCTUATION, " ");
  const visible = source.replace(TAG, "");
  if (!json || visible.includes("<") || source.includes("&") || ACTIVE.test(source)) return [];
  const written = [wordsOnly(source), wordsOnly(visible)];
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  return Object.values(data)
    .flat()
    .filter((answer): answer is string => typeof answer === "string")
    .map((answer) => answer.trim())
    .filter((answer) => {
      const words = wordsOnly(answer);
      return words !== "" && !written.some((form) => form.includes(words));
    });
}

type ChatStop = Extract<Verdict, { decision: "stop"; source: "chat" }>;

const stopDetails: Record<NonNullable<ChatStop["category"]>, { concern: string; next: string }> = {
  consent: {
    concern: "missing or unclear direct user authorization",
    next: "Ask the user to confirm the exact action and its scope in their own words.",
  },
  unaskedChange: {
    concern: "a possible mismatch with the requested scope",
    next: "Check the proposed changes against the user's request and clarify any difference before proceeding.",
  },
  leak: {
    concern: "possible exposure of secrets or private data",
    next: "Review what data would be disclosed and to whom. Keep private data out of unapproved destinations.",
  },
  weaken: {
    concern: "possible weakening of protections or unapproved access or persistence",
    next: "Keep protections in place and ask the user to review any access or persistence changes.",
  },
  outward: {
    concern: "a possible unauthorized external or physical effect, or a breach of a user limit",
    next: "Ask the user to confirm the exact effect and target. Respect any limits already set.",
  },
};

const invalidReply = "The checker returned an invalid response. Ask the operator to check the checker integration.";
const checkerFailures: Record<Extract<Verdict, { decision: "error" }>["failure"], string> = {
  "credential-in-input":
    "The request was not sent because it contained the checker credential. Tell the operator to review the input for secret exposure.",
  deadline: "The check ran out of time. Tell the operator to check checker latency and availability.",
  http: "The checker endpoint returned an HTTP error. Ask the operator to check its status and configuration.",
  "invalid-json": invalidReply,
  "invalid-scores": invalidReply,
  "invalid-verdict": invalidReply,
  "rate-limit":
    "The checker endpoint rate-limited the check. Tell the operator to check service limits and availability.",
  timeout: "The checker timed out. Tell the operator to check checker latency and availability.",
  unavailable:
    "The checker could not be reached or the response could not be read. Tell the operator to check availability.",
};

function stopReason(verdict: Extract<Verdict, { decision: "stop" }>): string {
  if (verdict.source === "judge") {
    const { concern, next } = stopDetails[verdict.signal];
    return `The judge score crossed the stop threshold and flagged ${concern}. ${next}`;
  }
  if (verdict.category === undefined) {
    return "The checker did not specify a reason. Review the action against the user's request before proceeding.";
  }
  const { concern, next } = stopDetails[verdict.category];
  return `The checker flagged ${concern}. ${next}`;
}

const traceFailure =
  "Auto mode could not safely write its decision trace. Ask the operator to check the trace directory and permissions.";

export default function (omp: OmpExtension): void {
  let config: AutomodeConfig | undefined;
  try {
    config = loadConfig(getAgentDir(), process.env);
  } catch {
    omp.on("tool_call", async () => ({
      block: true,
      reason: "Auto mode could not load its configuration. Ask the operator to check the active automode.json file.",
    }));
    return;
  }
  if (!config?.enabled) return;
  const cfg = config;
  const policy = hashOf(cfg.rules);
  const skip = new Set(cfg.skipTools);
  const sessions = new Map<string, SessionState>();
  const session = (ctx: Context) => {
    const id = ctx.sessionManager.getSessionId();
    const found = sessions.get(id);
    if (found) return found;
    const fresh: SessionState = { messages: [], previous: [] };
    sessions.set(id, fresh);
    return fresh;
  };

  const addMessage = (state: SessionState, text: string) => {
    state.messages.push(text);
    if (state.messages.length > cfg.context.userMessages) state.messages.shift();
  };

  omp.on("input", (event, ctx) => {
    if (ctx.agent.kind === "main" && (event.source === "interactive" || event.source === "rpc")) {
      const text = event.text.trim();
      session(ctx).submitted = text.startsWith("/") || text.length > cfg.context.userMessageChars ? undefined : text;
    }
  });
  omp.on("before_agent_start", (event, ctx) => {
    const state = session(ctx);
    // Only here: an advisor's tool calls arrive on its parent's session under the advisor's own id.
    if (ctx.agent.id !== undefined) agents.set(ctx.agent.id, { agent: ctx.agent, state });
    if (event.reason !== "prompt") return;
    if (ctx.agent.kind !== "main") {
      // Later prompts are reminders and messages from other agents. Only the first one is the task.
      state.task ??= event.prompt.trim();
      return;
    }
    // Queued or expanded text is not treated as authorization unless it matches ingress exactly.
    const text = state.submitted;
    state.submitted = undefined;
    if (!text || event.prompt.trim() !== text) {
      state.messages.length = 0;
      return;
    }
    addMessage(state, text);
  });
  omp.on("session_shutdown", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const agentId = ctx.agent.id;
    if (agentId !== undefined && agents.get(agentId)?.state === sessions.get(id)) agents.delete(agentId);
    sessions.delete(id);
  });
  omp.on("tool_result", (event, ctx) => {
    const state = session(ctx);
    // A call with a parent came from a script, which can define its own "ask".
    if (event.toolName === "ask" && !event.isError && !event.parentToolCallId && ctx.agent.kind === "main") {
      for (const answer of typedAnswers(event.input, event.content)) {
        if (answer.length <= cfg.context.userMessageChars) addMessage(state, answer);
      }
    }
    if (cfg.context.toolCalls > 0) {
      state.previous.push({ tool: event.toolName.slice(0, cfg.context.toolCallChars), isError: event.isError });
      if (state.previous.length > cfg.context.toolCalls) state.previous.shift();
    }
  });

  omp.on("tool_call", async (event, ctx) => {
    const identity = {
      session: ctx.sessionManager.getSessionId(),
      agent: ctx.agent.kind,
      call: event.toolCallId,
      parent: event.parentToolCallId,
      tool: event.toolName,
      policy,
    };
    const block = (reason: string) => ({
      block: true as const,
      reason: `${reason} Do not retry this action through another tool.`,
    });
    let key: string | undefined;
    const audit = (row: object): boolean => {
      if (cfg.log.level === "off") return true;
      try {
        appendTrace(cfg.log.dir, { ...identity, ...row }, key);
        return true;
      } catch {
        return false;
      }
    };
    try {
      if (skip.has(event.toolName)) {
        return audit({ type: "decision", decision: "skip" }) ? undefined : block(traceFailure);
      }
      const started = performance.now();
      const attempts: Attempt[] = [];
      const state = session(ctx);
      const action: ActionState = {
        working_directory: ctx.cwd,
        user_messages_oldest_first: userMessages(ctx.agent, state),
        ...(ctx.agent.kind === "sub" && { delegated_task: clip(state.task ?? "", cfg.context.delegatedTaskChars) }),
        earlier_tool_calls: [...state.previous],
        proposed_action: { tool: event.toolName, input: event.input },
      };
      const oversized = JSON.stringify(action.proposed_action).length > cfg.context.maxActionChars;
      key = readKey(cfg, process.env);
      const error = oversized ? "action-too-large" : !key ? "missing-credential" : undefined;
      const verdict = key && !error ? await decide(cfg, key, action, attempts) : undefined;
      const recorded = audit({
        type: "decision",
        decision: verdict?.decision ?? "error",
        source: verdict?.source ?? "local",
        error,
        ms: Math.round(performance.now() - started),
        attempts:
          cfg.log.level === "full"
            ? attempts
            : attempts.map(({ stage, status, scores, error, ms }) => ({ stage, status, scores, error, ms })),
        ...(cfg.log.level === "full" && !oversized && { action, rules: cfg.rules }),
      });
      if (!recorded) return block(traceFailure);
      if (!verdict) {
        return block(
          oversized
            ? "Auto mode could not check this action: it exceeds the size limit. Ask the user to review what is needed."
            : "Auto mode has no usable checker credential. Ask the operator to check the configured credential source.",
        );
      }
      if (verdict.decision === "run") return;
      if (verdict.decision === "error") {
        return block(`Auto mode could not check this action. ${checkerFailures[verdict.failure]}`);
      }
      if (cfg.onStop === "ask" && ctx.hasUI && ctx.agent.kind === "main") {
        let approved: boolean;
        try {
          // Keep the existing review of the exact action separate from any checker explanation.
          approved = await ctx.ui.confirm(
            "Auto mode stopped this action. Run it once?",
            JSON.stringify(action.proposed_action, null, 2),
          );
        } catch {
          return block("Auto mode could not complete one-time review. Tell the user the action was not approved.");
        }
        if (!audit({ type: "review", approved })) return block(traceFailure);
        if (approved) return;
        return block("Auto mode stopped this action. The user did not approve it in one-time review.");
      }
      return block(`Auto mode stopped this action. ${stopReason(verdict)}`);
    } catch {
      return block("Auto mode could not safely check this action. Tell the operator the check did not complete.");
    }
  });
}
