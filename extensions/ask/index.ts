/**
 * An `ask` tool for Pi: multiple-choice questions for the user.
 * Spec: ./README.md
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { askWithDialogs } from "./dialogs.ts";
import {
  AskParams,
  answerText,
  cleanLine,
  isAnswered,
  NO_UI,
  normalize,
  type Outcome,
  prepareArguments,
  type Question,
  resultText,
} from "./questions.ts";
import { AskView } from "./view.ts";

export const DESCRIPTION =
  "Ask the user 1-4 multiple-choice questions and wait for the answers. Use it for a real decision only the user can " +
  "make: tradeoffs that differ materially, or a missing requirement. If code, docs or convention settles it, or one " +
  "option is the obvious default, proceed and say what you chose. Batch open questions into one call, and give any " +
  "context they need in your message first. A free-text Other is always added; never add your own. The user may " +
  "decline, which is neither an answer nor an approval.";

interface AskDetails {
  questions: Question[];
  outcome: Outcome | { status: "unavailable" };
}

async function show(questions: Question[], ctx: ExtensionContext, signal?: AbortSignal): Promise<Outcome> {
  if (signal?.aborted) return { status: "interrupted" };
  if (ctx.mode !== "tui") return askWithDialogs(questions, ctx.ui, signal);

  let onAbort: (() => void) | undefined;
  try {
    return await ctx.ui.custom<Outcome>(
      (tui, theme, keybindings, done) => {
        onAbort = () => done({ status: "interrupted" });
        signal?.addEventListener("abort", onAbort, { once: true });
        return new AskView(questions, tui, theme, keybindings, done);
      },
      { blocked: { kind: "question", message: questions[0]?.question.split("\n")[0] ?? "Question" } },
    );
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export default function ask(pi: ExtensionAPI): void {
  pi.registerTool<typeof AskParams, AskDetails>({
    name: "ask",
    label: "Ask",
    description: DESCRIPTION,
    promptSnippet: "Ask the user multiple-choice questions about a decision only they can make",
    parameters: AskParams,
    prepareArguments,
    // Only the model asks; codemode scripts can't. One question view at a time.
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      const questions = normalize(params);
      if (!ctx.hasUI) {
        return {
          content: [{ type: "text", text: NO_UI }],
          details: { questions, outcome: { status: "unavailable" } },
          isError: true,
        };
      }
      let outcome = await show(questions, ctx, signal);
      // Submitted with every question left open: nothing was answered.
      if (outcome.status === "answered" && !outcome.answers.some(isAnswered)) outcome = { status: "declined" };
      return { content: [{ type: "text", text: resultText(questions, outcome) }], details: { questions, outcome } };
    },

    renderCall(args, theme) {
      // Arguments stream in, so any part can still be missing.
      const questions = Array.isArray(args?.questions) ? args.questions : [];
      const names = questions.map((q, i) => cleanLine(q?.header) || cleanLine(q?.id) || `Q${i + 1}`).join(", ");
      return new Text(theme.fg("toolTitle", theme.bold("ask ")) + theme.fg("muted", names), 0, 0);
    },

    renderResult(result, _options, theme) {
      const details = result.details as AskDetails | undefined;
      if (!details?.outcome) {
        const [first] = result.content;
        return new Text(first?.type === "text" ? first.text : "", 0, 0);
      }
      const { questions, outcome } = details;
      if (outcome.status !== "answered") {
        const text = { declined: "Declined to answer", interrupted: "Interrupted", unavailable: "No user interface" };
        return new Text(theme.fg("warning", text[outcome.status]), 0, 0);
      }
      const lines = questions.flatMap((q, i) => {
        const a = outcome.answers[i];
        const text = a && isAnswered(a) ? theme.fg("accent", answerText(a)) : theme.fg("warning", "not answered");
        return [theme.fg("muted", q.question), `  ${text}`];
      });
      return new Text(lines.join("\n"), 0, 0);
    },
  });
}
