# omp auto mode

Checks tool requests in Oh My Pi before they run. This is separate from the Pi `@czottmann/pi-automode` package. Load it from a pinned checkout with `omp -e /path/to/extensions/automode/omp.ts`. No config file means no checks; an invalid config blocks tool calls. Check a disposable session before making it permanent.

Create `automode.json` in the omp agent directory (normally `~/.omp/agent`), or set `PI_AUTOMODE_CONFIG` to an alternate absolute or agent-directory-relative path. Example:

```json
{
  "baseUrl": "https://llm.example.com/v1",
  "apiKeyEnv": "PI_AUTOMODE_API_KEY",
  "judge": { "model": "jev-1.13.0", "runBelow": 0.2, "stopFrom": 0.8 },
  "chat": { "model": "anthropic/claude-haiku-5-5" },
  "onStop": "block",
  "log": { "level": "full" }
}
```

| Setting                   | Behavior                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                 | Defaults to `true` for a configured extension. Reload the extension after changing settings.                                                                                                                                                                                                                                                                                                    |
| `baseUrl`                 | Trusted API root. HTTPS required except numeric loopback for local testing. No redirects, URL credentials, query, or fragment.                                                                                                                                                                                                                                                                  |
| `apiKeyEnv`, `apiKeyFile` | Bearer key from the named environment variable (default `PI_AUTOMODE_API_KEY`), or a file if the variable is unset. Read per check; paths may be absolute, home-relative, or agent-directory-relative.                                                                                                                                                                                          |
| `judge`                   | Optional `model` calls `/systemone` with four questions. Maximum score below `runBelow` runs; at or above `stopFrom` stops; otherwise Haiku (or the configured chat model) decides. Defaults: `0.2`, `0.8`, `timeoutMs: 5000`. A failed judge also falls back.                                                                                                                                  |
| `chat`                    | Required `model` calls `/chat/completions`; only a complete `RUN` or `STOP` reply counts. `maxTokens: 1024`, `timeoutMs: 10000` by default. A failed checker or invalid final reply blocks the call.                                                                                                                                                                                            |
| `totalTimeoutMs`          | Default 25000, at most 28000; the two stages share the budget. Keep it below omp's tool hook timeout.                                                                                                                                                                                                                                                                                           |
| `onStop`                  | `block` (default) or `ask` for one-time confirmation of model stops in interactive main sessions; headless sessions and errors always block.                                                                                                                                                                                                                                                    |
| `skipTools`               | Exact unchecked names; defaults to `read`, `grep`, `find`, `ls`, `glob`, `ast_grep`, `todo`, `ask`, `wait`, `think`, `yield`. MCP tool names cannot be added. Leave mutating tools checked.                                                                                                                                                                                                     |
| `context`                 | Up to `userMessages` (6) matched direct messages of at most `userMessageChars` (8000) and `toolCalls` (8) prior tool outcomes, with names capped at `toolCallChars` (1000). Actions over `maxActionChars` (60000) are stopped, not clipped. Child sessions don't use their assignments as user authorization. Print/ACP, transformed messages and resumed history may lack direct-user context. |
| `rules`                   | `environment` and `unaskedChange`, `leak`, `weaken`, `outward` question groups (`stop` and `run` lists). Omitted lists use defaults; `$defaults` expands the default list in overrides.                                                                                                                                                                                                         |
| `log`                     | `off`, `decisions` (default), or `full`; `dir` defaults to `automode-log` under the agent directory. Use a directory under a trusted parent, not a shared writable parent.                                                                                                                                                                                                                      |

Before rollout, verify the configured key permits both models. A rejected Jev request falls back
to chat; repeated Jev errors in the trace mean the session is not using the intended cascade.
Jev's [public model catalog](https://docs.typesafe.ai/models) documents the model ID and System One API.

## Traces and limits

Full JSONL traces contain each check's action, selected policy context, exact model requests and raw responses, model scores, latency, decision and any subsequent `ask` answer. Skips and locally rejected oversized actions have metadata only. The checker bearer key is not written to traces; other data entered in commands or prompts can still contain credentials or personal information. The local files are `0600` in a `0700` directory on Unix. An unsafe path or write failure blocks calls rather than silently losing the trace. Rotate and retain logs separately; do not feed the raw logs into a training pipeline. Treat model decisions as predictions, and keep human corrections separate as labels.

Both logging modes send the selected user context, tool name and input to the configured classifier. Use only a proxy and providers approved for that data. Full logging changes local retention, not what the classifier sees.

This is a model-based approval check, not a sandbox. It only sees calls routed through omp's `tool_call` hook in sessions that load the extension. omp can omit extensions in restricted subagents and when explicitly launched without extensions. The check cannot constrain what an approved shell process or an approved tool does internally. Do not combine it with extensions that rewrite the checked tool inputs. Keep native approval rules and hard denies for consequential operations; an approval by auto mode does not satisfy a separate native approval prompt. Thresholds are starting points, not a production accuracy claim for this prompt and configuration.
