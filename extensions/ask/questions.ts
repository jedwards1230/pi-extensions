/**
 * The `ask` tool's data: input schema, normalized questions, and what the model is told.
 * No UI here; view.ts (terminal) and dialogs.ts (RPC) both produce an Outcome from Question[].
 */

import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

export const OTHER_LABEL = "Other (type your own)";

export const AskParams = Type.Object({
  questions: Type.Array(
    Type.Object({
      id: Type.Optional(Type.String({ description: "Key for the answer (default q1, q2, …)" })),
      header: Type.Optional(Type.String({ description: "Short tab label, 12 characters or fewer" })),
      question: Type.String({ minLength: 1 }),
      options: Type.Array(
        Type.Object({
          label: Type.String({ minLength: 1, description: "Short choice, unique in the question" }),
          description: Type.Optional(Type.String({ description: "What choosing it means; tradeoffs" })),
        }),
        { minItems: 2, maxItems: 4 },
      ),
      multi: Type.Optional(Type.Boolean({ description: "Allow several choices" })),
      recommended: Type.Optional(
        Type.Integer({ minimum: 0, description: "0-based index of the option you recommend; shown first" }),
      ),
    }),
    { minItems: 1, maxItems: 4 },
  ),
});
export type AskParams = Static<typeof AskParams>;

export interface Option {
  label: string;
  description?: string;
  recommended: boolean;
}

export interface Question {
  id: string;
  header: string;
  question: string;
  multi: boolean;
  /** In display order: the recommended option first. */
  options: Option[];
}

export interface Answer {
  id: string;
  /** Labels of the chosen options. Empty, with no `other`, when the question was left unanswered. */
  selected: string[];
  /** The user's own text. */
  other?: string;
}

export type Outcome = { status: "answered"; answers: Answer[] } | { status: "declined" } | { status: "interrupted" };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Accept calls written for Claude Code's AskUserQuestion, which says `multiSelect` for `multi`.
 * Pi validates the result against AskParams, so anything else malformed is still reported.
 */
export function prepareArguments(args: unknown): AskParams {
  if (!isRecord(args) || !Array.isArray(args.questions)) return args as AskParams;
  const questions = args.questions.map((q: unknown) => {
    if (!isRecord(q) || !("multiSelect" in q)) return q;
    const { multiSelect, ...rest } = q;
    return { multi: multiSelect, ...rest };
  });
  return { ...args, questions } as AskParams;
}

/** Model text goes to the user's terminal: drop escape sequences and control characters. */
function clean(text: string): string {
  return stripTerminalSequences(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[^\P{Cc}\n]/gu, "")
    .trim();
}
/** `clean`, on one line. Empty for anything but a string: streamed arguments can be incomplete. */
export const cleanLine = (text: unknown) => (typeof text === "string" ? clean(text).replace(/\s+/g, " ") : "");

/** The UI adds its own free-text row, so a model's "Other" would be a second one that takes no text. */
const isOther = (label: string) => /^other(\s*\(.*\)|\s*(\.{3}|…))?$/i.test(label);

/** Questions ready to show. Throws, with a message for the model, on input the schema can't rule out. */
export function normalize(params: AskParams): Question[] {
  const ids = new Set<string>();
  return params.questions.map((q, i) => {
    const id = cleanLine(q.id) || `q${i + 1}`;
    if (ids.has(id)) throw new Error(`Question ids must be unique: "${id}" is used twice.`);
    ids.add(id);
    const question = clean(q.question);
    if (!question) throw new Error(`Question "${id}" has no text.`);

    const labels = new Set<string>();
    const options = q.options.flatMap((o, index): Option[] => {
      const label = cleanLine(o.label);
      if (isOther(label)) return [];
      if (!label) throw new Error(`Question "${id}" has an option with an empty label.`);
      if (labels.has(label)) throw new Error(`Option labels must be unique in question "${id}": "${label}".`);
      labels.add(label);
      return [{ label, description: clean(o.description ?? "") || undefined, recommended: index === q.recommended }];
    });
    options.sort((a, b) => Number(b.recommended) - Number(a.recommended));
    return { id, header: cleanLine(q.header) || `Q${i + 1}`, question, multi: q.multi === true, options };
  });
}

/** The option's label with its recommendation, unless the model already wrote one into the label. */
export function displayLabel(option: Option): string {
  return option.recommended && !/\(recommended\)/i.test(option.label) ? `${option.label} (recommended)` : option.label;
}

export const isAnswered = (a: Answer) => a.selected.length > 0 || a.other !== undefined;

/** One line for people: the chosen labels, then the user's own text. */
export function answerText(a: Answer): string {
  return [...a.selected, ...(a.other === undefined ? [] : [`“${a.other}”`])].join(", ");
}

const DECLINED =
  "The user declined to answer. That is neither an answer nor an approval: don't choose for them or act as if they " +
  "agreed. Continue only with work that doesn't depend on these questions, or ask what they want instead.";

const INTERRUPTED = "The question was interrupted before the user answered. No answer was given.";

export const NO_UI =
  "ask is unavailable: this Pi run has no user interface, so the user has not seen the questions and there is no " +
  "answer. Don't call ask again and don't choose for them. Write the questions and their options as plain text in " +
  "your reply, say which you recommend, and end your turn.";

/** The tool result text for an outcome. One JSON object per question, so free text can't pass for a choice. */
export function resultText(questions: Question[], outcome: Outcome): string {
  if (outcome.status === "declined") return DECLINED;
  if (outcome.status === "interrupted") return INTERRUPTED;
  const lines = outcome.answers.map((a) =>
    JSON.stringify({ id: a.id, question: questions.find((q) => q.id === a.id)?.question, ...answerFields(a) }),
  );
  const unanswered = outcome.answers.some((a) => !isAnswered(a))
    ? "\nThe user left the questions marked unanswered open. Don't assume an answer to them."
    : "";
  return `User answers:\n${lines.join("\n")}${unanswered}`;
}

function answerFields(a: Answer): Record<string, unknown> {
  if (!isAnswered(a)) return { unanswered: true };
  return {
    ...(a.selected.length > 0 ? { selected: a.selected } : {}),
    ...(a.other === undefined ? {} : { other: a.other }),
  };
}
