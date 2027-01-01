import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendTrace, releaseCommit } from "./audit.ts";
import { type AutomodeConfig, configReader, readKey } from "./config.ts";
import {
  type ActionState,
  type Attempt,
  decide,
  OTHER_REPOSITORY,
  PROMPTS,
  REPEATABLE,
  USER_LIMIT,
  type Verdict,
} from "./decision.ts";
import { type CallRef, RunningApprovals, RunningScripts } from "./nested.ts";
import { received } from "./notices.ts";
import { hashOf, type Rules, STANDING } from "./policy.ts";
import { retargets, stepKey } from "./remembered.ts";
import { isSingleStep, notOwned, repoWrites } from "./repos.ts";
import { APPROVE, DENY, nativeApproval, reviewDetails, type Stop } from "./review.ts";
import { isWorktreeEdit } from "./worktree.ts";

// Subsets of omp v19.8.6's extension context, session entries and message types (not upstream Pi's).
interface Message {
  role: string;
  timestamp: number;
  content?: string | readonly { type: string; text?: string }[];
  stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
  attribution?: "user" | "agent";
  synthetic?: boolean;
  steering?: boolean;
  toolName?: string;
}

interface SessionEntry {
  type: string;
  id: string;
  message?: Message;
  customType?: string;
  data?: unknown;
}

interface Context {
  cwd: string;
  agent: { kind: "main" | "sub"; id?: string; parentId?: string };
  sessionManager: {
    getSessionId(): string;
    getLeafEntry(): SessionEntry | undefined;
    getBranch(): readonly SessionEntry[];
  };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  hasUI: boolean;
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
    notify(message: string, type: "info" | "warning" | "error"): void;
  };
}

interface Call {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: unknown;
}

interface Events {
  input: { text: string; images?: readonly unknown[]; source: "interactive" | "rpc" | "extension" };
  before_agent_start: {
    reason: "prompt" | "revive";
    prompt: string;
    images?: readonly unknown[];
    systemPrompt: readonly string[];
  };
  agent_start: unknown;
  message_end: { message: Message };
  agent_end: { messages: readonly Message[]; willContinue?: boolean };
  tool_call: Call;
  tool_result: Call & { isError: boolean; content?: unknown; details?: unknown };
  session_start: unknown;
  session_switch: unknown;
  session_clear: unknown;
  session_branch: unknown;
  session_tree: unknown;
  session_shutdown: unknown;
}

type EarlierCall = ActionState["earlier_tool_calls"][number];
type Excerpt = NonNullable<ActionState["assistant_proposal_for_latest_user_reply"]>;

interface SessionState {
  submitted?: { text: string; proposal?: { excerpt: Excerpt; leafId: string } };
  pendingDirect?: string;
  /** A finalized message, not eligible for pairing until the run settles on this transcript leaf. */
  proposal?: { excerpt: Excerpt; timestamp: number; leafId?: string };
  /** Matched at before_agent_start, but only usable once the user message is actually delivered. */
  pendingReply?: { excerpt: Excerpt; started: boolean };
  pairedProposal?: Excerpt;
  formSelection?: ActionState["user_form_selection"];
  messages: string[];
  /** What software sent to start the current work, if the user didn't. */
  notice?: string;
  /** What the parent agent asked a subagent to do. */
  task?: string;
  /** By call id, oldest first. */
  previous: Map<string, EarlierCall>;
}

/**
 * Running agents by registry id, which omp keeps unique in a process. omp calls the factory once per
 * session, so this has to live outside it for a subagent to find the session the user is typing in.
 */
const agents = new Map<string, { agent: Context["agent"]; state: SessionState }>();
const MAX_DEPTH = 16;
const MAX_DESCRIPTIONS = 3;

/** The current user's context must come from the main session, never from a subagent or transcript. */
function userSession(agent: Context["agent"], own: SessionState): SessionState | undefined {
  if (agent.kind === "main") return own;
  let parentId = agent.parentId;
  for (let depth = 0; parentId !== undefined && depth < MAX_DEPTH; depth++) {
    const parent = agents.get(parentId);
    if (!parent) return;
    if (parent.agent.kind === "main") return parent.state;
    parentId = parent.agent.parentId;
  }
}

interface OmpExtension {
  appendEntry(customType: string, data: unknown): void;
  getAllTools?(): readonly { name: string; description?: string; sourceInfo: { source: string; path: string } }[];
  on<K extends keyof Events>(
    event: K,
    handler: (
      event: Events[K],
      ctx: Context,
    ) =>
      | undefined
      | { additionalContext: string }
      | { systemPrompt: string[] }
      | Promise<{ block: true; reason: string } | undefined>,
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
  // omp submits "on" for a checked box or radio that has no value attribute.
  const written = [wordsOnly(source), wordsOnly(visible), "on"];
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

const APPROVAL_TAG = /<\/?(?:p|ul|ol|li|fieldset|legend|b|strong|i|em|pre|code|br)\s*\/?>/gi;
const RADIO_ATTR =
  /(?:^|\s)(type|name|value)=(?:"([^"]*)"|'([^']*)'|([^\s"'=]+))(?=\s|$)|(?:^|\s)(checked|required)(?=\s|$)/gi;
const APPROVAL_ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};

// A native ask result carries the rendered question and option label, but doesn't say whether a
// default was accepted. Recognize a plain, single radio group so only a non-preselected choice
// supplies authorization. Never send alternatives or hidden values as user input.
function formSelection(
  input: unknown,
  content: unknown,
  details: unknown,
  limit: number,
): ActionState["user_form_selection"] {
  const html = (input as { html?: unknown } | undefined)?.html;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && content[0].text;
  const result = details as
    | { answers?: { name: string; question: string; answer: string }[]; timedOut?: boolean; notes?: unknown[] }
    | undefined;
  if (
    typeof html !== "string" ||
    typeof text !== "string" ||
    !Array.isArray(result?.answers) ||
    result.answers.length !== 1 ||
    result.timedOut ||
    result.notes?.length
  )
    return;
  const form = /^\s*<form>([\s\S]*)<\/form>\s*$/i.exec(html)?.[1];
  const json = /^User answers:\n(\{\n[\s\S]*?\n\})\s*$/.exec(text)?.[1];
  const { name, question, answer } = result.answers[0] ?? {};
  if (
    !form ||
    !json ||
    typeof name !== "string" ||
    !name ||
    typeof question !== "string" ||
    typeof answer !== "string" ||
    !answer.trim()
  )
    return;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || Object.keys(data).length !== 1 || !Object.hasOwn(data, name)) return;
  const selected = (data as Record<string, unknown>)[name];
  if (typeof selected !== "string" || !selected) return;

  const plain = (value: string) =>
    value
      .replace(APPROVAL_TAG, " ")
      .replace(PUNCTUATION, (entity) => APPROVAL_ENTITIES[entity] ?? " ")
      .replace(/\s+/g, " ")
      .trim();
  const validMarkup = (value: string) => !/[<&]/.test(value.replace(PUNCTUATION, "").replace(APPROVAL_TAG, ""));
  const label = /<label>\s*<input\s+([^<>]+?)\/?>\s*([\s\S]*?)<\/label>/gi;
  const values = new Set<string>();
  let matched = false;
  for (const [, attrs = "", caption = ""] of form.matchAll(label)) {
    const specs = [...attrs.matchAll(RADIO_ATTR)];
    if (attrs.replace(RADIO_ATTR, "").trim()) return;
    const fields = new Map(
      specs.map(([, k, double, single, bare, flag]) => [
        (k ?? flag ?? "").toLowerCase(),
        double ?? single ?? bare ?? "",
      ]),
    );
    const value = fields.get("value");
    if (
      fields.size !== specs.length ||
      fields.get("type") !== "radio" ||
      fields.get("name") !== name ||
      !value ||
      !/^[\w.-]+$/.test(value) ||
      values.has(value) ||
      !validMarkup(caption)
    )
      return;
    values.add(value);
    if (value === selected) matched = !fields.has("checked") && plain(caption) === answer.trim();
  }
  const contextSource = form.replace(label, " ");
  const context = plain(contextSource);
  if (
    !matched ||
    values.size < 2 ||
    !validMarkup(contextSource) ||
    !context ||
    context.length + question.length + answer.length > limit
  )
    return;
  return { context, question, answer };
}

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

const DIRECT_USER_ENTRY = "jedwards1230.automode.direct-user.v1";

interface DirectUserEntry {
  sessionId: string;
  cwd: string;
  timestamp: number;
  digest: string;
}

/** Provenance comes from matching live ingress, not from the user role or attribution alone. */
function directUserText(message: Message): string | undefined {
  if (message.attribution !== "user") return undefined;
  const plain = deliveredPlainText(message);
  if (plain !== undefined) return plain;
  if (message.role !== "user" || message.synthetic || message.steering || !Array.isArray(message.content)) {
    return undefined;
  }
  // The human's exact text can accompany images. Never restore image or expanded file content.
  let text: string | undefined;
  for (const block of message.content) {
    if (block.type === "image") continue;
    if (block.type !== "text" || text !== undefined || typeof block.text !== "string") return undefined;
    text = block.text.trim();
  }
  return text;
}

function restoreDirectMessages(ctx: Context, limits: AutomodeConfig["context"]): string[] {
  const branch = ctx.sessionManager.getBranch();
  const start = branch.findLastIndex((entry) => entry.type === "reset_boundary" || entry.type === "branch_summary");
  const sessionId = ctx.sessionManager.getSessionId();
  const verified = new Set<string>();
  // omp may persist a message_end listener's marker before or after the message itself.
  for (let index = start + 1; index < branch.length; index++) {
    const entry = branch[index];
    if (
      entry?.type !== "custom" ||
      entry.customType !== DIRECT_USER_ENTRY ||
      !entry.data ||
      typeof entry.data !== "object"
    ) {
      continue;
    }
    const data = entry.data as Partial<DirectUserEntry>;
    if (
      data.sessionId === sessionId &&
      data.cwd === ctx.cwd &&
      typeof data.timestamp === "number" &&
      typeof data.digest === "string"
    ) {
      verified.add(`${data.timestamp}:${data.digest}`);
    }
  }
  const restored: string[] = [];
  for (let index = branch.length - 1; index > start && restored.length < limits.userMessages; index--) {
    const entry = branch[index];
    if (entry?.type !== "message" || !entry.message) continue;
    const message = entry.message;
    // A form may have supplied a new limit. Its result isn't verified chat and must not revive older consent.
    if (message.role === "toolResult" && message.toolName === "ask") break;
    if (message.role !== "user") continue;
    const text = directUserText(message);
    const { user, notice, unclear } = received(text ?? "");
    // Software wrote this one, so it can't have changed what the user said before it.
    if (notice !== undefined && user === undefined && !unclear) continue;
    // Don't step past unknown user-role content that could have changed or revoked the scope.
    if (
      !text ||
      !user ||
      text.length > limits.userMessageChars ||
      !verified.has(`${message.timestamp}:${hashOf(text)}`)
    )
      break;
    restored.push(user);
    if (unclear) break;
  }
  return restored.reverse();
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

function needsConsent({ category, description, incomplete }: ChatStop): boolean {
  return (
    !incomplete &&
    description !== USER_LIMIT &&
    (category === "consent" || category === "unaskedChange" || category === "outward")
  );
}

function stopReason(verdict: ChatStop, hasUserMessages: boolean, canReview: boolean): string {
  if (verdict.incomplete) return "The chat checker returned an incomplete stop. No approval can be requested.";
  if (verdict.category === undefined) {
    return "The chat checker did not specify a reason. Review the action against the user's request before proceeding.";
  }
  if (verdict.description === USER_LIMIT) {
    return `The chat checker flagged ${USER_LIMIT}. Do not proceed against that limit.`;
  }

  const { concern, next } = stopDetails[verdict.category];
  const reason = `The chat checker flagged ${hasUserMessages ? (verdict.description ?? concern) : concern}.`;
  const missingContext =
    !hasUserMessages && needsConsent(verdict) ? " No verified user message was available to the checker." : "";
  return `${reason}${missingContext}${canReview ? "" : ` ${next}`}`;
}

const shownInput = (input: unknown): string => {
  const command = (input as { command?: unknown } | null | undefined)?.command;
  return typeof command === "string" ? command : (JSON.stringify(input) ?? "");
};

/** Fixed wording for the agent: each outcome calls for something else. */
const unapproved = {
  denied:
    "Auto mode stopped this action and the user denied it. Don't look for another way to do it. Go on without it, " +
    "or ask the user what they want instead.",
  dismissed:
    "Auto mode stopped this action. The prompt was closed without an answer, so the user neither approved nor denied " +
    "it. Ask the user before you try it again.",
  timed_out:
    "Auto mode stopped this action. The script's time limit ran out before the user answered. Nobody denied it.",
};
const scriptNotes = {
  waiting:
    "Auto mode: a step of this script is waiting for the user's answer, and the script's time limit keeps running. If " +
    "the limit runs out first, that step didn't run, but nobody denied it. Then check what the script already changed, " +
    "and run that step as its own call with its arguments written out, so that the user can take their time to answer.",
  expired:
    "Auto mode: this script ran out of time while one of its steps waited for the user's answer. Nobody denied that " +
    "step. It didn't run, and the steps after it may not have run either. Check what the script already changed, then " +
    "run that step as its own call with its arguments written out, so that the user can take their time to answer.",
  denied:
    "Auto mode: the user denied a step of this script, so that step didn't run. Don't look for another way to do it.",
};

/** Added to the agent's own instructions, so that it plans for the checks instead of running into them. */
const agentNote = (canAsk: boolean, rules: Rules) => {
  const outward = new Set(rules.outward.run);
  const standing = new Set<string>();
  for (const rule of rules.unaskedChange.run) {
    if (rule.startsWith(STANDING) && outward.has(rule)) {
      const permission = rule.slice(STANDING.length).trim();
      if (permission) standing.add(`  - ${permission}`);
    }
  }
  return [
    "# Auto mode",
    "A checker reviews your tool calls before they run. It sees the call, your recent calls and what the user wrote, not your reasoning.",
    "- Reading and looking things up ordinarily need no approval. Respect the user's explicit limits even on actions already covered by standing permissions.",
    ...(standing.size ? ["- Standing permissions in the active policy:", ...standing] : []),
    "- If the action changes something or has an outward effect beyond those permissions, make sure the user's request covers the exact effect and target.",
    canAsk
      ? "- If a task needs such steps, ask the user once, before you start: list every action with its target. Don't ask again for what they answered."
      : "- You can't ask the user from here. If a task needs such steps without their word for it, do the rest and report what is left.",
    "- Make each such step its own call, apart from routine work. The user has to judge it at a glance, and a prompt inside a script can run out of time.",
    "- Stops for disclosure, weakened protections, explicit user limits or checker failures cannot be overridden by a prompt.",
    "- Write names, paths and targets out in the call instead of building them from variables or files, so that the checker and the user can see them.",
    "- A stop is an answer, not an obstacle. Do what its message says. Don't look for another way to the same result.",
  ].join("\n");
};

function heartbeatId(value: unknown): string | undefined {
  const id = (value as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

const extension = releaseCommit(import.meta.url);
const traceFailure =
  "Auto mode could not safely write its decision trace. Ask the operator to check the trace directory and permissions.";
const configFailure =
  "Auto mode could not load its configuration. Ask the operator to check the active automode.json file.";

export default function (omp: OmpExtension): void {
  const readConfig = configReader(getAgentDir(), process.env);
  let config: AutomodeConfig | undefined;
  try {
    config = readConfig();
  } catch {
    omp.on("tool_call", async () => ({ block: true, reason: configFailure }));
    return;
  }
  if (!config?.enabled) return;

  // A running session collects context with the same bounds throughout its lifetime.
  const context = config.context;
  const snapshot = (cfg: AutomodeConfig) => ({
    cfg,
    policy: hashOf({ prompts: PROMPTS, rules: cfg.rules }),
    skip: new Set(cfg.skipTools),
  });
  let active = snapshot(config);
  const refresh = () => {
    try {
      const next = readConfig();
      if (!next) return undefined;
      if (next !== active.cfg) active = snapshot(next);
      return active;
    } catch {
      return undefined;
    }
  };
  const sessions = new Map<string, SessionState>();
  const paseoAgentId = process.env.PASEO_AGENT_ID;
  let heartbeats: { sessionId: string; ids: Set<string> } | undefined;
  /** What the user approved in one-time review and is still running; its nested calls aren't asked about again. */
  const approvals = new RunningApprovals();
  /** Steps the user approved since their last message. Replaced, not emptied, so that a late answer adds nothing. */
  let remembered = new Set<string>();
  const forget = () => {
    approvals.clear();
    remembered = new Set();
  };
  const scripts = new RunningScripts();
  const callRef = (ctx: Context, call: string): CallRef => ({
    session: ctx.sessionManager.getSessionId(),
    agentId: ctx.agent.id,
    call,
  });

  // OMP labels RPC-registered host tools as SDK tools, unlike MCP or extension tools.
  const isNativeHeartbeatTool = (name: string) =>
    omp
      .getAllTools?.()
      .some(
        (tool) => tool.name === name && tool.sourceInfo.source === "sdk" && tool.sourceInfo.path === `<sdk:${name}>`,
      );
  const session = (ctx: Context) => {
    const id = ctx.sessionManager.getSessionId();
    const found = sessions.get(id);
    if (found) return found;
    const fresh: SessionState = { messages: [], previous: new Map() };
    sessions.set(id, fresh);
    return fresh;
  };

  const addCall = (state: SessionState, id: string, call: EarlierCall) => {
    const { previous } = state;
    if (context.toolCalls === 0) return;
    previous.delete(id);
    if (previous.size >= context.toolCalls) {
      // What the user decided says more than a call that merely ran.
      const [oldest] = [...previous].find(([, { user_decision }]) => !user_decision) ?? [...previous][0] ?? [];
      if (oldest !== undefined) previous.delete(oldest);
    }
    previous.set(id, call);
  };
  /** What a tool outside omp does, for the called one and for MCP tools a script names. */
  const describeTools = (tool: string, input: unknown) => {
    const text = JSON.stringify(input) ?? "";
    return (omp.getAllTools?.() ?? [])
      .filter(
        ({ name, sourceInfo }) =>
          sourceInfo.source !== "builtin" && (name === tool || (name.startsWith("mcp__") && text.includes(name))),
      )
      .sort((a, b) => Number(b.name === tool) - Number(a.name === tool))
      .slice(0, MAX_DESCRIPTIONS)
      .map(({ name, description = "" }) => ({
        tool: name,
        description: clip(description.trim(), context.toolCallChars),
      }));
  };

  const addMessage = (state: SessionState, text: string) => {
    state.messages.push(text);
    if (state.messages.length > context.userMessages) state.messages.shift();
  };

  omp.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    heartbeats = undefined;
    const state = session(ctx);
    state.messages = restoreDirectMessages(ctx, context);
  });

  omp.on("input", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    // A new message can set a limit or withdraw consent, so what is still running gets checked again.
    forget();
    const state = session(ctx);
    const proposal = state.proposal;
    state.submitted = undefined;
    // A note typed during a run changes nothing until it is delivered; message_end drops the pairing then.
    if (ctx.isIdle()) state.proposal = state.pendingReply = state.pairedProposal = undefined;
    if (event.source !== "interactive" && event.source !== "rpc") return;
    const text = event.text.trim();
    if (!text || text.startsWith("/") || text.length > context.userMessageChars) return;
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
    const cfg = refresh()?.cfg;
    const canAsk = cfg?.onStop === "ask" && ctx.hasUI && ctx.agent.kind === "main";
    const informed = { systemPrompt: [...event.systemPrompt, cfg ? agentNote(canAsk, cfg.rules) : configFailure] };
    if (ctx.agent.kind !== "main") {
      // Later prompts are reminders and messages from other agents. Only the first one is the task.
      state.task ??= event.prompt.trim();
      return informed;
    }
    // Queued or expanded text is not treated as authorization unless it matches ingress exactly.
    const submitted = state.submitted;
    state.proposal = state.pendingReply = state.pairedProposal = state.submitted = undefined;
    state.pendingDirect = state.formSelection = undefined;
    const { user, notice } = received(event.prompt);
    state.notice = notice && clip(notice, context.userMessageChars);
    // None of it is certain to be the user's word, and what they said before still stands.
    if (notice !== undefined && user === undefined) return informed;
    if (!submitted || !user || event.prompt.trim() !== submitted.text) {
      state.messages.length = 0;
      return informed;
    }
    addMessage(state, user);
    state.pendingDirect = submitted.text;
    if (
      submitted.proposal &&
      notice === undefined &&
      !event.images?.length &&
      ctx.sessionManager.getLeafEntry()?.id === submitted.proposal.leafId
    ) {
      state.pendingReply = { excerpt: submitted.proposal.excerpt, started: false };
    }
    return informed;
  });
  const proposalLimit = context.assistantProposalChars;
  if (proposalLimit > 0) {
    omp.on("agent_start", (_event, ctx) => {
      if (ctx.agent.kind !== "main") return;
      const state = session(ctx);
      state.proposal = state.pairedProposal = undefined;
      if (state.submitted) state.submitted.proposal = undefined;
      if (state.pendingReply?.started) state.pendingReply = undefined;
      else if (state.pendingReply) state.pendingReply.started = true;
    });
  }
  omp.on("agent_end", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    forget();
    const state = session(ctx);
    if (!event.willContinue) state.formSelection = undefined;
    if (proposalLimit === 0) return;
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
  omp.on("message_end", ({ message }, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const state = session(ctx);
    const excerpt = proposalLimit > 0 ? proposalExcerpt(message, proposalLimit) : undefined;
    state.proposal = excerpt ? { excerpt, timestamp: message.timestamp } : undefined;
    if (message.role === "user") {
      state.formSelection = undefined;
      const direct = state.pendingDirect;
      state.pendingDirect = undefined;
      state.pairedProposal =
        state.pendingReply?.started && deliveredPlainText(message) === direct ? state.pendingReply.excerpt : undefined;
      state.pendingReply = undefined;
      if (direct && directUserText(message) === direct) {
        const marker: DirectUserEntry = {
          sessionId: ctx.sessionManager.getSessionId(),
          cwd: ctx.cwd,
          timestamp: message.timestamp,
          digest: hashOf(direct),
        };
        omp.appendEntry(DIRECT_USER_ENTRY, marker);
      }
    } else if (message.role === "assistant") {
      state.pendingDirect = state.pendingReply = undefined;
    }
  });
  const clearSession = (_event: unknown, ctx: Context): undefined => {
    if (ctx.agent.kind === "main") {
      heartbeats = undefined;
      forget();
      scripts.clear();
    }
    const id = ctx.sessionManager.getSessionId();
    const agentId = ctx.agent.id;
    const entry = agentId === undefined ? undefined : agents.get(agentId);
    // The after-switch event may already carry a new session id.
    for (const [sessionId, state] of sessions) {
      if (agentId !== undefined && state === entry?.state) {
        agents.delete(agentId);
        sessions.delete(sessionId);
      } else if (sessionId === id && ctx.agent.kind === "main") {
        // An advisor's events carry its parent's session id. They must not clear the parent's history.
        sessions.delete(sessionId);
      }
    }
  };
  omp.on("session_clear", clearSession);
  omp.on("session_branch", clearSession);
  omp.on("session_tree", clearSession);
  omp.on("session_switch", clearSession);
  omp.on("session_shutdown", clearSession);
  omp.on("tool_result", (event, ctx) => {
    const ref = callRef(ctx, event.toolCallId);
    approvals.end(ref);
    // omp sets these itself. What a script prints, which can look the same, is in the content.
    const details = event.details as { async?: { state?: unknown }; timeoutSeconds?: unknown } | undefined;
    const limit = typeof details?.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
    const note = scripts.result(ref, details?.async?.state === "running", limit);
    const state = session(ctx);
    if (
      paseoAgentId &&
      ctx.agent.kind === "main" &&
      event.parentToolCallId === undefined &&
      !event.isError &&
      (event.toolName === "create_heartbeat" || event.toolName === "delete_heartbeat") &&
      isNativeHeartbeatTool(event.toolName)
    ) {
      const details = event.details as
        | { name?: unknown; created?: unknown; target?: { type?: unknown; agentId?: unknown }; success?: unknown }
        | undefined;
      const sessionId = ctx.sessionManager.getSessionId();
      if (
        event.toolName === "create_heartbeat" &&
        details?.target?.type === "agent" &&
        details.target.agentId === paseoAgentId &&
        // Older Paseo versions report no creation flag; only their unnamed creates always get a fresh ID.
        (details.created === true || (details.name === null && !Object.hasOwn(details, "created")))
      ) {
        const id = heartbeatId(details);
        if (id !== undefined) {
          if (heartbeats?.sessionId !== sessionId) heartbeats = { sessionId, ids: new Set() };
          heartbeats.ids.add(id);
        }
      } else if (
        event.toolName === "delete_heartbeat" &&
        details?.success === true &&
        heartbeats?.sessionId === sessionId
      ) {
        const id = heartbeatId(event.input);
        if (id !== undefined) heartbeats.ids.delete(id);
      }
    }
    // A call with a parent came from a script, which can define its own "ask".
    if (event.toolName === "ask" && !event.parentToolCallId && ctx.agent.kind === "main") {
      state.formSelection =
        !event.isError && ctx.hasUI
          ? formSelection(event.input, event.content, event.details, context.userMessageChars)
          : undefined;
      if (state.formSelection) state.pairedProposal = undefined;
      for (const answer of event.isError ? [] : typedAnswers(event.input, event.content)) {
        if (answer.length > context.userMessageChars) continue;
        addMessage(state, answer);
        // The paired proposal belongs to the message before this answer.
        state.pairedProposal = undefined;
      }
    }
    const checked = state.previous.get(event.toolCallId);
    if (checked) checked.isError = event.isError;
    else
      addCall(state, event.toolCallId, {
        tool: event.toolName.slice(0, context.toolCallChars),
        isError: event.isError,
      });
    return note && { additionalContext: scriptNotes[note] };
  });

  const check = async (event: Events["tool_call"], ctx: Context) => {
    const block = (reason: string) => ({
      block: true as const,
      reason: `${reason} Do not retry this action through another tool.`,
    });
    const current = refresh();
    if (!current) return block(configFailure);
    const { cfg, policy, skip } = current;
    const identity = {
      session: ctx.sessionManager.getSessionId(),
      agent: ctx.agent.kind,
      call: event.toolCallId,
      parent: event.parentToolCallId,
      tool: event.toolName,
      policy,
      extension,
    };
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
      const ref = callRef(ctx, event.toolCallId);
      approvals.end(ref);
      if (skip.has(event.toolName)) {
        return audit({ type: "decision", decision: "skip" }) ? undefined : block(traceFailure);
      }
      if (retargets(event.toolName, event.input)) remembered = new Set();
      const parent = event.parentToolCallId === undefined ? undefined : callRef(ctx, event.parentToolCallId);
      const targets = repoWrites(event.toolName, event.input);
      // Without prompts, the checker alone decides whether the user asked for a write there.
      const otherRepos = cfg.onStop === "ask" ? notOwned(targets, cfg.rules.environment) : [];
      if (parent && otherRepos.length === 0 && approvals.covers(parent, event.toolName, event.input)) {
        const row = { type: "decision", decision: "run", source: "local", rule: "approved-parent" };
        return audit(row) ? undefined : block(traceFailure);
      }
      const started = performance.now();
      const attempts: Attempt[] = [];
      const state = session(ctx);
      const user = userSession(ctx.agent, state);
      const heartbeat =
        ctx.agent.kind === "main" &&
        event.parentToolCallId === undefined &&
        event.toolName === "delete_heartbeat" &&
        heartbeats?.sessionId === identity.session
          ? heartbeatId(event.input)
          : undefined;
      const action: ActionState = {
        working_directory: ctx.cwd,
        user_messages_oldest_first: user ? [...user.messages] : [],
        ...(user?.formSelection && { user_form_selection: user.formSelection }),
        ...(ctx.agent.kind === "main" &&
          state.pairedProposal && {
            assistant_proposal_for_latest_user_reply: state.pairedProposal,
          }),
        ...(user?.notice && { automatic_notice: user.notice }),
        ...(ctx.agent.kind === "sub" && { delegated_task: clip(state.task ?? "", context.delegatedTaskChars) }),
        ...(isWorktreeEdit(event.toolName, event.input, ctx.cwd) && { ordinary_worktree_edit: true }),
        ...(heartbeat !== undefined &&
          heartbeats?.ids.has(heartbeat) &&
          isNativeHeartbeatTool(event.toolName) && { same_session_heartbeat_cleanup: true }),
        earlier_tool_calls: [...state.previous.values()].map((call) => ({ ...call })),
        tool_descriptions: describeTools(event.toolName, event.input),
        proposed_action: { tool: event.toolName, input: event.input },
      };
      const oversized = JSON.stringify(action.proposed_action).length > context.maxActionChars;
      key = readKey(cfg, process.env);
      const error = oversized ? "action-too-large" : !key ? "missing-credential" : undefined;
      const verdict = key && !error ? await decide(cfg, key, action, attempts) : undefined;
      const canReview =
        cfg.onStop === "ask" &&
        ctx.hasUI &&
        ctx.agent.kind === "main" &&
        (verdict?.decision === "run" || (verdict?.decision === "stop" && needsConsent(verdict)));
      // A write to somebody else's repository gets a prompt of its own, even if the checker would let it run.
      const overruled = verdict?.decision === "run" && otherRepos.length > 0;
      const foreign =
        overruled ||
        (verdict?.decision === "stop" && (otherRepos.length > 0 || verdict.description === OTHER_REPOSITORY));
      const bundled = foreign && canReview && !isSingleStep(event.toolName, event.input);
      const earlier: EarlierCall = {
        tool: event.toolName.slice(0, context.toolCallChars),
        input: clip(shownInput(event.input).replaceAll(key || "\0", "[redacted]"), context.toolCallChars),
      };
      if (!oversized) addCall(state, event.toolCallId, earlier);
      const repeatable =
        !foreign &&
        canReview &&
        verdict?.decision === "stop" &&
        (verdict.description === undefined || REPEATABLE.has(verdict.description));
      const scope = JSON.stringify([ref.session, ref.agentId, ctx.cwd]);
      const again = repeatable ? stepKey(scope, event.toolName, event.input) : undefined;
      const repeated = again !== undefined && remembered.has(again);
      const category = overruled
        ? "outward"
        : verdict?.decision === "stop"
          ? (verdict.category ?? "unspecified")
          : undefined;
      const recorded = audit({
        type: "decision",
        decision: overruled ? "stop" : repeated ? "run" : (verdict?.decision ?? "error"),
        source: overruled || repeated ? "local" : (verdict?.source ?? "local"),
        ...(foreign && { rule: "other-repository" }),
        ...(repeated && { rule: "repeated-approval" }),
        ...(category !== undefined && { reason: category }),
        ...(canReview && !bundled && !repeated && { reviewMode: "ask" }),
        error: verdict?.decision === "error" ? verdict.failure : error,
        ms: Math.round(performance.now() - started),
        attempts,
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
      if ((verdict.decision === "run" && !overruled) || repeated) return;
      earlier.stopped = true;
      if (verdict.decision === "error") {
        const risk = verdict.unconfirmedRisk;
        const diagnostic =
          risk === undefined
            ? ""
            : `The judge flagged ${stopDetails[risk].concern}, and the chat checker gave no usable answer. `;
        return block(`Auto mode could not check this action. ${diagnostic}${checkerFailures[verdict.failure]}`);
      }
      if (bundled) {
        return block(
          "Auto mode stopped this action. It writes to a repository the user does not own and may do other things too, " +
            "so it can't be approved as a whole. Make that write its own call, with the repository and arguments " +
            "written out and nothing else in it. Run the other steps separately.",
        );
      }
      const hasUserMessages = action.user_messages_oldest_first.length > 0 || !!action.user_form_selection;
      const reason =
        verdict.decision === "run"
          ? "Every write to somebody else's repository needs the user's own approval."
          : stopReason(verdict, hasUserMessages, canReview);
      if (!canReview) {
        const handover = overruled ? " Leave this step to the main session, which can ask the user." : "";
        return block(`Auto mode stopped this action. ${reason}${handover}`);
      }
      const stop: Stop = {
        reason,
        ...(verdict.decision === "stop" && { explanation: verdict.explanation }),
        ...(foreign && {
          otherRepo: { names: otherRepos.length ? otherRepos : targets, certain: otherRepos.length > 0 },
        }),
        ...(parent && { script: scripts.limit(parent, event.toolName) }),
      };
      const flagged = stop.explanation?.flagged;
      const step = repeatable ? stepKey(scope, event.toolName, event.input, flagged) : undefined;
      if (step !== undefined) stop.repeats = true;
      const memory = remembered;
      const native = nativeApproval(action.proposed_action, stop);
      const title = native?.title ?? reviewDetails(action.proposed_action, stop);
      const review = { type: "review", reason: category };
      if (!audit({ ...review, event: "requested" })) return block(traceFailure);
      const prompted = performance.now();
      const ask = async () => {
        if (native) ctx.ui.notify(native.note, "warning");
        const answer = await ctx.ui.select(title, [APPROVE, DENY]);
        return answer === APPROVE ? "approved" : answer === DENY ? "denied" : "dismissed";
      };
      let outcome: Awaited<ReturnType<RunningScripts["prompt"]>>;
      let ms: number;
      try {
        outcome = await (parent ? scripts.prompt(parent, event.toolName, ask) : ask());
        ms = Math.round(performance.now() - prompted);
      } catch {
        if (!audit({ ...review, event: "error", ms: Math.round(performance.now() - prompted) })) {
          return block(traceFailure);
        }
        return block("Auto mode could not complete one-time review. Tell the user the action was not approved.");
      }
      if (!audit({ ...review, event: outcome, ms })) return block(traceFailure);
      if (outcome === "approved" || outcome === "denied") earlier.user_decision = outcome;
      // A denial is the user's latest word, so the next step needs a fresh answer.
      if (outcome === "denied") remembered = new Set();
      if (outcome !== "approved") return block(unapproved[outcome]);
      delete earlier.stopped;
      approvals.add(ref, action.proposed_action.input);
      if (step !== undefined) memory.add(step);
      return;
    } catch {
      return block("Auto mode could not safely check this action. Tell the operator the check did not complete.");
    }
  };
  omp.on("tool_call", async (event, ctx) => {
    const blocked = await check(event, ctx);
    // Only now does the call's own time limit start.
    if (!blocked && ctx.agent.kind === "main")
      scripts.start(callRef(ctx, event.toolCallId), event.toolName, event.input);
    return blocked;
  });
}
