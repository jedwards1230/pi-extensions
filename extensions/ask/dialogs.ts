/**
 * `ask` without a terminal: one Pi dialog at a time, for RPC clients, where `ctx.ui.custom()` does
 * nothing. Every dialog can be dismissed, and dismissing any of the option lists declines the lot.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type Answer, displayLabel, OTHER_LABEL, type Outcome, type Question } from "./questions.ts";

export type DialogUI = Pick<ExtensionUIContext, "select" | "input">;

const oneLine = (text: string) => text.replace(/\s+/g, " ");

export async function askWithDialogs(questions: Question[], ui: DialogUI, signal?: AbortSignal): Promise<Outcome> {
  const answers: Answer[] = [];
  for (const [i, q] of questions.entries()) {
    const title = questions.length > 1 ? `(${i + 1}/${questions.length}) ${q.question}` : q.question;
    const answer = await askOne(q, title, ui, signal);
    if (signal?.aborted) return { status: "interrupted" };
    if (!answer) return { status: "declined" };
    answers.push(answer);
  }
  return { status: "answered", answers };
}

/** The answer, or undefined when the user dismissed the option list. */
async function askOne(q: Question, title: string, ui: DialogUI, signal?: AbortSignal): Promise<Answer | undefined> {
  const picked = new Set<number>();
  let other: string | undefined;
  for (;;) {
    // Rows are numbered, so each is unique and maps back to one option.
    const box = (on: boolean) => (q.multi ? (on ? "[x] " : "[ ] ") : "");
    const rows = q.options.map((o, n) => {
      const description = o.description ? `: ${oneLine(o.description)}` : "";
      return `${box(picked.has(n))}${n + 1}. ${displayLabel(o)}${description}`;
    });
    const otherText = other === undefined ? "" : `: ${oneLine(other)}`;
    const otherRow = `${box(other !== undefined)}${rows.length + 1}. ${OTHER_LABEL}${otherText}`;
    const doneRow = `Done (${picked.size + (other === undefined ? 0 : 1)} chosen)`;

    const choice = await ui.select(
      q.multi ? `${title}\n(choose any number, then Done)` : title,
      [...rows, otherRow, ...(q.multi ? [doneRow] : [])],
      { signal },
    );
    if (choice === undefined) return undefined;

    if (q.multi && choice === doneRow) return answerOf(q, picked, other);
    if (choice === otherRow) {
      const typed = await ui.input(title, "Type your answer", { signal });
      if (signal?.aborted) return undefined;
      // Dismissed: back to the options, unchanged. Blank: no text of their own.
      if (typed !== undefined) other = typed.trim() || undefined;
      if (!q.multi && other !== undefined) return answerOf(q, picked, other);
      continue;
    }
    const n = rows.indexOf(choice);
    if (n < 0) throw new Error("The client replied with something that isn't one of the options. No answer was given.");
    if (!q.multi) return answerOf(q, new Set([n]), undefined);
    if (!picked.delete(n)) picked.add(n);
  }
}

/** The answer for a set of chosen option indices, in display order. */
export function answerOf(q: Question, picked: ReadonlySet<number>, other: string | undefined): Answer {
  const selected = q.options.filter((_, n) => picked.has(n)).map((o) => o.label);
  return { id: q.id, selected, ...(other === undefined ? {} : { other }) };
}
