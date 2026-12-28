/**
 * The terminal question view: one screen per question, then a review screen when there are several.
 * It takes the place of Pi's input box until the user submits or declines.
 *
 * Grew out of Pi's `questionnaire.ts` example (https://github.com/earendil-works/pi, MIT License,
 * Copyright (c) 2026 Earendil Inc.).
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Editor,
  type Focusable,
  type Keybinding,
  type KeybindingsManager,
  type KeyId,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { answerOf } from "./dialogs.ts";
import {
  type Answer,
  answerText,
  displayLabel,
  isAnswered,
  OTHER_LABEL,
  type Outcome,
  type Question,
} from "./questions.ts";

/** Rows left for Pi's own footer and status lines below the view. */
const RESERVED_ROWS = 6;
const MIN_ROWS = 10;
const MAX_HEADER_WIDTH = 16;

const KEY_NAMES: Record<string, string> = {
  up: "↑",
  down: "↓",
  enter: "Enter",
  "shift+enter": "Shift+Enter",
  escape: "Esc",
  pageUp: "PgUp",
  pageDown: "PgDn",
};

interface State {
  /** Row under the cursor: the options, then "Other", then (multi only) the done row. */
  cursor: number;
  picked: Set<number>;
  other?: string;
}

/** Body lines, and the range the user is acting on, which stays in view. */
interface Body {
  lines: string[];
  active: [start: number, end: number];
}

export class AskView implements Component, Focusable {
  private readonly questions: Question[];
  private readonly states: State[];
  private readonly tui: Pick<TUI, "requestRender" | "terminal">;
  private readonly theme: Theme;
  private readonly keys: KeybindingsManager;
  private readonly done: (outcome: Outcome) => void;
  private readonly editor: Editor;
  /** Index into `questions`; `questions.length` is the review screen. */
  private screen = 0;
  private typing = false;
  private scroll = 0;
  /** Whether the next render scrolls to the active lines. Off after PgUp/PgDn. */
  private follow = true;
  private pageRows = 1;
  private overflows = false;
  private hasFocus = false;

  constructor(
    questions: Question[],
    tui: TUI,
    theme: Theme,
    keys: KeybindingsManager,
    done: (outcome: Outcome) => void,
  ) {
    this.questions = questions;
    this.states = questions.map(() => ({ cursor: 0, picked: new Set() }));
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.done = done;
    this.editor = new Editor(tui, {
      borderColor: (s) => theme.fg("accent", s),
      selectList: {
        selectedPrefix: (s) => theme.fg("accent", s),
        selectedText: (s) => theme.fg("accent", s),
        description: (s) => theme.fg("muted", s),
        scrollInfo: (s) => theme.fg("dim", s),
        noMatch: (s) => theme.fg("warning", s),
      },
    });
    this.editor.onSubmit = (text) => this.saveOther(text);
  }

  get focused(): boolean {
    return this.hasFocus;
  }
  set focused(value: boolean) {
    this.hasFocus = value;
    this.editor.focused = value && this.typing;
  }

  /** Fullscreen Pi scrolls the transcript on PgUp/PgDn unless the focused component asks for them. */
  get capturesViewportInput(): boolean {
    return this.overflows;
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  // --- Input ---

  handleInput(data: string): void {
    this.act(data);
    this.tui.requestRender();
  }

  private act(data: string): void {
    const pressed = (id: Keybinding) => this.keys.matches(data, id);
    if (this.typing) {
      if (pressed("tui.select.cancel")) this.setTyping(false);
      else this.editor.handleInput(data);
    } else if (pressed("tui.select.cancel")) {
      this.done({ status: "declined" });
    } else if (pressed("tui.select.pageUp")) {
      this.page(-1);
    } else if (pressed("tui.select.pageDown")) {
      this.page(1);
    } else if (!this.follow && pressed("tui.select.confirm")) {
      this.follow = true; // Paged away: bring the cursor back into view before taking what's under it.
    } else {
      this.follow = true;
      const several = this.questions.length > 1;
      if (several && (pressed("tui.input.tab") || matchesKey(data, "right"))) this.goTo(this.screen + 1);
      else if (several && (matchesKey(data, "shift+tab") || matchesKey(data, "left"))) this.goTo(this.screen - 1);
      else this.actOnRows(data, pressed);
    }
  }

  private actOnRows(data: string, pressed: (id: Keybinding) => boolean): void {
    const q = this.questions[this.screen];
    const state = this.states[this.screen];
    if (!q || !state) {
      if (pressed("tui.select.confirm")) this.submit();
      return;
    }
    const rows = q.options.length + (q.multi ? 2 : 1);
    // Number keys take the option (or "Other") with that number.
    const numbered = Array.from({ length: q.options.length + 1 }, (_, n) => n).find((n) =>
      matchesKey(data, String(n + 1) as KeyId),
    );
    if (pressed("tui.select.up")) state.cursor = (state.cursor + rows - 1) % rows;
    else if (pressed("tui.select.down")) state.cursor = (state.cursor + 1) % rows;
    else if (pressed("tui.select.confirm") || (q.multi && matchesKey(data, "space"))) this.activate(q, state);
    else if (numbered !== undefined) {
      state.cursor = numbered;
      this.activate(q, state);
    }
  }

  /** Take the row under the cursor. */
  private activate(q: Question, state: State): void {
    const row = state.cursor;
    if (row === q.options.length) {
      this.setTyping(true);
    } else if (row > q.options.length) {
      this.next();
    } else if (q.multi) {
      if (!state.picked.delete(row)) state.picked.add(row);
    } else {
      state.picked = new Set([row]);
      state.other = undefined;
      this.next();
    }
  }

  private setTyping(on: boolean): void {
    this.typing = on;
    this.editor.setText(on ? (this.states[this.screen]?.other ?? "") : "");
    this.editor.focused = on && this.hasFocus;
  }

  private saveOther(text: string): void {
    const q = this.questions[this.screen];
    const state = this.states[this.screen];
    this.setTyping(false);
    if (!q || !state) return;
    state.other = text.trim() || undefined;
    if (q.multi || state.other === undefined) return;
    state.picked.clear();
    this.next();
  }

  private next(): void {
    if (this.questions.length === 1) this.submit();
    else this.goTo(this.screen + 1);
  }

  private goTo(screen: number): void {
    this.screen = Math.max(0, Math.min(this.questions.length, screen));
    this.scroll = 0;
  }

  private page(direction: 1 | -1): void {
    this.scroll += direction * this.pageRows;
    this.follow = false;
  }

  private answers(): Answer[] {
    return this.questions.map((q, i) => answerOf(q, this.states[i]?.picked ?? new Set(), this.states[i]?.other));
  }

  private submit(): void {
    this.done({ status: "answered", answers: this.answers() });
  }

  // --- Rendering ---

  render(width: number): string[] {
    const w = Math.max(1, width);
    const border = this.theme.fg("accent", "─".repeat(w));
    const head = [border, ...(this.questions.length > 1 ? this.tabs(w) : []), ""];
    const foot = ["", ...this.indent(" ", this.theme.fg("dim", this.help()), w), border];
    const q = this.questions[this.screen];
    const state = this.states[this.screen];
    const body = q && state ? this.questionBody(q, state, w) : this.reviewBody(w);
    const room = Math.max(MIN_ROWS, this.tui.terminal.rows - RESERVED_ROWS) - head.length - foot.length;
    return [...head, ...this.window(body, Math.max(3, room)), ...foot].map((line) => truncateToWidth(line, w));
  }

  /** The part of the body that fits in `rows`, keeping the active lines in view. */
  private window({ lines, active: [start, end] }: Body, rows: number): string[] {
    this.overflows = lines.length > rows;
    if (!this.overflows) {
      this.scroll = 0;
      return lines;
    }
    const inner = rows - 2; // a "more" line above and below
    this.pageRows = Math.max(1, inner - 1);
    if (this.follow) {
      // The first option brings the question above it along, when both fit.
      const first = this.states[this.screen]?.cursor === 0 && start < inner;
      if (end > this.scroll + inner) this.scroll = end - inner;
      // While typing, the text cursor is at the end of the active lines; otherwise their start matters more.
      if (first) this.scroll = 0;
      else if (start < this.scroll && !this.typing) this.scroll = start;
    }
    this.scroll = Math.max(0, Math.min(lines.length - inner, this.scroll));
    const below = lines.length - inner - this.scroll;
    const more = (n: number, arrow: string, id: Keybinding) =>
      n > 0 ? this.theme.fg("dim", ` ${arrow} ${n} more (${this.keyName(id)})`) : "";
    return [
      more(this.scroll, "↑", "tui.select.pageUp"),
      ...lines.slice(this.scroll, this.scroll + inner),
      more(below, "↓", "tui.select.pageDown"),
    ];
  }

  private questionBody(q: Question, state: State, w: number): Body {
    const { theme } = this;
    const lines = [...this.indent(" ", theme.fg("text", theme.bold(q.question)), w), ""];
    let active: Body["active"] = [0, 0];
    const row = (index: number, chosen: boolean, label: string, description?: string) => {
      const start = lines.length;
      const current = index === state.cursor;
      const box = q.multi && index <= q.options.length ? (chosen ? "[x] " : "[ ] ") : "";
      const number = index <= q.options.length ? `${index + 1}. ` : "";
      const mark = chosen && !q.multi ? theme.fg("success", " ✓") : "";
      const prefix = `${current ? " > " : "   "}${box}${number}`;
      const color = current ? "accent" : "text";
      lines.push(...this.indent(theme.fg(color, prefix), theme.fg(color, label) + mark, w));
      if (description) lines.push(...this.indent(" ".repeat(prefix.length), theme.fg("muted", description), w));
      if (current) active = [start, lines.length];
    };

    q.options.forEach((o, i) => {
      row(i, state.picked.has(i), displayLabel(o), o.description);
    });
    row(q.options.length, state.other !== undefined, OTHER_LABEL, this.typing ? undefined : state.other);
    if (this.typing) {
      const start = lines.length;
      lines.push(...this.editor.render(Math.max(1, w - 2)).map((line) => ` ${line}`));
      active = [start, lines.length];
    }
    if (q.multi) row(q.options.length + 1, false, this.questions.length > 1 ? "Next →" : "Submit");
    return { lines, active };
  }

  private reviewBody(w: number): Body {
    const { theme } = this;
    const lines = [...this.indent(" ", theme.fg("text", theme.bold("Review your answers")), w), ""];
    for (const [i, a] of this.answers().entries()) {
      const answered = isAnswered(a);
      const text = answered ? theme.fg("text", answerText(a)) : theme.fg("warning", "not answered");
      lines.push(...this.indent(" ", theme.fg("muted", `${this.questions[i]?.header}: `) + text, w));
    }
    lines.push("");
    const start = lines.length;
    lines.push(...this.indent(theme.fg("accent", " > "), theme.fg("accent", "Submit"), w));
    return { lines, active: [start, lines.length] };
  }

  /** The question tabs, wrapped between tabs rather than inside one. */
  private tabs(w: number): string[] {
    const { theme } = this;
    const answers = this.answers();
    const labels = [
      ...this.questions.map((q, i) => {
        const answered = answers[i] !== undefined && isAnswered(answers[i]);
        return { text: `${answered ? "■" : "□"} ${truncateToWidth(q.header, MAX_HEADER_WIDTH, "…")}`, answered };
      }),
      { text: "Review", answered: false },
    ];
    const lines: string[] = [];
    let line = "";
    for (const [i, { text, answered }] of labels.entries()) {
      const padded = ` ${text} `;
      const tab =
        i === this.screen
          ? theme.bg("selectedBg", theme.fg("text", padded))
          : theme.fg(answered ? "success" : "muted", padded);
      if (line && visibleWidth(line) + visibleWidth(tab) > w) {
        lines.push(line);
        line = "";
      }
      line += tab;
    }
    return [...lines, line];
  }

  private help(): string {
    const confirm = this.keyName("tui.select.confirm");
    const cancel = this.keyName("tui.select.cancel");
    if (this.typing) {
      return `${this.keyName("tui.input.submit")} save • ${this.keyName("tui.input.newLine")} new line • ${cancel} back`;
    }
    const q = this.questions[this.screen];
    if (!q) return `${confirm} submit • ← back • ${cancel} decline to answer`;
    const move = `${this.keyName("tui.select.up")}${this.keyName("tui.select.down")} move`;
    const screens = this.questions.length > 1 ? " • ←→ question" : "";
    return `${move} • ${confirm} ${q.multi ? "toggle" : "choose"}${screens} • ${cancel} decline to answer`;
  }

  private keyName(id: Keybinding): string {
    const key = this.keys.getKeys(id)[0] ?? "unbound";
    return KEY_NAMES[key] ?? key;
  }

  /** `text` wrapped after `prefix`, continuation lines aligned under the text. */
  private indent(prefix: string, text: string, w: number): string[] {
    const size = visibleWidth(prefix);
    if (size >= w) return wrapTextWithAnsi(prefix + text, w);
    return wrapTextWithAnsi(text, w - size).map((line, i) => (i === 0 ? prefix : " ".repeat(size)) + line);
  }
}
