import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { askWithDialogs, type DialogUI } from "../dialogs.ts";
import { type AskParams, normalize } from "../questions.ts";

const questions = normalize({
  questions: [
    {
      id: "db",
      question: "Which database?",
      options: [{ label: "SQLite", description: "One\nfile" }, { label: "Postgres" }],
    },
    { id: "extras", question: "Which extras?", multi: true, options: [{ label: "CI" }, { label: "Docs" }] },
  ],
} as AskParams);
const [single, multi] = questions.map((q) => [q]) as [typeof questions, typeof questions];

/** A client that replies in order: a string picks the row containing it, or is the typed text. */
function client(...replies: (string | undefined)[]) {
  const shown: { title: string; rows?: string[] }[] = [];
  const ui: DialogUI = {
    async select(title, rows) {
      shown.push({ title, rows });
      const reply = replies.shift();
      return reply === undefined ? undefined : (rows.find((r) => r.includes(reply)) ?? reply);
    },
    async input(title) {
      shown.push({ title });
      return replies.shift();
    },
  };
  return { ui, shown };
}

describe("ask through RPC dialogs", () => {
  it("asks one question at a time", async () => {
    const { ui, shown } = client("SQLite", "CI", "Done");
    assert.deepEqual(await askWithDialogs(questions, ui), {
      status: "answered",
      answers: [
        { id: "db", selected: ["SQLite"] },
        { id: "extras", selected: ["CI"] },
      ],
    });
    assert.equal(shown[0]?.title, "(1/2) Which database?");
    assert.deepEqual(shown[0]?.rows, ["1. SQLite: One file", "2. Postgres", "3. Other (type your own)"]);
    assert.match(shown[1]?.title ?? "", /^\(2\/2\) Which extras\?/);
  });

  it("toggles several choices until Done, with text of the user's own", async () => {
    const { ui, shown } = client("CI", "Docs", "CI", "Other", " a Makefile ", "Done");
    assert.deepEqual(await askWithDialogs(multi, ui), {
      status: "answered",
      answers: [{ id: "extras", selected: ["Docs"], other: "a Makefile" }],
    });
    assert.deepEqual(shown.at(-1)?.rows, [
      "[ ] 1. CI",
      "[x] 2. Docs",
      "[x] 3. Other (type your own): a Makefile",
      "Done (2 chosen)",
    ]);
  });

  it("takes free text, and returns to the options when the text is dismissed or blank", async () => {
    const { ui } = client("Other", undefined, "Other", "  ", "Other", "MySQL");
    assert.deepEqual(await askWithDialogs(single, ui), {
      status: "answered",
      answers: [{ id: "db", selected: [], other: "MySQL" }],
    });
  });

  it("declines everything when any question is dismissed", async () => {
    const { ui } = client("SQLite", undefined);
    assert.deepEqual(await askWithDialogs(questions, ui), { status: "declined" });
  });

  it("never takes an unknown reply for an answer", async () => {
    const { ui } = client("Oracle");
    await assert.rejects(askWithDialogs(single, ui), /isn't one of the options/);
  });

  it("reports an abort as an interruption, not a decline", async () => {
    const abort = new AbortController();
    const ui: DialogUI = {
      select: async () => {
        abort.abort();
        return undefined;
      },
      input: async () => undefined,
    };
    assert.deepEqual(await askWithDialogs(questions, ui, abort.signal), { status: "interrupted" });
  });
});
