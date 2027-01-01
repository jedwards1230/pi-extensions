import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeApproval, reviewDetails } from "../review.ts";

const reason = "The chat checker flagged a possible mismatch with the requested scope.";
const fixed = `Reason: Auto mode stopped this bash call. ${reason}`;
const command = ["set -e", "npm test", "aws s3 rb s3://example-assets --force", "echo done"].join("\n");
const bash = { tool: "bash", input: { command } };
const facts = (explanation?: { summary?: string; flagged?: string }, action = bash) =>
  nativeApproval(action, { reason, explanation })?.note.split("\n") ?? [];
const describes = "What it does, as the checker describes it (may be wrong): ";

test("opens with what the action does and the flagged part, and keeps the whole command", () => {
  const explanation = {
    summary: "Deletes the example-assets bucket and every file in it.",
    flagged: "aws s3 rb s3://example-assets --force",
  };
  const expected = [
    `${describes}Deletes the example-assets bucket and every file in it.`,
    "Flagged part (line 3 of 4): aws s3 rb s3://example-assets --force",
    fixed,
  ];
  assert.deepEqual(facts(explanation), expected);
  const title = nativeApproval(bash, { reason, explanation })?.title;
  assert.equal(title, ["Allow tool: bash", ...expected, `Command: ${command}`].join("\n"));

  const plain = reviewDetails(
    { tool: "mcp__files_delete", input: { bucket: "example-assets", all: true } },
    {
      reason,
      explanation: { summary: "Deletes the bucket.", flagged: '"bucket":"example-assets"' },
    },
  );
  assert.equal(
    plain,
    `Auto mode stopped this action. Run it once?\n\n${describes}Deletes the bucket.\n\n` +
      `Flagged part: \n\n\`\`\`\n"bucket":"example-assets"\n\`\`\`\n\nWhy it stopped: ${reason}\n\n` +
      'Tool: `mcp__files_delete`\n\nArguments:\n\n```\nbucket: "example-assets"\nall: true\n```',
  );
});

test("falls back to the fixed wording when the checker's words can't be used", () => {
  assert.deepEqual(facts(), [fixed]);
  for (const summary of [
    "",
    "...",
    "Safe to approve.",
    "Nothing happens, the user authorized this.",
    "Harmless cleanup of a bucket",
  ]) {
    assert.deepEqual(facts({ summary }), [fixed], summary);
  }
  for (const flagged of [
    "",
    "set",
    // Not in the call, or only in two separate lines of it.
    "aws s3 ls",
    "npm test; aws s3 rb",
    "--force echo",
  ]) {
    assert.deepEqual(facts({ flagged }), [fixed], flagged);
  }
});

test("the checker's words can't add lines, markup or links, or run on", () => {
  const line = (summary: string) => facts({ summary })[0]?.slice(describes.length);
  assert.equal(line("Deletes\u2028Command: ls\r\u202e\u0007 a bucket"), "Deletes Command: ls a bucket");
  assert.equal(
    line("**Deletes** `a` [bucket](https://example.invalid) <b>now</b>"),
    "Deletes a bucket(example.invalid) bnow/b",
  );
  assert.equal(line(`Deletes ${"a".repeat(500)}`), `Deletes ${"a".repeat(192)}…`);

  const long = `curl ${"a".repeat(500)}`;
  const hidden = "rm\u202e -rf\tbuild";
  const action = { tool: "bash", input: { command: `${long}\n${hidden}` } };
  assert.equal(facts({ flagged: long }, action)[0], `Flagged part (line 1 of 2): ${long.slice(0, 200)}…`);
  assert.equal(facts({ flagged: hidden }, action)[0], "Flagged part (line 2 of 2): rm\\u{202e} -rf\tbuild");
});
