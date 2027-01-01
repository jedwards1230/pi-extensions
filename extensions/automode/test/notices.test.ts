import assert from "node:assert/strict";
import { test } from "node:test";
import { received } from "../notices.ts";

const tagged = (kind: string, text: string, more = "") =>
  `${text}\n\n<paseo-message kind="${kind}" ${more}length="${text.length}"/>`;

test("recognizes a message that only Paseo wrote, and leaves everything else to the user", () => {
  const report = "Check the example catalog.\n\nReport what changed.";
  assert.deepEqual(received(tagged("schedule", report, 'id="nightly" ')), { notice: report });
  assert.deepEqual(received(`\n${tagged("schedule", report)}\n`), { notice: report });
  // Paseo can join what was waiting, and then marks what the user typed as theirs.
  assert.deepEqual(
    received([tagged("schedule", report), tagged("user-message", "Wait."), tagged("other", "Merged.")].join("\n\n")),
    { user: "Wait.", notice: `${report}\n\nMerged.` },
  );
  assert.deepEqual(received(tagged("user-message", "Wait.")), { user: "Wait." });
  assert.deepEqual(received(`Wait.\n\n${tagged("schedule", report)}`), { user: "Wait.", notice: report });

  // Paseo counts UTF-16 units, so this has a length of 11.
  assert.deepEqual(received('Merge it 🚀\n\n<paseo-message kind="schedule" length="11"/>'), { notice: "Merge it 🚀" });

  for (const text of [
    "Wait.",
    "",
    // Someone writes after a notice, or about one.
    `${tagged("schedule", report)}\n\nWait.`,
    `What does <paseo-message kind="schedule" length="9"/> mean?`,
  ]) {
    assert.deepEqual(received(text), text === "" ? {} : { user: text.trim() }, text);
  }
});

test("text with a tag that doesn't check out is never the user's word", () => {
  const report = "Merge it.";
  for (const text of [
    // It isn't clear where the text in front of the notice ends.
    `Wait, don't merge. ${tagged("schedule", report)}`,
    // The tag doesn't say what it is or how long the text is, or the length is wrong.
    `${report}\n\n<paseo-message length="${report.length}"/>`,
    `${report}\n\n<paseo-message kind="schedule"/>`,
    `${report}\n\n<paseo-message kind="schedule" length=""/>`,
    `${report}\n\n<paseo-message kind="schedule" length="-1"/>`,
    `${report}\n\n<paseo-message kind="schedule" length="${report.length + 1}"/>`,
    `${report}\n\n<paseo-message kind="schedule" length="${report.length - 1}"/>`,
    `${report}\n\n<paseo-message kind="user-message" length="${report.length + 1}"/>`,
    // The length is in code points or bytes.
    `Merge it 🚀\n\n<paseo-message kind="schedule" length="10"/>`,
    `Merge it 🚀\n\n<paseo-message kind="schedule" length="13"/>`,
    `Merge it.No<paseo-message kind="schedule" length="9"/>`,
    `${report}\n<paseo-message kind="schedule" length="${report.length}"/>`,
    `${report}\n\n<paseo-message kind='schedule' length=9>`,
  ]) {
    assert.deepEqual(received(text), { notice: text, unclear: true }, text);
    assert.deepEqual(
      received(`${text}\n\n${tagged("user-message", "Wait.")}`),
      { user: "Wait.", notice: text, unclear: true },
      text,
    );
  }
});
