import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendTrace } from "./audit.ts";
import { type AutomodeConfig, loadConfig, readKey } from "./config.ts";
import { type ActionState, type Attempt, decide, type Verdict } from "./decision.ts";
import { hashOf } from "./policy.ts";

// The small omp-specific surface differs from upstream Pi's ExtensionAPI.
interface Context {
  cwd: string;
  agent: { kind: "main" | "sub" };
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
  previous: ActionState["earlier_tool_calls"];
}

interface OmpExtension {
  on<K extends keyof Events>(
    event: K,
    handler: (event: Events[K], ctx: Context) => undefined | Promise<{ block: true; reason: string } | undefined>,
  ): void;
}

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
    if (event.reason !== "prompt" || ctx.agent.kind !== "main") return;
    const state = session(ctx);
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
    sessions.delete(ctx.sessionManager.getSessionId());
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
        user_messages_oldest_first: ctx.agent.kind === "main" ? [...state.messages] : [],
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
