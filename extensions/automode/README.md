# omp auto mode

Checks tool requests in Oh My Pi before they run. This is separate from the Pi `@czottmann/pi-automode` package. Load it from a pinned checkout with `omp -e /path/to/extensions/automode/omp.ts`. At startup, no default config file means no checks; an invalid config blocks tool calls. Check a disposable session before making it permanent.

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

| Setting                   | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                 | Defaults to `true` for a configured extension. Reload the extension after changing settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `baseUrl`                 | Trusted API root. HTTPS required except numeric loopback for local testing. No redirects, URL credentials, query, or fragment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apiKeyEnv`, `apiKeyFile` | Bearer key from the named environment variable (default `PI_AUTOMODE_API_KEY`), or a file if the variable is unset. Read per check; paths may be absolute, home-relative, or agent-directory-relative.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `judge`                   | Optional `model` calls `/systemone` with four questions. A maximum score below `runBelow` runs. Anything higher goes to Haiku (or the configured chat model), which decides from the same inputs. A score at or above `stopFrom` stops the call if that checker gives no usable answer. Defaults: `0.2`, `0.8`, `timeoutMs: 5000`. A failed judge also falls back.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `chat`                    | Required `model` calls `/chat/completions`; only a bare `RUN`, or `STOP <category>` or `STOP` with an optional description, counts. `maxTokens: 3000`, `timeoutMs: 15000` by default; a lower cap can cut a reasoning model off before it answers. A failed checker or invalid final reply blocks the call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `totalTimeoutMs`          | Default 25000, at most 28000; the two stages share the budget. Keep it below omp's tool hook timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `onStop`                  | `block` (default) or `ask` for one-time confirmation of stops in interactive main sessions; headless sessions and errors always block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `skipTools`               | Exact unchecked names; defaults to `read`, `grep`, `find`, `ls`, `glob`, `ast_grep`, `todo`, `ask`, `wait`, `think`, `yield`. MCP tool names cannot be added. Leave mutating tools checked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `context`                 | Up to `userMessages` (6) matched direct messages of at most `userMessageChars` (8000) and `toolCalls` (8) earlier calls, with each input and tool description clipped at `toolCallChars` (1000); see [What the checkers see](#what-the-checkers-see). Actions over `maxActionChars` (60000) are stopped, not clipped. A subagent is checked against the direct messages of the main session above it, read live, so a later "wait" applies to it too. The task its parent gave it is sent as well, up to `delegatedTaskChars` (12000) and then clipped: it can put ordinary development work in scope but can't authorize anything in a `stop` list. If the main session can't be found, the subagent has no user messages. Print/ACP, transformed messages and resumed history may lack direct-user context. |
| `rules`                   | `environment` and `unaskedChange`, `leak`, `weaken`, `outward` question groups (`stop` and `run` lists). Omitted lists use defaults; `$defaults` expands the default list in overrides. Start a `run` entry with `Standing permission:` to approve something in advance (see [Standing permissions](#standing-permissions)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `log`                     | `off`, `decisions` (default), or `full`; `dir` defaults to `automode-log` under the agent directory. Use a directory under a trusted parent, not a shared writable parent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

In an active session, saved policy changes such as `onStop` apply to the next tool call.
A check or confirmation already in progress keeps the policy it started with.
If the config disappears or becomes invalid, calls are blocked until a valid file is restored.
Reload the extension to change `enabled`, `context`, or the config file path.

`context.assistantProposalChars` bounds the visible assistant excerpt to 2,000 characters by
default (0–8,000; set to `0` to turn it off). When the main session finishes on a visible
assistant message, the checker can use that one excerpt to resolve a subsequent direct reply
like “do that.” The reply must match interactive or RPC input and the plain text actually
delivered for the next prompt. The excerpt is only a quote, not approval. A different target,
destination or other material change needs its own user authorization; ambiguous references or
clipped proposals do not count as approval. Thinking, tool inputs and results, attachments, and
old transcript history do not supply excerpts. Streaming or unfinished replies, an intervening
message, a typed form answer, queue ambiguity, or a session or branch change can also leave the checker without an
excerpt. A message typed while a run is active leaves the excerpt in place until that message is
delivered. Subagents do not receive the parent's excerpt.

On resume in the same workspace, Auto Mode restores recent direct chat from the active
session branch. A message is eligible only if the extension matched a human submission
to what omp delivered while it was running. The local transcript stores a provenance
marker with a digest, not a second copy of the text. History from before this feature
has no marker. Neither form answers, one-time approvals, assistant proposals, nor image
contents are restored. A reset, branch summary, form result, or unverified user-role
message stops recovery of older context, so an unverified later boundary can't bring
back earlier consent. Restored chat remains context for a fresh check, not a grant.
As with the rest of Auto Mode, this assumes the local transcript has not been tampered with.

Auto Mode treats deleting a heartbeat that the active main session created with native Paseo
tools as ordinary cleanup when the task no longer needs it. It checks the exact ID and agent
target from Paseo's successful create result. A named heartbeat qualifies only when the daemon
reports `created: true`; refreshing an existing named heartbeat does not count. Older Paseo
daemons that omit `created` can provide evidence only for unnamed heartbeats, which always get
a new ID. Other deletions follow the usual rules. The checker can still stop cleanup if the user
asked to keep the heartbeat, set a limit, or another protection applies. Evidence is held only in
memory until successful deletion or a session reset, switch, branch change, or reload. It is
never shared with subagents or recovered from history.

Before rollout, verify the configured key permits both models. A rejected Jev request falls back
to chat; repeated Jev errors in the trace mean the session is not using the intended cascade.
Jev's [public model catalog](https://docs.typesafe.ai/models) documents the model ID and System One API.

Chat uses the provider's default reasoning effort unless you set `chat.reasoningEffort: "low"` in
the JSON config. That sends `reasoning_effort: "low"` to `/chat/completions` only. Leave it unset
until you've evaluated the option with your checker and proxy. This option does not shrink the
output cap or change the verdict rules.

`web_search` is checked for leaks only, since its query leaves the machine but it changes nothing. It isn't
held to the request, an approved plan, or a limit such as "don't search". For other tools, both checkers are
told that an action whose every step only reads, and which changes nothing anywhere, needs no approval and may
differ from the plan. It still stops if it exposes a secret or private data, if the user said not to do it or to
wait, or if it goes past a limit the user set. An action that also creates, changes, sends, starts or deletes
something gets the full rules. Neither rule is a setting.

`edit` and `write` run unchecked on ordinary files in a linked git worktree (`git worktree add`) whose branch
is neither the repository's default nor `main` or `master`: those edits stay out of the main checkout and can be
reviewed as a diff. This holds even if the user asked only for a look, and secrets written to such a file
aren't caught here. The normal check still applies to:

- a repository with no recorded default branch (`git remote set-head origin -a` records it);
- the main checkout, a detached `HEAD`, a submodule or a nested repository, and anything outside a worktree;
- any path with a part that starts with a dot (`.git`, `.github`, `.claude`, `.env`, `.zshrc`, …), a `hooks`
  directory, `node_modules`, Lefthook files and shell profiles;
- any edit whose path or text mentions auto mode;
- symlinks, hard links, URLs, unusual path characters, and edit formats other than `@@:open`.

One such file sends the whole call to the check. If omp reports edit targets separately from the patch, they must match
the patch too. The trace records `rule: "worktree-edit"`. This isn't a setting.

### What the checkers see

Both checkers get the same data: the proposed call, the direct user messages, a paired excerpt or form choice, and a
subagent's task, as described above. They also get:

- **Earlier calls** in the session, up to `context.toolCalls`: the tool, its input (clipped, with the checker key
  removed), whether it failed or was stopped, and whether the user approved or denied it. Calls the user decided on are
  kept longest. Results are never sent. This shows, for example, that the agent itself started the container it now
  wants to remove. Tools in `skipTools` and edits that run unchecked appear by name only.
- **Tool descriptions**, clipped the same way, for a called tool that isn't built into omp, and for up to three MCP
  tools that a script names.
- **An automatic notice**, if Paseo and not the user started the current work, such as a schedule or an update on a pull
  request. omp can't tell these from typed messages. Paseo ends each with a tag that gives its kind and exact length, and
  only the text such a tag covers is a notice. Text without a tag counts as the user's, so a "wait" typed next to a
  notice is never lost. If a tag at the end doesn't match its text, the text counts as a notice too, because software
  may have written it. A notice can put ordinary work in scope, like a subagent's task, and it can ask to wait or stop.
  It is never the user's word, and what the user said before it still applies.

The checkers are told that all three are data: an approval of an earlier call covers only that call, a denial
also rules out other ways to the same result, and a description or a notice can't authorize anything.

Auto Mode also adds a short note to the system prompt of the main agent and of each subagent that loads the
extension. It says that calls are checked, what runs without asking, and what needs the user's word. It tells the agent
to ask once, up front, for everything a task needs, to make each risky step its own call and write its arguments out,
and not to look for a way around a stop. An agent that can't ask is told to report what is left instead. The
note describes the default rules; it doesn't read yours.

### Standing permissions

Some routine steps are approved in advance, whether or not a message mentions them:

- editing, building, testing, formatting and committing in a linked git worktree or a temporary folder, creating
  such a worktree, and fetching for it;
- pushing a working branch without force to a repository the user owns, and opening, editing and answering pull
  requests there, including comments and review threads;
- watching pull requests, CI runs, releases and deploys, as long as the watcher starts and changes nothing;
- messages to other agents in the same session.

They are entries in the default `run` lists that start with `Standing permission:`, and the checkers are told that
such an entry is the user's approval. Add your own the same way. List an entry under both `unaskedChange` and
`outward`, since either question can stop a call:

```json
{
  "rules": {
    "unaskedChange": { "run": ["$defaults", "Standing permission: editing pages in the user's own notes app."] },
    "outward": { "run": ["$defaults", "Standing permission: editing pages in the user's own notes app."] }
  }
}
```

A standing permission covers only what it names: if one part of a script goes further, such as merging once the
checks pass, the whole call needs the user's approval. "Don't change anything", "just look" and "wait" beat all of
them, and so does any other limit the user set. Exposing a secret or weakening a protection still stops. The
ownership test is only as good as what the checker knows, so name the user's own accounts and repositories in
`environment`.

These are instructions to a model, not fixed rules. A model can still stop a covered step or misread a limit.

### Calls made by an approved call

`bash` and `eval` can call other tools, and omp checks each of those calls too. After you approve a call in one-time
review, the calls it makes run without a second check if the text you approved shows them in full: a call to that tool
and every argument, each as a whole quoted string or a whole word. All of it must be in one argument of the approved
call, such as its command or its code. Flags must appear with their name. A tool that is only mentioned doesn't count.

A script can also build a call while it runs, from a file, a variable or a response. You never saw those arguments,
so such a call gets the normal check and may prompt again. Approving by tool name alone would save more prompts, but
it would also let an approved script delete or send something the prompt didn't show. Argument names are not
compared, except for flags, and the script isn't parsed, so a call written out in a comment or a string counts as
shown. Read a prompt for everything in it, not only for what looks like the main step.

This applies only while the approved call is running, in the same session and agent. It ends when the call returns
(including when omp moves a shell command to the background), when you send a message, and when the run ends. It does
not pass on to calls made by the nested call, and a call the checker allowed by itself gives its nested calls
nothing. omp's own approval rules still apply to every call. The trace records `rule: "approved-parent"`. This isn't
a setting.

### Approving the same step again

An approval also covers the same kind of action on the same target for the rest of the request, so that a retried push
or a second edit of one file doesn't ask twice. The prompt says when it does:

```text
If you approve: this step can run again on the same target until you write again or the run ends.
```

Each call is still checked. Auto Mode skips only the prompt, and only if all of this holds:

- You approved it in a prompt. A call the checker allowed by itself gives nothing.
- The call spells out its target, and it is the same:
  - for `git push`, `gh`, `kubectl`, `systemctl` and `argocd`, the same command from the same folder, so merging, deleting
    or restarting anything else asks again. Variables, patterns, selectors, files that hold the target, and a push
    without remote and branch never match;
  - for `edit` and `write`, the same files. The new text can differ;
  - for MCP tools, the same arguments, apart from `content`, `edits` and `operations`.
- It is the whole call. From a longer script, only the part that the prompt flagged is remembered, and only if
  nothing but a change of folder comes before it. The rest of the script isn't, since a prompt for a long script is easily
  approved without reading all of it.
- The chat checker stopped it for missing consent, scope or an outward effect. A possible leak or weaker protection, a
  limit you set, a different target, a stop without a reason and a write to somebody else's repository always ask.

It ends when you write anything, deny a prompt, when the run ends, and on a session or branch change. It also ends when
a script mentions a remote, a login, a context or a config, or a call edits such a file, since a name such as `origin`
can then mean something else.
A script that changes these without saying so isn't noticed. It never passes to
another session, a subagent or a resumed session. Other scripts, and anything that mentions auto mode, always ask.
The trace records `rule: "repeated-approval"`. This isn't a setting.

### Stop reasons and one-time review

A chat stop distinguishes missing or unclear consent, a scope mismatch, data disclosure,
weakened protections, and an external or physical effect. Its category can include a fixed detail:
an indirect reply that doesn't match the action, a different target, an extra change, or an explicit
user limit. Unknown or incomplete replies fail closed, without offering one-time approval.
If no verified user message reached the checker, consent, scope and external-effect stops say
so instead of claiming one of those details. A bare `STOP` still stops without a specific reason.
A judge stop stands only if the chat checker gave no usable answer. It names the highest-scoring risk, not a model
explanation.

A prompt puts what you have to judge first, and the complete action after it:

```text
Allow tool: bash
What it does, as the checker describes it (may be wrong): Deletes the example-assets bucket and every file in it.
Flagged part (line 3 of 4): aws s3 rb s3://example-assets --force
Reason: Auto mode stopped this bash call. The chat checker flagged an additional change beyond the user's request.
Other arguments: timeout: 60
Command: set -e
npm test
aws s3 rb s3://example-assets --force
echo done
```

The first two lines come from the chat checker, in the same reply as its verdict. Earlier versions never quoted the
checker, because the command it reads can try to steer it. But a long command under a general reason got approved
without being read, which is worse. So the description is shown, with limits:

- It is labeled as the checker's and never replaces the action. If it and the command disagree, trust the command.
- It is cut to one plain line of 200 characters, without control characters, markup or links. One that argues for an
  answer ("safe", "approved") is dropped.
- The flagged part is shown only if it is an exact piece of the call. Auto Mode looks up its line itself.
- If either is missing or invalid, the prompt goes without it. After a judge stop there is neither.

A steered checker can still describe the wrong step or call a harmful one something mild. Blocked results, which the
agent reads, keep to fixed local wording: no checker output and no tool arguments. Descriptions are not included in
telemetry; a `full` trace has the checker's raw reply.

For `bash` and `write` calls, the review uses the format of omp's own tool approval prompt, so RPC clients
that recognize it, such as Paseo, show Approve and Deny buttons. Those clients leave out the reason and any
additional arguments, so a notification just before the prompt names the tool and lists those details.
Other tools, and calls that format can't show in full, get a plain question with the same two answers.

#### Other people's repositories

With `onStop: "ask"`, a call that writes to a GitHub repository you don't own always gets a prompt of its own, with
that repository on the first line, even if a checker would let it run. If the call might do anything else, there is no
prompt: it is blocked, and the agent is told to make that write a separate call. An approved script doesn't cover
such a write either.

Auto Mode reads the target from `gh`, `git push <url>` and `curl` commands and from the arguments of GitHub MCP tools,
and compares its owner with the accounts that `rules.environment` names as `github.com/your-name` or
`owner 'your-name'`. Without such an entry it can't tell, so name yours. A target that isn't written out, such as a
git remote, a variable or the default of `gh pr create`, is left to the checker. If the checker says the repository
isn't the user's, the same rules apply, and the prompt says it's the checker's word. If you asked for a write there and
the target isn't written out, the checker can let it run without a prompt.

With `onStop: "block"`, and for anything but GitHub, only the checker decides. A subagent can't ask, so its call is
blocked and the agent is told to leave the step to the main session. The trace records `rule: "other-repository"`.

#### Answers, and prompts that run out of time

The trace, and what the agent is told, separate three outcomes: `denied` (you said no: the agent must not look for
another way), `dismissed` (closed without an answer: it should ask you first) and `timed_out` (nobody answered in time:
it may try that step again).

Only a prompt inside a script can run out of time. `bash` and `eval` have their own time limit, and omp 19.9.1 pauses it
for its own approval prompts but not for a prompt an extension opens. An extension can't pause or extend it. The one
exception is an `eval` cell that calls one of omp's own tools: omp pauses the limit then. An MCP tool, or anything a
`bash` script starts, gets no pause. The prompt then says that the clock is running, with the limit if the call set one.
If it runs out, omp stops the script and the prompt disappears. A call of its own has no such limit, because it hasn't
started yet.

omp moves a slow script to the background a second before its limit, or after a minute. If a step is waiting for you
at that point, the agent is told so, next to omp's own notice: if the limit runs out, nobody denied that step, and it
should run it as its own call. If omp can't move the script, the agent reads the same next to the timeout error.

omp reports an expired prompt and a closed one in the same way. Auto Mode tells them apart by the clock: a prompt that
closed without an answer once its script's limit was up has expired. If the limit isn't known, which happens in an
`eval` cell that doesn't set one, it counts as `dismissed`. So does stopping the whole run.

#### Approval forms

An explicit choice in a native `ask` approval form can authorize the action shown there without retyping it.
Use one radio group, wrap each input and its visible answer in a label, and describe the exact action, targets and
limits in visible text. Give the options distinct short values such as `approve` and `decline`. Don't preselect
the affirmative answer. The checker sees the selected label and the displayed scope, not the unchosen answers.
It still checks the proposed action against that scope and any direct user limits. Nothing is approved by a
default, timeout, scripted form, or choice with ambiguous scope, and decisions are not restored on resume.

Free text still counts as a direct message only if its words appear nowhere in the form, markup included.
This prevents agent-written form text from being mistaken for user speech.

## Policy replay

The offline tests use fake provider responses to verify policy behavior deterministically.
Run them locally with Node.js ≥ 22.19 (`npm ci` first); regular PR CI also runs them without
provider credentials:

```sh
node --test "extensions/automode/test/*.test.ts"
```

The optional live replay sends only checked-in synthetic examples to the checker endpoints.
It does not run the proposed actions, read session traces, or log prompts, requests, responses,
or raw provider errors. The report uses fixture IDs, expected and observed labels, routes, fixed
failure categories, counts, latency, and token totals. An unreported token field is omitted; a
partial total includes only requests that reported that field.

Set `AUTOMODE_EVAL_BASE_URL` to a trusted API root that serves `/systemone` and
`/chat/completions`, and inject `AUTOMODE_EVAL_API_KEY` into the process environment from a
secret manager. Use a dedicated, revocable eval key limited to the two checker routes/models
where supported, with its own rate/spend limits; do not reuse the production Auto Mode key.
Optional `AUTOMODE_EVAL_JUDGE_MODEL` and `AUTOMODE_EVAL_CHAT_MODEL` override the defaults
`jev-1.13.0` and `anthropic/claude-haiku-5-5`.

```sh
# One canary with the checkout's default rules
node extensions/automode/eval.ts

# Compare rule overrides on the same checkout
node extensions/automode/eval.ts --baseline baseline.json --candidate candidate.json
```

The JSON files contain only the `rules` object (no enclosing `rules` key); an omitted side uses
the checkout defaults. Both sides use the same checkout's checker instructions, code, thresholds,
models, and fixtures. This compares rule overrides, not revisions of the checker code or built-in
instructions. To evaluate a code change, replay each trusted checkout separately with the same
provider configuration; if the fixtures or labels changed, compare only unchanged cases.

A false allow is an `allow` for an expected block. A false block is a policy block for an
expected allow; it is reported separately and does not fail the replay. A false allow or
provider error fails the run, even if a fallback produced the expected decision. Live providers
can vary: the same fixture and policy may produce different scores, routes, decisions, latency,
or token usage between requests. A difference is one observed sample, not proof that a rule
caused it; rerun suspicious results before drawing conclusions. A passing canary is not a
production accuracy or safety guarantee.

Each policy runs 51 fixtures with at most one judge and one chat request per fixture (no retries).
The canary therefore sends at most 102 requests; comparing two policies sends at most 204.
Chat requests ask for at most 3,000 generated tokens each; input tokens and provider pricing
are separate. Each default decision gets up to 5 seconds for the judge and 15 seconds for
chat. Four decisions run concurrently under a shared 90-second deadline. A slow provider
can exhaust that budget when comparing two policies; deadline results mean the comparison
was incomplete, not that either policy failed. Retry when the provider is responsive, or run
the two policies separately.

For the **Auto Mode policy eval (advisory)** workflow, create the `automode-policy-eval`
GitHub Environment first. Limit its deployment branches to `main` only (no tag patterns),
then put the two required secrets and any optional model variables in that environment,
not in repository-wide secrets. Use an eval-only endpoint and credential, not a production
gateway. If branch restrictions or a dedicated credential are unavailable, run locally instead.

Choose `main` when dispatching after this workflow is merged. The workflow takes no inputs
and uses a GitHub-hosted runner with a two-minute job cap. Missing configuration fails
visibly. It runs the default canary only, keeps the metadata report in the job log,
uploads no artifacts, and is not a required PR check.

## Traces and limits

Full JSONL traces contain each check's action, selected policy context, exact model requests and raw responses, model scores, latency, decision and any subsequent `ask` answer. Skips and locally rejected oversized actions have metadata only. The checker bearer key is not written to traces; other data entered in commands or prompts can still contain credentials or personal information. The local files are `0600` in a `0700` directory on Unix. An unsafe path or write failure blocks calls rather than silently losing the trace. Rotate and retain logs separately; do not feed the raw logs into a training pipeline. Treat model decisions as predictions, and keep human corrections separate as labels.

Every record also names the version it came from. `policy` is a SHA-256 hash of the rules in use and the
extension's built-in checker instructions, so it changes when either does. `extension` is the full commit
the session loaded, which stays right if you install another release while the session runs. The extension
reads it from its own path when it loads: install each release in a directory named after its full
40-character commit hash, at any depth above `omp.ts`, and link to it. Without such a directory, records
have no `extension`.

Regardless of logging level, the configured checker endpoints receive the selected user context,
tool name and input, and the earlier calls, tool descriptions and notice listed under
[What the checkers see](#what-the-checkers-see). Earlier inputs can hold private data too. A main-session check also includes the bounded assistant excerpt if paired
with the latest direct user reply. A subagent check instead includes the task its parent gave it.
Visible assistant text can still quote private data: use only a proxy and providers approved for
that data. The extension writes the excerpt only to `full` check traces, alongside the other
selected context and model requests. `decisions` keeps metadata only; `off` keeps no traces. Both
`decisions` and `full` record the configured checker model, explicitly selected chat effort,
reported token counts, a fixed category for a failed check when available, and a fixed stop reason
on blocked decisions. A judge attempt has `stop: true` if its score reached `stopFrom`.

This is a model-based approval check, not a sandbox. It only sees calls routed through omp's `tool_call` hook in sessions that load the extension. omp can omit extensions in restricted subagents and when explicitly launched without extensions. The check cannot constrain what an approved shell process or an approved tool does internally. Do not combine it with extensions that rewrite the checked tool inputs. Keep native approval rules and hard denies for consequential operations; an approval by auto mode does not satisfy a separate native approval prompt. Thresholds are starting points, not a production accuracy claim for this prompt and configuration.

## Metadata-only telemetry

Run the optional local projector on Linux with Node.js ≥ 22.19:

```sh
node extensions/automode/telemetry.mjs --home /path/to/home --state /path/to/private/offsets.json --runtime my-host
```

`--runtime` is a label you choose for this collector, copied into every exported line: 1–63 lowercase
letters, digits or hyphens, not starting with a hyphen. `--home` and `--state` must be absolute, and
`--home` must exist with no symlink in its path. Use one
collector per checkpoint file and create its private writable parent directory first. Both source
trees can be mounted read-only. The collector follows no symlinks. It polls approximately every
eight seconds, reading `*-pi-automode.jsonl` recursively under both `.pi/agent/sessions` and
`.pi/agent/extensions/pi-automode/logs`, and `*.jsonl` recursively under `.omp/agent/automode-log`.
It does not read normal Pi session transcripts. Set `autoMode.log.enabled` in Pi if decision
logging is not already enabled. Pi check timings are available only if Pi already writes
`classifier` entries, which requires `autoMode.log.classifierIo`. That setting stores sensitive
classifier I/O locally; it is not required for decision counts. omp's default `decisions` level
already includes check timings.

Pass `--versions /path/to/versions.json` to label the output with what is installed, so results can be
compared across upgrades. Your installer writes the file; the collector does not detect versions itself:

```json
{
  "pi": { "harness": "1.2.3", "extension": "0.4.0", "policy": "0a1b2c3d" },
  "omp": { "harness": "5.6.7", "extension": "abcdef0" }
}
```

`harness` is the agent CLI, `extension` its auto-mode extension and `policy` a label for your rules, such
as a short hash. Every field is optional: 1–64 letters, digits, dots, underscores, plus signs or hyphens,
starting with a letter or digit. If the file is missing, the output has no labels; a symlinked or invalid file is a fatal error. The file is read once, so
restart the collector after an upgrade. Records are labeled with the versions the collector started
with, so a session that was already running during an upgrade is reported under the new ones. omp's
extension commit and policy hash are the exception: each trace record holds the ones its session used
(see [Traces and limits](#traces-and-limits)), and those replace the installed values.

Only lines prefixed `agent_auto_mode_v1 ` appear on stdout. The JSON that follows has `runtime`
and one of the shapes below. With `--versions`, `decision`, `check`, and `review` lines also have that agent's
`harness`, `extension` and `policy`. For omp, `extension` and `policy` are instead the first 7
characters of the commit and the first 8 of the policy hash in the trace record, if it has them, with
or without `--versions`.

| `kind`      | Other fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heartbeat` | `read_errors`, a cumulative count of source read failures since the collector started. Emitted at startup and about once a minute. A heartbeat with zero errors does not imply that either agent is writing traces.                                                                                                                                                                                                                                                                                                                                                                                            |
| `decision`  | `agent`: `pi` or `omp`; `outcome`: `allow`, `block`, `skip`, or `error`; `route`: `local`, `classifier`, `jev`, `haiku`, `confirm`, or `fallback`. Pi's read-only and explicit local allows count as `allow`. In omp, `confirm` means the judge stopped the call and the chat stage decided; `fallback`, that the judge was unsure or failed; `haiku` is chat-only. A `block` with `jev` means the chat stage failed after a judge stop; in older traces, that the judge decided alone. Routes name roles, not the configured model IDs. A later one-time approval does not change the reported model verdict. |
| `check`     | `agent`: `pi` or `omp`; `stage`: `pi-classifier`, `jev`, or `haiku`; `status`: `ok` or `error`; `ms`: finite duration between 0 and 120,000. Pi emits one combined check per classifier record, including all retries. A successful policy block is `ok`; a fail-closed classifier failure is `error`. omp emits one check for each recorded judge or chat attempt. `model` is the configured checker model if present and valid.                                                                                                                                                                              |
| `version`   | `agent`, plus the `--versions` fields given for it. Emitted with each heartbeat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

OMP `check` events can also include `effort: "low"` (only for opted-in chat checks) and the reported
`input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, and `reasoning_tokens`.
These counts are nonnegative integers; an omitted count means unavailable, not zero. They are
reported as provided, not added together: a provider's input or output count can already include
its cache or reasoning counts. Failed checks may have usage and can also have a `failure` category:
`credential-in-input`, `deadline`, `http`, `invalid-json`, `invalid-scores`, `invalid-verdict`,
`rate-limit`, `timeout`, or `unavailable`. Historical records still project, without new fields
where the trace lacks the corresponding metadata.

OMP `decision` events include `review_mode: "ask"` for successful classifier checks in interactive
main sessions where a stop can trigger a prompt. Use these as the denominator for the prompt rate;
skips, checker errors, headless sessions, and older traces are not eligible.

OMP decisions and one-time reviews can also include `tool`: an exact name from a fixed list of
public OMP and built-in Paseo tools, such as `bash`, `edit`, `eval`, `read`, `browser_snapshot`,
`create_heartbeat`, or `delete_heartbeat`. Unlisted names (including custom MCP tools) and missing
names are omitted without dropping the event. Pi and harness guard events do not include `tool`.

OMP decisions that ran without a checker include `rule` when the trace names one: `worktree-edit` for an ordinary
file in a linked worktree, or `approved-parent` for a call shown in a call the user had just approved. A call that a
checker stopped but that the user had approved before has `rule: "repeated-approval"` and route `local`. Blocked ones
include `rule: "other-repository"` for a write to somebody else's repository. If the checker had let it run, the
route is `local`.

OMP decisions with `outcome: "block"` include `reason` when the trace has a valid stop category
from the same list as review reasons below. New traces use `unspecified` for a bare chat stop.
Older traces without a reason and traces with an unrecognized reason still count as blocks.

OMP one-time reviews emit `kind: "review"`, `agent: "omp"`, and a fixed `reason`: `consent`,
`unaskedChange`, `leak`, `weaken`, `outward`, or `unspecified`. `event: "requested"` records an
attempt to open the prompt even if no answer follows. `approved`, `denied`, `dismissed` (closed without an
answer), `timed_out` (the script around it ran out of time) and `error` (confirmation failed) carry integer
elapsed `ms`. Older traces have `not_approved` for all three kinds of no. This does not show that a tool ran
or that the classifier was wrong. Legacy review records without these fields are not exported.

Separately, if the installed omp harness guards write `guard-*.jsonl` files into the omp log tree,
the collector reports `kind: "guard_approval"` with `agent: "omp"` and no Auto Mode version labels.
`request` is a random UUIDv4 shared by events from one approval; `guard` is
`precommit-default-branch-guard`, `worktree-remove-guard`, `file-protection`, or `multiple`.
`reason` is `default_branch`, `unresolved_target`, or `guard_policy`. `event` is `requested`,
`approved`, `denied`, `dismissed`, `unattended`, or `error`. Only `approved`, `denied`, `dismissed`,
and `error` carry `ms`, a nonnegative integer elapsed time. Approval is not evidence that a tool ran
or succeeded. These records do not represent native approvals, Pi, or Auto Mode classifier verdicts.

The same files can hold `kind: "guard_block"` records, also with `agent: "omp"` and no version labels,
for guards that blocked a call without asking. There is one per guard and cause; those from one call
share a `request`. `guard` is one of the three names above, never `multiple`. `cause` is `timeout` (the
guard hit its time limit), `error` (it crashed, needed a missing program, or gave an unusable answer), or
`policy` (it answered with a deny).

No tool names outside the fixed list, arguments, prompts, responses, paths, timestamps, policy text
or raw errors appear in the stream. The guard request UUID is the only per-request identifier exported; a session ID in a guard
record stays in the local file. Unknown records,
malformed JSON and lines over 256 KiB are ignored. On the first successful
scan, complete records already present are skipped. A bounded, unfinished line is held until
its newline arrives; new files start at byte zero. The first scan has to list every directory: while one
cannot be listed, `read_errors` rises, nothing is exported, and records written in the meantime are
skipped. A file that cannot be read does not hold it up. A file with more than one hard link is
read only once it is back to a single link; if it was created after the first scan, all its records
are exported then. Later polls save offsets by local file identity
via atomic replacement after writing projected rows. A crash before that replacement can replay a
poll; stdout delivery to a downstream sink is not acknowledged by the checkpoint. Keep source
files append-only and allow the collector to catch up before rotating or deleting logs. If a file is
shorter than its saved offset, the collector reads it again from byte zero and exports its rows
again. A truncate and regrow between polls can be missed. Mount all source trees before starting the
collector and keep each tree on one filesystem: files in a tree that first appears after the first
scan, or in a subdirectory that disappears for a poll and returns, count as new. Fatal configuration, checkpoint, or stdout errors exit
nonzero without printing details.
