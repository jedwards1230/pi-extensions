# pi-extensions

@CONTRIBUTING.md

## What this is

**pi-extensions**: public extensions for the [Pi coding agent](https://pi.dev), one directory per
extension (`extensions/<name>/index.ts`), installed as one git Pi package. The root
`package.json` `pi.extensions` glob is the ship list. Extensions run in-process in the user's Pi,
as the user, with their credentials.

| Doc                                | Holds                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [docs/PRD.md](docs/PRD.md)         | Repo-wide goals, non-goals, and rules every extension follows                                          |
| [docs/TESTING.md](docs/TESTING.md) | Test layers, what each proves, and what not to do                                                      |
| `extensions/<name>/README.md`      | That extension's spec: what it does, contacts, stores, and its settings. Read before changing behavior |

## Upstream is the source of truth

Pi's API moves fast. Before relying on one, read the installed package at the pinned version
(`node_modules/@earendil-works/pi-coding-agent/docs/` and `dist/`, `node_modules/@earendil-works/pi-ai/dist/`),
not memory. Source: [`badlogic/pi-mono`](https://github.com/badlogic/pi-mono); docs at
[pi.dev](https://pi.dev). When docs and code disagree, code wins; the published CLI runs
`dist/bundle/`, so confirm surprising behavior there.

## Gotchas

- **Startup refreshes supersede each other, and `--list-models` exits right after.** Pi calls
  `refreshModels({ allowNetwork: false })` once per provider registration plus once more, each
  aborting the previous, and does not wait for a superseded one. Anything published or persisted
  from those calls can be lost. Do startup network work in the async extension factory (Pi
  awaits it) and make the result the provider's initial list; treat `publish({ persist })`
  as best effort. See `extensions/litellm/seed.ts` and `provider.ts`.
- **`pi -p` and `pi --list-models` never refresh from the network.** Only interactive mode
  (startup, `/model`) and RPC mode do; `pi update --models` doesn't load extensions. Anything a
  headless run needs must happen at load time (previous bullet).
- **`pi.getSettings()` throws during the extension factory** ("not initialized"). Config needed at
  registration time is read from `<getAgentDir()>/settings.json` directly.
- **A stored `!command` key reaches extensions unresolved** (and `$VAR` keys are templates). Never
  send or execute one; Pi resolves it itself for chat requests.
- **A `models.json` `providers.<id>` entry overrides an extension provider of the same id**
  (its `baseUrl` wins and its `models` mix in). Consumers migrating from a static setup must
  delete it.
- **`createProvider` can't drop a static model.** It merges saved and fetched lists over its
  `models`, so anything passed there stays listed until Pi restarts. When the service decides what
  exists, keep the list in the extension: change it in `ctx.publish({ update })` and return it from
  `getModels()`. See `extensions/litellm/provider.ts`.
- **Host packages are peers.** `@earendil-works/*` go in `peerDependencies: "*"` and pinned
  `devDependencies`, never `dependencies` (a second copy breaks Pi's module mapping). Bump the
  pinned version by hand and rerun the smoke test.
- **The package `version` stays `0.0.0`.** Releases are git tags; `pi.changelogPath` is `""` so Pi
  does not show a stale changelog.

## Architecture invariants (violations are bugs)

1. **Public and generic.** No hostnames, IPs, secret references, or personal details from any
   real deployment, in code, tests, docs, or commit messages. Examples use `example.com` and
   `localhost`.
2. **An extension contacts only the endpoints its user configured.** No third-party catalogs,
   telemetry, or defaults that point at a real host, except a service's own API host, contacted
   only once the user turns that service on (e.g. by giving its key). Redirects are refused. The one
   exception is a tool whose job is to reach URLs the model picks (`web_fetch`): it refuses
   non-public addresses by default (checked at connect time), follows redirects only within a host,
   honors user domain lists, and sends no credentials.
3. **Secrets never leave the request.** Keys and response bodies are never logged, persisted by
   the extension, or included in errors.
4. **Startup is bounded.** Network work on Pi's startup path has an explicit timeout, honors the
   abort signal, can be disabled, and is skipped when `PI_OFFLINE` is set. A down service never
   blocks or crashes Pi.
5. **No runtime dependencies, no child processes.** Extensions use Node built-ins and the
   host-provided Pi packages only.
6. **Opinions are config.** A value a user might change is a documented setting with a default,
   never a literal. Every setting is listed in the extension's README.
7. **The README matches behavior.** A change to what an extension does, contacts, stores, or reads
   updates its `README.md` in the same PR.

## Where knowledge goes

- Machine-local facts → agent-local memory.
- Working in this repo (gotchas, invariants, Pi API lessons) → this file, CONTRIBUTING.md, `docs/`,
  or the extension's README.
- Anything about a specific deployment → the consuming repo, never here.
