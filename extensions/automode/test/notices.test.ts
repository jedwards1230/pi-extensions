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

  for (const text of [
    "Wait.",
    "",
    // Someone quotes a notice, or writes right in front of one, so it isn't clear where their text ends.
    `Wait, don't merge. ${tagged("schedule", report)}`,
    `${tagged("schedule", report)}\n\nWait.`,
    // The tag doesn't say what it is or how long the text is, or the length is wrong.
    `${report}\n\n<paseo-message length="${report.length}"/>`,
    `${report}\n\n<paseo-message kind="schedule"/>`,
    `${report}\n\n<paseo-message kind="schedule" length=""/>`,
    `${report}\n\n<paseo-message kind="schedule" length="-1"/>`,
    `${report}\n\n<paseo-message kind="schedule" length="${report.length + 1}"/>`,
    `${report}\n\n<paseo-message kind="schedule" length="${report.length - 1}"/>`,
    `Merge it.No<paseo-message kind="schedule" length="9"/>`,
    `${report}\n<paseo-message kind="schedule" length="${report.length}"/>`,
    `What does <paseo-message kind="schedule" length="9"/> mean?`,
  ]) {
    assert.deepEqual(received(text), text === "" ? {} : { user: text.trim() }, text);
  }
});
