import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import ask, { DESCRIPTION } from "../index.ts";
import type { AskView } from "../view.ts";

interface Result {
  content: { text: string }[];
  isError?: boolean;
}
interface Tool {
  name: string;
  exposure: string;
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: unknown,
  ): Promise<Result>;
}

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
const extras = { question: "Which extras?", multi: true, options: [{ label: "CI" }, { label: "Docs" }] };

function register(): Tool {
  let tool: Tool | undefined;
  ask({ registerTool: (t: Tool) => (tool = t) } as unknown as ExtensionAPI);
  assert.ok(tool);
  return tool;
}

/** A terminal context whose user is `drive`. */
function terminal(drive: (view: AskView) => void) {
  const tui = { requestRender() {}, terminal: { rows: 40 } } as unknown as TUI;
  const custom = (factory: (...args: unknown[]) => AskView) =>
    new Promise((done) => drive(factory(tui, theme, getKeybindings(), done)));
  return { mode: "tui", hasUI: true, ui: { custom } };
}

describe("the ask tool", () => {
  it("is offered to the model only, with a short description", () => {
    const tool = register();
    assert.equal(tool.name, "ask");
    assert.equal(tool.exposure, "model-only");
    assert.ok(DESCRIPTION.length < 700, `${DESCRIPTION.length} characters are sent with every request`);
  });

  it("returns the answer from the terminal view", async () => {
    const ctx = terminal((view) => {
      for (const key of ["2", "\x1b[A", "\x1b[A", "\r"]) view.handleInput(key);
    });
    const result = await register().execute("1", { questions: [extras] }, undefined, undefined, ctx);
    assert.match(result.content[0]?.text ?? "", /"selected":\["Docs"\]/);
  });

  it("reports a submission with nothing answered as a decline", async () => {
    const ctx = terminal((view) => {
      for (const key of ["\x1b[A", "\r"]) view.handleInput(key);
    });
    const result = await register().execute("1", { questions: [extras] }, undefined, undefined, ctx);
    assert.match(result.content[0]?.text ?? "", /^The user declined to answer/);
  });

  it("closes the view when the turn is aborted", async () => {
    const abort = new AbortController();
    const ctx = terminal(() => abort.abort());
    const result = await register().execute("1", { questions: [extras] }, abort.signal, undefined, ctx);
    assert.match(result.content[0]?.text ?? "", /No answer was given/);
  });

  it("returns at once without a UI, touching none of it", async () => {
    const result = await register().execute("1", { questions: [extras] }, undefined, undefined, {
      mode: "print",
      hasUI: false,
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /^ask is unavailable/);
  });
});
