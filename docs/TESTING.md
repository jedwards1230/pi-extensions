# Testing strategy

Extensions run inside someone else's Pi, against Pi APIs that change between releases, and
talk to services we don't control. So the priority is behavior at the two seams: the Pi runtime
(proved with the real, pinned `pi` CLI) and the remote service (proved with a mock that speaks
its wire format). Pure logic gets fast unit tests; nothing hits a real network service.

## Layers

| Layer                         | Type  | CI         | Approach                                                                                                                                                                                                                                           |
| ----------------------------- | ----- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config parsing and validation | unit  | every push | `extensions/<name>/test/*.test.ts`: defaults, env-over-settings precedence, every rejection path                                                                                                                                                   |
| Remote service client         | unit  | every push | Same files, against an in-process mock server on `127.0.0.1`: success, metadata gaps, HTTP errors, redirects refused, timeouts and aborts, service down                                                                                            |
| Provider / runtime glue       | unit  | every push | Drive the extension's Pi-facing objects the way Pi does (e.g. `refreshModels` with a recording `publish`), including Pi's concurrency (superseded calls)                                                                                           |
| End to end in Pi              | smoke | every push | `extensions/<name>/test/smoke/*.smoke.ts`: `pi install` this repo into an isolated agent dir, then run the pinned `pi` CLI (`--list-models`, `-p`, offline, settings and `auth.json` config) against the mock and assert on what the mock received |

Smoke tests give every `pi` run its own `HOME` and `PI_CODING_AGENT_DIR` and strip inherited
`PI_*` and `*_API_KEY` variables, so the developer's real Pi config never leaks in or out.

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
