# Product Requirements

## Purpose

pi-extensions is a small, public set of extensions for the [Pi coding agent](https://pi.dev) that
fill gaps in Pi's built-in behavior, written to be safe to run inside anyone's Pi. It exists
because the available third-party packages for these gaps tend to enable risky behavior by
default (mutating tools, contacting third-party catalogs, shelling out for secrets, rewriting
user config, unbounded startup network calls) or grow far beyond the gap they fill.

Each extension is small, single-purpose, dependency-free, and configurable, and is verified
against a pinned Pi release before it ships.

## Users

- **People running Pi interactively** (TUI), who install the package once and configure it in
  `~/.pi/agent/settings.json` or `/login`.
- **Headless and embedded Pi** (`pi -p`, RPC mode, containers), configured entirely through
  environment variables and pre-seeded files, with no interactive step.
- **Maintainers of Pi installs** (config management, container images), who pin a release tag and
  need stable settings names across patch and minor releases.

## Requirements

1. **Install as one git Pi package**, pinned by tag. Every extension is loadable on its own
   through Pi's package filter.
2. **Safe by default.** An extension contacts only endpoints the user configured, never
   follows redirects, never logs or persists secrets or response bodies, and never runs child
   processes. A tool that exists to read URLs the model chooses (`web_fetch`) is the one
   exception to the first two, and is fenced instead: no private addresses by default, same-host
   redirects only, user domain lists, no credentials sent.
3. **Never degrade Pi.** Startup work is bounded by a timeout, cancellable, skippable by setting,
   and skipped offline (`PI_OFFLINE` / `--offline`). A failing or unreachable dependency leaves Pi
   working with the last known state.
4. **Headless parity.** What works in the TUI works in `pi -p` and `--list-models`.
5. **Configurable up front.** Every behavior a user might change is a setting, available as an
   environment variable and, where Pi allows, in the global settings file. Env wins. Each
   extension's README documents every setting and its default.
6. **No runtime dependencies** beyond the packages Pi provides to extensions.
7. **Tested against real Pi.** Each release passes unit tests and a smoke test that installs the
   package into the pinned `pi` CLI and exercises it end to end.

## Non-goals

- Packages for npm or the Pi gallery (git tags only, for now).
- Features that mutate remote services (admin APIs, key management) or expose new agent tools
  that do so.
- Deployment-specific configuration; consumers keep that in their own repos.
- Supporting Pi versions older than the pinned one.

## Open questions

- Whether to also publish to npm once there is more than one extension or an outside consumer.
- How far back Pi compatibility should be tested (currently: the pinned version only).
