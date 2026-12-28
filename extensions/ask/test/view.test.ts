import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { type AskParams, normalize, type Outcome } from "../questions.ts";
import { AskView } from "../view.ts";

const KEYS = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  esc: "\x1b",
  ctrlC: "\x03",
  tab: "\t",
  shiftTab: "\x1b[Z",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
} as const;

const db = {
  id: "db",
  header: "Storage",
  question: "Which database?",
  recommended: 1,
  options: [
    { label: "Postgres", description: "Needs a server" },
    { label: "SQLite", description: "One file" },
  ],
};
const extras = {
  id: "extras",
  header: "Extras",
  question: "Which extras?",
  multi: true,
  options: [{ label: "CI" }, { label: "Docs" }, { label: "Docker" }],
};

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;

function open(questions: object[], rows = 40) {
  const outcomes: Outcome[] = [];
  const tui = { requestRender() {}, terminal: { rows } } as unknown as TUI;
  const view = new AskView(normalize({ questions } as AskParams), tui, theme, getKeybindings(), (o) =>
    outcomes.push(o),
  );
  view.focused = true;
  const lines = (width = 60) => view.render(width).map(stripTerminalSequences);
  return {
    view,
    outcomes,
    lines,
    screen: (width?: number) => lines(width).join("\n"),
    /** Named keys, or text typed one character at a time. */
    press(...keys: string[]) {
      for (const key of keys) {
        const named = KEYS[key as keyof typeof KEYS];
        for (const data of named ? [named] : key) view.handleInput(data);
      }
    },
  };
}

describe("ask question view", () => {
  it("submits a single question as soon as it is answered", () => {
    const v = open([db]);
    assert.match(v.screen(), /> 1\. SQLite \(recommended\)\n +One file\n +2\. Postgres/);
    assert.doesNotMatch(v.screen(), /Review/);
    assert.ok(!v.view.capturesViewportInput);
    v.press("down", "enter");
    assert.deepEqual(v.outcomes, [{ status: "answered", answers: [{ id: "db", selected: ["Postgres"] }] }]);
  });

  it("answers by number", () => {
    const v = open([db]);
    v.press("7", "x");
    assert.equal(v.outcomes.length, 0);
    v.press("1");
    assert.deepEqual(v.outcomes, [{ status: "answered", answers: [{ id: "db", selected: ["SQLite"] }] }]);
  });

  it("moves between questions, reviews, and submits only from the review", () => {
    const v = open([db, extras]);
    v.press("enter");
    assert.match(v.screen(), /Which extras\?/);
    v.press("tab");
    assert.match(v.screen(), /Review your answers\n\n Storage: SQLite\n Extras: not answered/);
    v.press("left", "left", "down", "enter"); // change the first answer
    assert.match(v.screen(), /Which extras\?/);
    v.press("shiftTab");
    assert.match(v.screen(), /> 2\. Postgres ✓/);
    v.press("right", " ", "3", "right");
    assert.equal(v.outcomes.length, 0);
    assert.match(v.screen(), /Storage: Postgres\n Extras: CI, Docker/);
    v.press("enter");
    assert.deepEqual(v.outcomes, [
      {
        status: "answered",
        answers: [
          { id: "db", selected: ["Postgres"] },
          { id: "extras", selected: ["CI", "Docker"] },
        ],
      },
    ]);
  });

  it("toggles several choices, and only the last row submits", () => {
    const v = open([extras]);
    v.press("enter", "down", "enter", "enter", "down", " ");
    assert.match(v.screen(), /\[x\] 1\. CI\n +\[ \] 2\. Docs\n > \[x\] 3\. Docker/);
    assert.equal(v.outcomes.length, 0);
    v.press("up", "up", "up"); // wraps to Submit
    assert.match(v.screen(), / > Submit/);
    v.press("enter");
    assert.deepEqual(v.outcomes, [{ status: "answered", answers: [{ id: "extras", selected: ["CI", "Docker"] }] }]);
  });

  it("takes free text for one choice, in place of an option", () => {
    const v = open([db, extras]);
    v.press("1", "left", "3", "MySQL 1", "enter"); // digits are text while typing
    v.press("tab", "enter");
    assert.deepEqual(v.outcomes[0], {
      status: "answered",
      answers: [
        { id: "db", selected: [], other: "MySQL 1" },
        { id: "extras", selected: [] },
      ],
    });
  });

  it("adds free text to several choices, and clears it when emptied", () => {
    const v = open([extras]);
    v.press("1", "4", "Makefile", "enter");
    assert.match(v.screen(), /\[x\] 4\. Other \(type your own\)\n +Makefile/);
    v.press("enter", "\x7f".repeat(8), "enter");
    assert.match(v.screen(), /\[ \] 4\. Other/);
    v.press("enter", "Nix", "enter", "down", "enter");
    assert.deepEqual(v.outcomes, [{ status: "answered", answers: [{ id: "extras", selected: ["CI"], other: "Nix" }] }]);
  });

  it("Esc leaves the text field first, then declines", () => {
    const v = open([db]);
    v.press("3", "draft", "esc");
    assert.equal(v.outcomes.length, 0);
    assert.doesNotMatch(v.screen(), /draft/);
    v.press("esc");
    assert.deepEqual(v.outcomes, [{ status: "declined" }]);
  });

  it("declines from the review too, dropping the answers", () => {
    const v = open([db, extras]);
    v.press("enter", "tab", "ctrlC");
    assert.deepEqual(v.outcomes, [{ status: "declined" }]);
  });

  it("fits any width, wrapping long text instead of cutting it", () => {
    const long = "a rather long sentence that explains the tradeoff and goes on for a while, 数据库 included";
    const v = open([
      {
        ...db,
        header: "A very long header indeed",
        question: long,
        options: [{ label: long, description: long }, { label: "B" }],
      },
      extras,
    ]);
    for (const width of [1, 5, 20, 40, 100]) {
      for (const step of ["", "3", "text", "esc", "right", "right", "left", "left"]) {
        if (step) v.press(step);
        for (const line of v.lines(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
      }
    }
    const words = v.screen(40).replace(/\s+/g, " ");
    assert.equal(words.split(long).length - 1, 3);
  });

  it("scrolls in a short terminal, keeping the cursor in view", () => {
    const description = "word ".repeat(60).trim();
    const options = ["A", "B", "C", "D"].map((label) => ({ label, description }));
    const v = open([{ question: "Which?", options }], 20);
    const height = v.lines(40).length;
    assert.ok(height <= 14, `${height} lines`);
    assert.match(v.screen(40), /Which\?\n\n > 1\. A/);
    assert.match(v.screen(40), /↓ \d+ more \(PgDn\)/);
    assert.ok(v.view.capturesViewportInput);
    v.press("down", "down", "down");
    assert.match(v.screen(40), /> 4\. D/);
    assert.match(v.screen(40), /↑ \d+ more \(PgUp\)/);
    for (let i = 0; i < 12; i++) {
      v.press("pageUp");
      v.screen(40);
    }
    assert.match(v.screen(40), /Which\?/);
    v.press("enter"); // the cursor is out of view: bring it back rather than answer blind
    assert.equal(v.outcomes.length, 0);
    assert.match(v.screen(40), /> 4\. D/);
    v.press("enter");
    assert.deepEqual(v.outcomes, [{ status: "answered", answers: [{ id: "q1", selected: ["D"] }] }]);
  });
});
