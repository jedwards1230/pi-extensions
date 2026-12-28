# ask

An `ask` tool for Pi: the model puts one to four multiple-choice questions to you and waits for the
answers. It does roughly what Claude Code's `AskUserQuestion` and Oh My Pi's `ask` do; Pi has no
built-in tool for it.

```text
────────────────────────────────────────────────────────────
 ■ Storage  ■ Extras  □ Name  Review

 Which extras should be included?

 > [x] 1. CI workflow
   [ ] 2. Dockerfile
          Multi-stage build
   [x] 3. Docs site
   [ ] 4. Other (type your own)
   Next →

 ↑↓ move • Enter toggle • ←→ question • Esc decline to answer
────────────────────────────────────────────────────────────
```

## Input

| Field                     | Type             | Meaning                                                                   |
| ------------------------- | ---------------- | ------------------------------------------------------------------------- |
| `questions`               | array, 1 to 4    | Asked together.                                                           |
| `questions[].question`    | string           | The question.                                                             |
| `questions[].options`     | array, 2 to 4    | `{ label, description? }`. Labels are unique within a question.           |
| `questions[].header`      | string, optional | Short name for the question's tab. Default `Q1`, `Q2`, …                  |
| `questions[].id`          | string, optional | Key for the answer. Default `q1`, `q2`, …                                 |
| `questions[].multi`       | boolean          | Several options may be chosen. Default `false`.                           |
| `questions[].recommended` | integer          | 0-based index of the recommended option, which is marked and shown first. |

Every question also gets a free-text "Other" row, so an option the model labels "Other" is dropped.

- **Claude Code:** an `AskUserQuestion` call works as it is: `multiSelect` is read as `multi`, and
  other fields (`preview`) are ignored.
- **Oh My Pi:** this is the `questions` form its `ask` tool had until late 2026 (with limits on the
  number of questions and options). Its current tool declares one `html` string holding a form
  instead, but still accepts a `questions` call, so text that spells out a `questions` call works in
  both. An `html` call does not work here.

## Result

One JSON object per question, so that text you typed can't be mistaken for an option you chose:

```text
User answers:
{"id":"store","question":"Which database?","selected":["SQLite"]}
{"id":"extras","question":"Which extras?","selected":["CI workflow"],"other":"a Makefile"}
{"id":"name","question":"What should it be called?","unanswered":true}
```

Declining (or submitting nothing at all) tells the model that you declined to answer, that this is
neither an answer nor an approval, and not to choose for you. Answers you gave before declining are
not passed on.

## In each mode

| Mode                     | What happens                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Terminal                 | The view above replaces the input box. One question with one choice submits when you choose; several questions end in a review screen.                                                                                                                 |
| RPC (`--mode rpc`)       | One dialog at a time, using Pi's `select` and `input` extension UI requests. A question with several choices repeats its list, with check marks, until "Done". Cancelling a list declines everything; cancelling the text input goes back to the list. |
| Print and JSON (`-p`, …) | Nobody can answer, so it returns an error result at once, telling the model to put the questions in its reply as plain text and end its turn.                                                                                                          |

It waits as long as you take: there is no timeout and no default answer. An RPC client that ignores
dialog requests therefore blocks the turn until it aborts it.

### Keys

| Key                    | Does                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| `↑` `↓`                | Move between options                                                        |
| `Enter`                | Choose; with several choices, toggle. Space toggles too                     |
| `1` to `5`             | Choose or toggle that option                                                |
| `←` `→`, `Tab`         | Previous or next question, and the review                                   |
| `PgUp` `PgDn`          | Scroll a question that doesn't fit the terminal                             |
| `Esc`, `Ctrl+C`        | Decline to answer. While typing: back to the options, dropping the new text |
| `Enter`, `Shift+Enter` | While typing: save, or start a new line                                     |

Moving, choosing, declining, scrolling and typing follow your Pi keybindings (`tui.select.*`,
`tui.input.*`).

## Answers and approval extensions

An answer reaches the session only as this tool's result, never as a user message. Permission
extensions that judge tool calls by what you wrote, such as
[`@czottmann/pi-automode`](https://www.npmjs.com/package/@czottmann/pi-automode), leave tool results
out, so choosing "Yes, delete it" here doesn't authorize the deletion there. Say so in a normal
message instead.

Such an extension also checks the `ask` call itself, like any other tool call. The tool has no side
effects, so it is safe to allow by name (in pi-automode, `"permissions": { "allow": ["ask"] }`).

## What it contacts and stores

Nothing. The questions and answers are part of the Pi session, like any tool call. Escape sequences
and control characters in the model's text are removed before it is shown.

## Settings

None.

## Credits

The terminal view grew out of the `questionnaire.ts` example in
[Pi](https://github.com/earendil-works/pi) (MIT License, Copyright (c) 2026 Earendil Inc.).
