import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendTrace } from "./audit.ts";
import { type AutomodeConfig, loadConfig, readKey } from "./config.ts";
import { type ActionState, type Attempt, decide, type Verdict } from "./decision.ts";
import { hashOf } from "./policy.ts";

// Subsets of omp v19.8.6's extension context, session entries and message types (not upstream Pi's).
interface Message {
  role: string;
  timestamp: number;
  content?: string | readonly { type: string; text?: string }[];
  stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
  attribution?: "user" | "agent";
  synthetic?: boolean;
  steering?: boolean;
}

interface Context {
  cwd: string;
  agent: { kind: "main" | "sub"; id?: string; parentId?: string };
  sessionManager: {
    getSessionId(): string;
    getLeafEntry(): { type: string; id: string; message?: Message } | undefined;
  };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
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
  input: { text: string; images?: readonly unknown[]; source: "interactive" | "rpc" | "extension" };
  before_agent_start: { reason: "prompt" | "revive"; prompt: string; images?: readonly unknown[] };
  agent_start: unknown;
  message_end: { message: Message };
  agent_end: { messages: readonly Message[]; willContinue?: boolean };
  tool_call: Call;
  tool_result: Call & { isError: boolean };
  session_switch: unknown;
  session_clear: unknown;
  session_branch: unknown;
  session_tree: unknown;
  session_shutdown: unknown;
}

type Excerpt = NonNullable<ActionState["assistant_proposal_for_latest_user_reply"]>;

interface SessionState {
  submitted?: { text: string; proposal?: { excerpt: Excerpt; leafId: string } };
  /** A finalized message, not eligible for pairing until the run settles on this transcript leaf. */
  proposal?: { excerpt: Excerpt; timestamp: number; leafId?: string };
  /** Matched at before_agent_start, but only usable once the user message is actually delivered. */
  pendingReply?: { excerpt: Excerpt; started: boolean };
  pairedProposal?: Excerpt;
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

function proposalExcerpt(message: Message, limit: number): Excerpt | undefined {
  if (message.role !== "assistant" || message.stopReason !== "stop" || !Array.isArray(message.content)) return;
  // Some providers can emit tool calls with a normal stop reason. Such turns are not proposals to the user.
  if (message.content.some((block) => block.type === "toolCall")) return;
  let text = "";
  for (const block of message.content) {
    if (block.type !== "text") continue;
    const part = block.text?.trim();
    if (!part) continue;
    const gap = text ? "\n\n" : "";
    const remaining = limit - text.length;
    if (gap.length + part.length > remaining) {
      if (remaining > gap.length) {
        let end = remaining - gap.length;
        // Do not split a UTF-16 surrogate pair at the boundary.
        const last = part.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end--;
        if (end > 0) text += gap + part.slice(0, end);
      }
      return text ? { text, truncated: true } : undefined;
    }
    text += gap + part;
  }
  return text ? { text, truncated: false } : undefined;
}

function deliveredPlainText(message: Message): string | undefined {
  if (message.role !== "user" || message.synthetic || message.steering || message.attribution === "agent") return;
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (content?.length === 1 && content[0]?.type === "text") return content[0].text?.trim();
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
    if (ctx.agent.kind !== "main") return;
    const state = session(ctx);
    const proposal = state.proposal;
    state.proposal = state.pendingReply = state.pairedProposal = state.submitted = undefined;
    if (event.source !== "interactive" && event.source !== "rpc") return;
    const text = event.text.trim();
    if (!text || text.startsWith("/") || text.length > cfg.context.userMessageChars) return;
    const leafId = proposal?.leafId;
    // An input already queued or sent while a response is running cannot acknowledge that response.
    const pair =
      proposal &&
      leafId !== undefined &&
      !event.images?.length &&
      ctx.isIdle() &&
      !ctx.hasPendingMessages() &&
      ctx.sessionManager.getLeafEntry()?.id === leafId
        ? { excerpt: proposal.excerpt, leafId }
        : undefined;
    state.submitted = { text, proposal: pair };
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
    const submitted = state.submitted;
    state.proposal = state.pendingReply = state.pairedProposal = state.submitted = undefined;
    if (!submitted || event.prompt.trim() !== submitted.text) {
      state.messages.length = 0;
      return;
    }
    state.messages.push(submitted.text);
    if (state.messages.length > cfg.context.userMessages) state.messages.shift();
    if (
      submitted.proposal &&
      !event.images?.length &&
      ctx.sessionManager.getLeafEntry()?.id === submitted.proposal.leafId
    ) {
      state.pendingReply = { excerpt: submitted.proposal.excerpt, started: false };
    }
  });
  const proposalLimit = cfg.context.assistantProposalChars;
  if (proposalLimit > 0) {
    omp.on("agent_start", (_event, ctx) => {
      if (ctx.agent.kind !== "main") return;
      const state = session(ctx);
      state.proposal = state.pairedProposal = undefined;
      if (state.submitted) state.submitted.proposal = undefined;
      if (state.pendingReply?.started) state.pendingReply = undefined;
      else if (state.pendingReply) state.pendingReply.started = true;
    });
    omp.on("message_end", ({ message }, ctx) => {
      if (ctx.agent.kind !== "main") return;
      const state = session(ctx);
      const excerpt = proposalExcerpt(message, proposalLimit);
      state.proposal = excerpt ? { excerpt, timestamp: message.timestamp } : undefined;
      if (message.role === "user") {
        state.pairedProposal =
          state.pendingReply?.started && deliveredPlainText(message) === state.messages.at(-1)
            ? state.pendingReply.excerpt
            : undefined;
        state.pendingReply = undefined;
      } else if (message.role === "assistant") {
        state.pendingReply = undefined;
      }
    });
    omp.on("agent_end", (event, ctx) => {
      if (ctx.agent.kind !== "main") return;
      const state = session(ctx);
      const proposal = state.proposal;
      state.proposal = state.pairedProposal = state.pendingReply = undefined;
      // The event contains the entire active context, including restored history. Only corroborate
      // the live message_end with its final message and the current transcript leaf; never search back.
      const last = event.messages.at(-1);
      if (
        !proposal ||
        event.willContinue ||
        last?.role !== "assistant" ||
        last.stopReason !== "stop" ||
        last.timestamp !== proposal.timestamp
      )
        return;
      const leaf = ctx.sessionManager.getLeafEntry();
      if (leaf?.type !== "message" || leaf.message?.timestamp !== proposal.timestamp) return;
      const excerpt = proposalExcerpt(leaf.message, proposalLimit);
      if (excerpt?.text === proposal.excerpt.text && excerpt.truncated === proposal.excerpt.truncated) {
        state.proposal = { ...proposal, leafId: leaf.id };
      }
    });
  }
  const clearSession = (_event: unknown, ctx: Context): undefined => {
    const id = ctx.sessionManager.getSessionId();
    const agentId = ctx.agent.id;
    const entry = agentId === undefined ? undefined : agents.get(agentId);
    // The after-switch event may already carry a new session id.
    for (const [sessionId, state] of sessions) {
      if (agentId !== undefined && state === entry?.state) {
        agents.delete(agentId);
        sessions.delete(sessionId);
      } else if (sessionId === id) {
        sessions.delete(sessionId);
      }
    }
  };
  omp.on("session_clear", clearSession);
  omp.on("session_branch", clearSession);
  omp.on("session_tree", clearSession);
  omp.on("session_switch", clearSession);
  omp.on("session_shutdown", clearSession);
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
        ...(ctx.agent.kind === "main" &&
          state.pairedProposal && {
            assistant_proposal_for_latest_user_reply: state.pairedProposal,
          }),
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
