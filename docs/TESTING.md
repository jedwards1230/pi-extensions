# Testing strategy

Extensions run inside someone else's Pi, against Pi APIs that change between releases, and
talk to services we don't control. So the priority is behavior at the two seams: the Pi runtime
(proved with the real, pinned `pi` CLI) and the remote service (proved with a mock that speaks
its wire format). Pure logic gets fast unit tests; nothing hits a real network service.

## Layers

| Layer                         | Type  | CI          | Approach                                                                                                                                                                                                                                           |
| ----------------------------- | ----- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config parsing and validation | unit  | PRs, `main` | `extensions/<name>/test/*.test.ts`: defaults, env-over-settings precedence, every rejection path                                                                                                                                                   |
| Remote service client         | unit  | PRs, `main` | Same files, against an in-process mock server on `127.0.0.1`: success, metadata gaps, HTTP errors, redirects refused, timeouts and aborts, service down                                                                                            |
| Provider / runtime glue       | unit  | PRs, `main` | Drive the extension's Pi-facing objects the way Pi does (e.g. `refreshModels` with a recording `publish`), including Pi's concurrency (superseded calls)                                                                                           |
| End to end in Pi              | smoke | PRs, `main` | `extensions/<name>/test/smoke/*.smoke.ts`: `pi install` this repo into an isolated agent dir, then run the pinned `pi` CLI (`--list-models`, `-p`, offline, settings and `auth.json` config) against the mock and assert on what the mock received |
| Interactive UI                | tmux  | by hand     | `npm run tui:check` drives Pi's real `/model` selector against a mock whose model list changes; see [Interactive `/model`](#interactive-model)                                                                                                     |

The LiteLLM smoke test is the reference for the smoke layer; copy its `pi()` helper (isolated
`HOME` and `PI_CODING_AGENT_DIR`, inherited `PI_*` and `*_API_KEY` stripped).

CI runs on every pull request and on pushes to `main`, not on pushes to other branches
(`.github/workflows/ci.yml`).

## Interactive `/model`

The smoke test covers headless Pi only. `pi -p` and `pi --list-models` never refresh models from
the network, so it can't show that a running Pi picks up a changed model list, that the
`/model` selector lists it, or that picking an entry changes where the next request goes. Check
those in the real UI when you change how the LiteLLM extension discovers, refreshes, or registers
models, and when you bump the pinned Pi version.

### Automated

```bash
npm run tui:check
```

This needs `tmux` and takes a few seconds. It runs the steps below on its own tmux socket, prints
the screen at each one, and ends with a line starting `OK:`. If something it expects doesn't appear
within 30 seconds, it prints the screen it was looking at and exits non-zero.

### By hand

Use two terminals. In the first, start Pi:

```bash
npm run tui        # `npm run tui -- --port <port>` if 4010 is taken
```

That starts the mock on `127.0.0.1:4010`, serving `alpha` and `beta`, installs this repo into a
throwaway `HOME` and agent dir, and opens the pinned `pi` there. Pi inherits only `PATH`, terminal,
and locale variables, so it can't see your keys or your real `~/.pi`. Everything is deleted when
Pi exits.

1. In Pi, send `first prompt`. Pi answers `mock reply`, and the bottom line ends in `alpha`.
2. Type `/model` and press Enter. Pi lists the mock's models, then reports the refresh:

   ```text
   → ✓ alpha [litellm]
       beta [litellm]

     Model Name: alpha

     Model catalogs refreshed.
   ```

3. Press Escape. In the second terminal, add a model:

   ```bash
   curl -X PUT http://127.0.0.1:4010/mock/models -d '["alpha","beta","gamma"]'
   ```

4. Open `/model` again. Opening it is what refreshes the list, so `gamma [litellm]` is there,
   without restarting Pi.
5. Type `gamma`. The arrow moves to it (`→   gamma [litellm]`). Press Enter: Pi prints
   `Model: gamma`, and the bottom line ends in `gamma`.
6. Send `second prompt`, then look at what the mock received:

   ```bash
   curl http://127.0.0.1:4010/mock/requests
   ```

   The last `/v1/chat/completions` request has `"model":"gamma"`; the first one has
   `"model":"alpha"`.

7. Drop a model:

   ```bash
   curl -X PUT http://127.0.0.1:4010/mock/models -d '["alpha","gamma"]'
   ```

   Open `/model` once more: `beta` is gone, and `gamma` still has the check mark. Press Escape.

8. Press Ctrl+D to quit.

Pi downloads `fd` and `ripgrep` from GitHub when they aren't on `PATH`. Neither is needed here, and
the check passes with no network.

## The `ask` view

`extensions/ask/test/view.test.ts` drives the view with the bytes a terminal sends, at several widths
and heights. It can't show how the view sits in Pi's screen or which keys Pi keeps for itself, so when
you change the view or bump Pi, also look at it in the real UI, at about 40 and 100 columns and in a
terminal about 20 rows high:

```bash
pi -e ./extensions/ask/index.ts "Use the ask tool to ask me three sample questions, one of them with multi"
```

Go through choosing, toggling, typing an Other answer, going back, the review, and Esc.

## Explicitly avoid

- Testing implementation details instead of behavior. A refactor that keeps behavior identical
  shouldn't break tests.
- Skipping a layer because the code "looks thin". Thin wrappers around HTTP and Pi's runtime are
  where wire-format and lifecycle bugs hide; the cache-only refresh race was only visible in the
  smoke test.
- Mocking Pi itself in place of the smoke test. Pi's startup sequence (several superseding
  refreshes, cache-only modes, deferred registration) is the behavior under test.
- Real hosts, real keys, or the developer's `~/.pi` in any test. Mocks bind to `127.0.0.1` with
  fake keys.
- Timing assertions tighter than the mechanism guarantees. Assert "bounded by the timeout plus
  margin", not exact durations.
