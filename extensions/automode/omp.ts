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
  tool_result: Call & { isError: boolean };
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

export default function (omp: OmpExtension): void {
  let config: AutomodeConfig | undefined;
  try {
    config = loadConfig(getAgentDir(), process.env);
  } catch {
    omp.on("tool_call", async () => ({ block: true, reason: "Auto mode config is invalid; check automode.json." }));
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
    state.messages.push(text);
    if (state.messages.length > cfg.context.userMessages) state.messages.shift();
  });
  omp.on("session_shutdown", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const agentId = ctx.agent.id;
    if (agentId !== undefined && agents.get(agentId)?.state === sessions.get(id)) agents.delete(agentId);
    sessions.delete(id);
  });
  if (cfg.context.toolCalls > 0) {
    omp.on("tool_result", (event, ctx) => {
      const state = session(ctx);
      state.previous.push({ tool: event.toolName.slice(0, cfg.context.toolCallChars), isError: event.isError });
      if (state.previous.length > cfg.context.toolCalls) state.previous.shift();
    });
  }

  omp.on("tool_call", async (event, ctx) => {
    const identity = {
      session: ctx.sessionManager.getSessionId(),
      agent: ctx.agent.kind,
      call: event.toolCallId,
      parent: event.parentToolCallId,
      tool: event.toolName,
      policy,
    };
    const block = (reason: string) => ({ block: true as const, reason });
    let key: string | undefined;
    const audit = (row: object) => {
      if (cfg.log.level !== "off") appendTrace(cfg.log.dir, { ...identity, ...row }, key);
    };
    try {
      if (skip.has(event.toolName)) {
        audit({ type: "decision", decision: "skip" });
        return;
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
      const verdict: Verdict =
        key && !error ? await decide(cfg, key, action, attempts) : { decision: "error", source: "local" };
      audit({
        type: "decision",
        ...verdict,
        error,
        ms: Math.round(performance.now() - started),
        attempts:
          cfg.log.level === "full"
            ? attempts
            : attempts.map(({ stage, status, scores, error, ms }) => ({ stage, status, scores, error, ms })),
        ...(cfg.log.level === "full" && !oversized && { action, rules: cfg.rules }),
      });
      if (verdict.decision === "run") return;
      if (verdict.decision === "error")
        return block(`Auto mode could not check this action (${error ?? "checker unavailable or invalid reply"}).`);
      if (cfg.onStop === "ask" && ctx.hasUI && ctx.agent.kind === "main") {
        const approved = await ctx.ui.confirm(
          "Auto mode stopped this action. Run it once?",
          JSON.stringify(action.proposed_action, null, 2),
        );
        audit({ type: "review", approved });
        if (approved) return;
      }
      return block("Auto mode stopped this action. Do not retry it through another tool.");
    } catch {
      return block("Auto mode could not safely record or check this action.");
    }
  });
}
