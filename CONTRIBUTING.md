# Contributing to pi-extensions

Public extensions for the [Pi coding agent](https://pi.dev), one directory per extension. All
changes go through the workflow below.

## Prerequisites

- Node.js ≥ 22.19 (Pi's own minimum) and npm. CI uses Node 22 and 24.
- Optional: `pre-commit` for the repo's git hooks.

The repo ships a devcontainer (`.devcontainer/`) with Node preinstalled.

## Build, test & lint

One root npm package; the Pi packages are pinned `devDependencies`, so `npm ci` also installs
the `pi` CLI the smoke test runs. CI runs, in order:

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm run lint        # biome check (format + lint); `npm run format` fixes
npm test            # unit tests: node --test extensions/*/test/*.test.ts
npm run smoke       # pinned `pi` CLI against a mock service: extensions/*/test/smoke/*.smoke.ts
```

`npm run check` runs the first three. Tests are hermetic: mock servers bind to `127.0.0.1`, and
the smoke test gives every `pi` run its own `HOME` and agent dir, so nothing reads or writes your
real `~/.pi`. Node runs the TypeScript directly (type stripping), so there is no build step;
use only erasable syntax (no `enum`, `namespace`, or parameter properties).

To try your working tree in your own Pi without installing it: `pi -e ./extensions/<name>/index.ts`.

## Documentation

Keep documentation current as part of the change, not as a follow-up:

- An extension's behavior, settings, or network/data access changes → update its `README.md`
  in the same PR.
- A new extension → add it to the table in `README.md`. CI and the Pi manifest pick it up from
  `extensions/*/index.ts` on their own.
- A Pi API lesson → the Gotchas in [AGENTS.md](AGENTS.md).

## Adding an extension

1. Create `extensions/<name>/index.ts` with a default-export factory, and a `README.md` spec.
2. Put unit tests in `extensions/<name>/test/*.test.ts` and, if it touches Pi's runtime (providers,
   models, sessions), a smoke test in `extensions/<name>/test/smoke/*.smoke.ts` that drives the
   real `pi` CLI.
3. No runtime `dependencies`. If one is ever unavoidable, it goes in the root `package.json`
   `dependencies` (Pi installs it for git packages) and needs a note in the PR.

## Before you open a PR

- Run `npm run check && npm run smoke`.
- If you changed how the LiteLLM extension discovers or refreshes models, or bumped Pi, also run
  `npm run tui:check` (needs `tmux`). CI doesn't run it; see
  [docs/TESTING.md](docs/TESTING.md#interactive-model).
- Run `pre-commit run --all-files`, and `actionlint` if you touched `.github/workflows/`.
- Sweep for anything deployment-specific (AGENTS.md invariant 1): `git diff origin/main` should
  contain no real hostnames, IPs, secret references, or personal details.

## Branching & commits

- Branch off `main`; never commit directly to `main`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) prefixes (`feat:`, `fix:`,
  `docs:`, `chore:`, `refactor:`, `test:`, `ci:`, …), scoped to the extension where it applies
  (`fix(litellm): …`).
- No AI attribution: no `Co-Authored-By` trailers for tools and no "Generated with" footers in
  commits or PR bodies.
- Sign your commits where possible (`git commit -S`).
- To update a branch with `main`, merge `main` into it rather than rebasing and force-pushing.
- Keep each PR focused; delete dead code rather than commenting it out.

## Pull requests

- Open the PR against `main`. Write cross-repo references in full (`owner/repo#123`).
- The `main` ruleset requires a PR and all review threads resolved, and blocks force-pushes and
  deletion, with no bypass. The **CI** check is required once it has reported on `main`.
- An automated Claude code review runs on each PR. It is advisory, but address and resolve its
  threads like any other review. It runs from `main`'s copy of the workflow, so a PR that adds or
  changes `.github/workflows/claude-pr-review.yml` is not reviewed by its own change.
- Actions are pinned to a full commit SHA with a `# vX.Y.Z` comment.
- A PR can be merged once CI is green and all review threads are resolved.

## Releases

Releases are opt-in. Before merging, add one of `semver:patch`, `semver:minor`, or
`semver:major` to the PR to cut a release on merge; with no label, merging does not release. A
release is a `vX.Y.Z` tag plus a GitHub Release with AI-written notes
(`.github/workflows/release.yml`, delegating to `jedwards1230/release-workflows`'
`ai-release.yml`). The tag is the version; `package.json` stays at `0.0.0`.

Pick the bump by what a consumer pinned to the previous tag sees: a removed or renamed setting,
env var, or provider id is **major**; a new extension or setting is **minor**; fixes are
**patch**. To release by hand or preview, run the workflow via `workflow_dispatch` (`dry_run`
computes the version and notes without tagging).
