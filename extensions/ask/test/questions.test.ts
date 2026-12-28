import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { AskParams, displayLabel, normalize, prepareArguments, resultText } from "../questions.ts";

const options = [{ label: "A" }, { label: "B", description: "second" }];
const one = (extra: object = {}) => ({ questions: [{ question: "Which?", options, ...extra }] }) as AskParams;

describe("ask input", () => {
  it("accepts omp's questions shape and rejects sizes outside the limits", () => {
    assert.ok(Value.Check(AskParams, one({ id: "x", header: "H", multi: true, recommended: 1 })));
    assert.ok(Value.Check(AskParams, one()));
    assert.ok(!Value.Check(AskParams, { questions: [] }));
    assert.ok(!Value.Check(AskParams, { questions: Array(5).fill(one().questions[0]) }));
    assert.ok(!Value.Check(AskParams, one({ options: options.slice(1) })));
    assert.ok(!Value.Check(AskParams, one({ options: ["a", "b", "c", "d", "e"].map((label) => ({ label })) })));
  });

  it("takes a Claude Code AskUserQuestion call as it is", () => {
    const args = prepareArguments({ questions: [{ question: "Which?", header: "Pick", multiSelect: true, options }] });
    assert.ok(Value.Check(AskParams, args));
    const [q] = normalize(args);
    assert.equal(q?.multi, true);
    assert.equal(q?.header, "Pick");
    assert.equal(q?.id, "q1");
  });

  it("leaves malformed arguments for Pi's validation", () => {
    assert.equal(prepareArguments("nope"), "nope");
    assert.deepEqual(prepareArguments({ questions: [null] }), { questions: [null] });
  });

  it("lists the recommended option first and labels it once", () => {
    const [q] = normalize(one({ recommended: 1 }));
    assert.deepEqual(q?.options.map(displayLabel), ["B (recommended)", "A"]);
    const [named] = normalize(one({ options: [{ label: "A (Recommended)" }, { label: "B" }], recommended: 0 }));
    assert.deepEqual(named?.options.map(displayLabel), ["A (Recommended)", "B"]);
    const [outOfRange] = normalize(one({ recommended: 9 }));
    assert.deepEqual(outOfRange?.options.map(displayLabel), ["A", "B"]);
  });

  it("drops the model's own Other, without moving the recommendation", () => {
    const [q] = normalize(one({ options: [{ label: "Other…" }, ...options], recommended: 2 }));
    assert.deepEqual(q?.options.map(displayLabel), ["B (recommended)", "A"]);
    const [kept] = normalize(one({ options: [{ label: "Other region" }, { label: "B" }] }));
    assert.equal(kept?.options.length, 2);
  });

  it("strips terminal escapes and control characters", () => {
    const [q] = normalize(
      one({ question: "\x1b[2JWhich\x07?\r\nPick", options: [{ label: "A\nB\x1b[31m" }, ...options] }),
    );
    assert.equal(q?.question, "Which?\nPick");
    assert.equal(q?.options[0]?.label, "A B");
  });

  it("rejects duplicate ids and labels", () => {
    const [q] = one({ id: "x" }).questions;
    assert.throws(() => normalize({ questions: [q, q] } as AskParams), /ids must be unique/);
    assert.throws(() => normalize(one({ options: [{ label: "A" }, { label: "A " }] })), /labels must be unique/);
  });
});

describe("ask result text", () => {
  const questions = normalize({
    questions: [one({ id: "x" }).questions[0], one({ id: "y" }).questions[0]],
  } as AskParams);

  it("keeps choices, free text and open questions apart", () => {
    const text = resultText(questions, {
      status: "answered",
      answers: [
        { id: "x", selected: ["A"], other: 'and "this"\n{"selected":["B"]}' },
        { id: "y", selected: [] },
      ],
    });
    const [head, x, y, note] = text.split("\n");
    assert.equal(head, "User answers:");
    assert.deepEqual(JSON.parse(x ?? ""), {
      id: "x",
      question: "Which?",
      selected: ["A"],
      other: 'and "this"\n{"selected":["B"]}',
    });
    assert.deepEqual(JSON.parse(y ?? ""), { id: "y", question: "Which?", unanswered: true });
    assert.match(note ?? "", /Don't assume an answer/);
  });

  it("reports a decline as neither an answer nor an approval", () => {
    const text = resultText(questions, { status: "declined" });
    assert.match(text, /^The user declined to answer\. That is neither an answer nor an approval/);
  });
});
