# litellm

A Pi provider for a [LiteLLM](https://docs.litellm.ai/) proxy. It lists exactly the models your
LiteLLM key can use, with context window, output limit, reasoning and vision support, and cost
from LiteLLM's metadata, and keeps that list current. Requests stream through Pi's built-in
OpenAI Chat Completions implementation, or its Anthropic Messages implementation for the models you
choose.

```bash
pi install git:github.com/jedwards1230/pi-extensions@vX.Y.Z
export PI_LITELLM_BASE_URL=https://litellm.example.com/v1
export PI_LITELLM_API_KEY=sk-...        # or run /login and pick LiteLLM
pi --list-models litellm
pi -p --model litellm/<model> "hello"
```

## What it contacts

Only the configured base URL, with the key as a bearer token:

| Request                           | When                                            | Used for                                                                                                                                     |
| --------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET {baseUrl}/models`            | Startup seed, and each Pi model refresh         | The model ids this key may use. LiteLLM expands wildcard routes (`openrouter/*`) into concrete ids; ids still containing `*` are skipped.    |
| `GET {baseUrl}/model/info`        | Same                                            | Metadata for explicitly configured models. Optional: if it fails, models get the fallback limits below.                                      |
| `POST {baseUrl}/chat/completions` | Each turn (openai-completions models)           | Streaming chat, through Pi's OpenAI implementation.                                                                                          |
| `POST {root}/v1/messages`         | Each turn (models routed to anthropic-messages) | Streaming chat through LiteLLM's Anthropic-compatible route; `{root}` is the base URL without a trailing `/v1`. The key goes in `x-api-key`. |

Redirects are refused. Keys and response bodies are never logged or put in error messages. The
extension runs no child processes and has no dependencies beyond Pi.

## How the model list stays current

Pi saves each provider's last fetched list in `~/.pi/agent/models-store.json` and refreshes it
from the network only in interactive mode (at startup and when you open `/model`) and in RPC
mode. `pi -p` and `pi --list-models` only read the saved list.

So the extension also **seeds** the list once per process while Pi loads it: one fetch, capped
at `seedTimeoutMs` (2 s), finished before Pi looks up `--model` or lists models. When it
succeeds, the result **replaces** the saved list for that run, so a model removed from your key
disappears on the next run, headless or not, and Pi saves it as the new last-known list. (The
save is best effort: Pi owns that file, and a run that exits immediately, like `--list-models`,
can end before Pi writes it. The next successful seed saves again.) When the seed fails or times
out (LiteLLM down, slow, no key yet), Pi uses the saved list unchanged. The seed is skipped when
`PI_OFFLINE` is set or `--offline` is passed, and can be turned off with `seed: false` (then
headless runs see whatever the last interactive or RPC refresh saved).

The seed uses a key saved with `/login` if it is a plain key, otherwise the environment variable
(see Authentication for which stored keys count as plain).

Each successful interactive or RPC refresh also **replaces** the list, so a model removed from your
key leaves `/model` at the next refresh, without restarting Pi:

- If LiteLLM is down, answers with an error or something that isn't a model list, or Pi cancels
  the refresh, the current list stays.
- If LiteLLM answers with an empty list, the key has no models, and the list becomes empty.
- If the model you are using is removed, Pi keeps it selected and keeps sending requests to it, so
  LiteLLM decides whether they work. Pick another in `/model`.

On a fresh install with the seed off, the list is empty until the first interactive or RPC
refresh.

## Authentication

The key is resolved in Pi's usual order: a key saved with `/login` (stored in
`~/.pi/agent/auth.json` under the provider id), else the environment variable named by
`apiKeyEnv` (default `PI_LITELLM_API_KEY`). Chat always uses that key; discovery uses it too,
with the exceptions below.

A LiteLLM virtual key's model access is the allowlist: give each Pi install its own key scoped to
the models it should see. `include`/`exclude` below only filter what the key already allows.

Pi resolves some `auth.json` keys itself: `!command` keys (it runs the command) and `$VAR`
templates (`$$` is a literal `$`). Discovery handles them like this:

- **Startup seed:** reads `auth.json` directly, before Pi resolves anything, so it skips any
  stored key that starts with `!` or contains `$`, and uses the env var instead. That includes
  a literal `$` written as `$$`.
- **Interactive and RPC refreshes:** use the key Pi passes in. `$VAR` templates are already
  resolved there, so they work; `!command` keys arrive unresolved and are skipped in favour of
  the env var, because running commands is not this extension's job.

So with a `!command` key and no env var, the list comes only from what Pi has saved, and chat
still works.

## Settings

Set each value as an environment variable, or in a `litellm` object in the global
`~/.pi/agent/settings.json` (`$PI_CODING_AGENT_DIR/settings.json` if set). An environment
variable that is set and non-empty wins over the settings file. Project settings
(`.pi/settings.json`) are not read.

| Setting                | Env var                             | Default                    | Meaning                                                                                                                                                                                   |
| ---------------------- | ----------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`              | `PI_LITELLM_BASE_URL`               | `http://localhost:4000/v1` | LiteLLM's OpenAI-compatible base URL, including `/v1`. http(s) only; no credentials, query, or fragment.                                                                                  |
| `apiKeyEnv`            | `PI_LITELLM_API_KEY_ENV`            | `PI_LITELLM_API_KEY`       | Name of the environment variable holding the key.                                                                                                                                         |
| `providerId`           | `PI_LITELLM_PROVIDER_ID`            | `litellm`                  | Pi provider id: models are `<providerId>/<model>`, and `/login` stores the key under it.                                                                                                  |
| `name`                 | `PI_LITELLM_NAME`                   | `LiteLLM`                  | Display name in `/model` and `/login`.                                                                                                                                                    |
| `include`              | `PI_LITELLM_INCLUDE`                | (all)                      | Regular expression; only matching model ids are listed.                                                                                                                                   |
| `exclude`              | `PI_LITELLM_EXCLUDE`                | (none)                     | Regular expression; matching model ids are hidden. Applied after `include`.                                                                                                               |
| `defaultContextWindow` | `PI_LITELLM_DEFAULT_CONTEXT_WINDOW` | `128000`                   | Context window for models without LiteLLM metadata.                                                                                                                                       |
| `defaultMaxTokens`     | `PI_LITELLM_DEFAULT_MAX_TOKENS`     | `16384`                    | Max output tokens for models without LiteLLM metadata.                                                                                                                                    |
| `seed`                 | `PI_LITELLM_SEED`                   | `true`                     | Fetch the list once at startup (see above). `true`/`false`/`1`/`0`.                                                                                                                       |
| `seedTimeoutMs`        | `PI_LITELLM_SEED_TIMEOUT_MS`        | `2000`                     | Upper bound on the startup fetch.                                                                                                                                                         |
| `fetchTimeoutMs`       | `PI_LITELLM_FETCH_TIMEOUT_MS`       | `15000`                    | Upper bound on every other list fetch (Pi may cancel sooner).                                                                                                                             |
| `api`                  | `PI_LITELLM_API`                    | `openai-completions`       | Chat API for discovered models: `openai-completions` or `anthropic-messages`.                                                                                                             |
| `anthropicModels`      | `PI_LITELLM_ANTHROPIC_MODELS`       | (none)                     | Regular expression; matching model ids use `anthropic-messages` instead, e.g. `^claude-`.                                                                                                 |
| `compat`               | (settings only)                     | `{"supportsStore": false}` | Pi's OpenAI-completions compat flags (the `compat` object in Pi's `docs/models-configuration.md`) applied to every openai-completions model, merged over the default.                     |
| `models`               | (settings only)                     | `{}`                       | Per-model overrides keyed by exact model id: `name`, `api`, `reasoning`, `input` (`["text"]` or `["text","image"]`), `contextWindow`, `maxTokens`, `compat`. Override LiteLLM's metadata. |

Invalid settings fail the extension's load with a message naming the setting, and the provider
is not registered.

Example `~/.pi/agent/settings.json`:

```json
{
  "packages": ["git:github.com/jedwards1230/pi-extensions@vX.Y.Z"],
  "litellm": {
    "baseUrl": "https://litellm.example.com/v1",
    "exclude": "embedding|whisper|tts",
    "anthropicModels": "^claude-",
    "models": {
      "my-local-model": { "reasoning": true, "contextWindow": 32768 }
    }
  }
}
```

### How model fields are derived

| Pi field                        | From LiteLLM `model_info`                                                                                                 | Fallback               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `contextWindow`                 | `max_input_tokens`                                                                                                        | `defaultContextWindow` |
| `maxTokens`                     | `max_output_tokens`, else `max_tokens`                                                                                    | `defaultMaxTokens`     |
| `reasoning`                     | `supports_reasoning === true`                                                                                             | `false`                |
| `input`                         | `["text","image"]` if `supports_vision === true`                                                                          | `["text"]`             |
| `cost` (USD per million tokens) | `input_cost_per_token`, `output_cost_per_token`, `cache_read_input_token_cost`, `cache_creation_input_token_cost` (× 10⁶) | `0`                    |

LiteLLM returns `model_info` only for models listed explicitly in its config; ids expanded from a
wildcard route get the fallbacks, so set them with `models` overrides if they matter.

### Thinking levels

For a model with `reasoning: true`, Pi's thinking level is sent as `reasoning_effort`
(`--thinking high` → `"reasoning_effort": "high"`), which LiteLLM translates per backend. If a
backend rejects it, set `"compat": {"supportsReasoningEffort": false}` for that model under
`models`, or mark the model `"reasoning": false`. Anthropic-routed models use Pi's Anthropic
thinking settings instead.

### Interaction with `models.json`

Pi applies `models.json` provider entries on top of extension providers. A
`providers.<providerId>` entry there (for example, left over from a static setup) wins: its
`baseUrl` replaces the configured one, its `models` are mixed in with the discovered ones, and
`pi -p` can then report a discovered model as unknown and send requests to the old URL (seen
with Pi 1.10.0). Remove the block when switching to this extension.

## Data it stores

None of its own. Pi saves the fetched list (model ids and the metadata above, no keys) in
`models-store.json`, and `/login` saves the key in `auth.json`.
