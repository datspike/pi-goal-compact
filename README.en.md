[Русская версия](README.md)

# pi-goal-compact

A [Pi](https://github.com/badlogic/pi-mono) extension for long-running agent work. It carries the work toward a goal across many context windows and compacts context without losing what the owner actually asked for.

One extension replaces two earlier ones: [pi-codex-goal](https://github.com/datspike/pi-codex-goal) (long-running goals) and [context-compaction](https://github.com/datspike/context-compaction) (context window and compaction summaries). Sessions started with them open and continue as they are.

> **Status.** The extension works and is tested, but it is not published to npm. Version `0.0.0`, installed from a local checkout. The cache-preserving append compaction ships in the main branch: it is off by default, turns on for the current window with `/context append on`, and falls back to a standard summary with a visible reason whenever it cannot apply.

## Why

A long agent run outlives a single context window. Compaction replaces history with a summary. After a few compactions the agent is working from a summary of a summary: the owner's original words are no longer in the window. The work does not stop; it drifts. The goal gets closed when the counters add up, not when the requested result exists.

Tracking a goal and compacting context serve one purpose: finishing the work that was agreed on. That is why this is a single extension. Two separate parts used to negotiate what the model sees at the start of a new window. Now one place decides.

## What the owner gets

**The agreement in every window.** When setting a goal, the agent records an agreement in three parts: what the owner wants, what the agent decides on its own without confirmation, and when the work is done. After every compaction the agreement sits at the start of the window right after the summary, so the model sees it, not only its own retelling. Until the next compaction the start of the window does not change: it holds the agreement revision as of compaction. A new revision arrives in the `amend_goal` result and closing arrives as a note in the `update_goal` result, both at the end of the window. Changing the start of the window would reset the provider cache for the whole history after the summary. A different goal set after compaction moves to the start of the window at once.

**"Decided by me" as a separate list.** Assumptions and choices the agent made without the owner do not dissolve into the goal text. Only the owner can confirm or reject an item.

**Closing with a question.** The first attempt to close a goal returns the agreement to the agent. It has to answer in its own words how the work meets each of the owner's requirements. Counters and green checks confirm bookkeeping, not the result. Before retrying, the agent is asked to compare exact values in the finished text with primary sources and check whether the recipient can use the delivered materials. The agent performs the check: the extension does not read or judge the output files. The agent passes its verification text straight to `update_goal`, so closing usually takes two calls.

**What remains after compaction.** The extension asks the model to hand over the current state rather than extend a running log. The target is 10,000–12,000 characters for the whole summary, including file hints. For a split turn, the history and turn prefix share this budget. This is a guideline: the extension neither truncates long answers nor pads short ones.

The model is asked to preserve the owner's words about the goal verbatim, the status of each decision (accepted, open, rejected), every related object (merge requests, branches, environments), the source of each step and exact paths. The goal's own control instructions stay out of the summary. Messages that arrive during compaction, such as subagent notifications, do not cancel it: they stay in the window right after the summary.

**Work without extra nudging.** While a goal is active and the agent is idle, the extension continues the work with a hidden message. When the agent tries to end its turn with the goal still open, the message asks it to check the work against "Done when": continue with an unmet item, or close the goal with a verification. It accounts time and tokens, pauses the goal on Esc, and survives provider errors, context overflow, restarts and `/reload`. When the agent is waiting for the owner's answer, there are no continuations. In one-shot modes (`-p` and `--mode json`), Pi sends the initial prompt first. Normal goal continuation applies after that turn.

In a native subagent fork, the parent's Goal remains history: it neither starts a turn nor controls the child's completion. The child can create its own Goal, which survives restarts and `/reload`. Interactive forks keep their previous continuation behavior.

**Honest completion.** The goal does not close while the plan has a live item — `planned`, `active` or `blocked`: the agent gets a refusal listing those items and keeps working. A blocker does not switch the whole goal off: it explains itself in `result` (what was tried and which resource is missing) and shows up in `get_goal`, while continuation stops only when no available step remains without the owner. A closed item names its observation in `result` or `evidence`, an open item never disappears from the plan: it is removed through `cancelled` with a reason. Decision — [0026](docs/adr/0026-chestnoe-zakrytie-i-zarabotannoe-prepyatstvie.md).

**Lean protocol.** Without a goal the model sees a single goal tool, `create_goal`. The others appear once a goal is set and leave at the next window boundary after it closes: removing them at once would reset the cache. Smooth work needs no service calls on the way: coherent chat text counts as a report, the plan and the report for the same milestone go into one `update_goal_work`, and every goal tool response carries the fresh plan revision. Language remarks about a report arrive in the response as `languageNotes` and block nothing.

**A controlled window.** Context window modes: an economy mode by default, an enlarged window for one compaction or for the whole conversation. The footer shows how full the window is, the compaction threshold and the goal state.

## Installation

Requires Pi 1.5 and Node.js 22.19 or newer.

```sh
git clone <repository URL> pi-goal-compact
cd pi-goal-compact
npm install --omit=dev
pi install "$PWD"
```

`pi install "$PWD"` enables the package for all projects. To enable it for only one project, run `pi install -l /absolute/path/to/pi-goal-compact` from that project instead. This writes to `.pi/settings.json` and only takes effect in a trusted project.

Choose one installation scope. If Pi says `Tool "get_goal" conflicts with …` and shows two paths to `pi-goal-compact`, the same package was registered twice. `pi list` shows installs from settings: remove the extra entry with `pi remove <source>` for a global install, or run `pi remove -l <source>` inside the project for a project install. If the extra copy was added manually, take it out of the `extensions` list, the `-e` arguments, or the directory it is discovered from; there is no need to delete the checkout. Then restart Pi. If both copies already have duplicate protection, only the one Pi loads first is active; do not use this to select a version for a project.

If `pi-codex-goal` and `context-compaction` are installed, remove them from Pi's `settings.json` first. Next to the new extension they duplicate tools and commands. To roll back, restore the two old entries and remove the new one.

## Usage

Tell the agent you want to set a goal and describe the result. Before calling `create_goal`, the agent asks in one batch about everything that changes scope, design or acceptance and is not settled yet. If you asked it to work without questions, it does not ask and records its assumptions under "decided by me" instead.

For an **outcome** goal, state the result and how to verify it. For **research**, state the question and boundaries; the agent picks the tests and delivers a comparison and recommendation. In `research`, the agent works as your engineering coauthor: it resolves working decisions using memory and past sessions and chooses another useful path after a failure. An active research goal does not open `ask_user`; if no authorized steps remain, the agent explains the blocker in chat. Pausing or closing restores normal availability of `ask_user`.

The agreement retains any required result and any stated minimum effort. A minimum is not a deadline and does not block completion. When it can be estimated, Pi shows the approximate remainder at the stopping boundary and in status (`/gs`, `get_goal(view="status")`). Pauses and gaps between processes do not count, but hidden waits inside commands may be included. Asking to see a goal prompt returns a draft without starting the work.

From there the agent works on its own. It reports progress briefly in chat; a separate `report_goal_progress` call is needed when it waits for an answer, hits a blocker or verifies the result. It also records decisions and deferred issues, and closes the goal only after checking against the agreement. The goal document lives in `.pi/goal-compact/<goalId>/GOAL.md` inside the project. It is regenerated from the goal data and is read-only.

### Commands

| Command | What it does |
|---|---|
| `/gs` | Short goal status |
| `/gw` | Work overview: plan, next step, link to the goal document |
| `/gp` | Pause the active goal |
| `/gr` | Resume a paused goal without a new model request |
| `/gc` | Clear the current goal |
| `/context [status\|append on\|append off\|economy\|long-once\|long-chat\|off]` | Show or change the context window mode |
| `/context twin [on\|off\|status\|show]` | Control background memory and read the last summary |

### Model tools

Without a goal the model is offered only `create_goal`; `checkpoint_compact_continue` is available when its feature flag is enabled.

| Tool | Purpose |
|---|---|
| `create_goal` | Set a goal with an agreement and a "decided by me" list |
| `get_goal` | Read the full goal, status or history. For an active goal without a hold, the full view adds a [reminder to check the original request](docs/adr/0034-sverka-pri-chtenii-tseli.md) in the `resumeGuidance` field of the JSON text |
| `update_goal_work` | Update the work plan and, if needed, publish the report for the same milestone |
| `report_goal_progress` | Publish a report: waiting for an answer, blocker, verification |
| `record_goal_note` | Record a decision, a "decided by me" item or a deferred issue |
| `amend_goal` | Extend the agreement after an owner message |
| `resume_goal` | Resume a paused goal on the owner's word |
| `update_goal` | Close the goal with a verification text |
| `checkpoint_compact_continue` | Save a checkpoint, compact context and continue the same task |

When you add an instruction while the agent is busy, it authorizes an amendment only once Pi shows the message to the agent. Creating or amending a goal before delivery does not consume your queued reply. Until delivery it does not release a pending question either. An RPC message rejected by Pi neither authorizes an amendment nor resumes the goal. If Pi already had a queue when the extension loaded, only a distinguishable final direct reply can be recovered. For a queued command, Pi shows the expanded prompt or skill. If the template changed after Pi loaded it and the text no longer matches, repeat your instruction as plain text once the queue drains.

An authorized Capri MCP command arrives as `steer`: it joins a busy turn or starts a new one when idle. It is an owner instruction to the agent in that session. Recall can display it as a separate Capri message: Goal receives one-time confirmation from Recall on delivery. Text, a history entry or a message from another Pi cannot grant that authority. Even if the branch or agreement has changed, the agent decides how to act: adjust the plan, amend the agreement or replace the goal on explicit request. No second confirmation is needed. Delivery alone does not resume a paused goal or answer `ask_user`.

### Switch models after compaction

`/model-next` opens a model picker for the next successful compaction. `/model-next-now` does it right away: it breaks the current turn at a step boundary, compacts the context and continues the same work on the new model without a message from you; a running tool finishes first. The short names `/mn` and `/mnn` are equivalent to them. Both work with or without a goal: no argument opens search, an exact `provider/model` selects directly, and a partial name opens search with that text. Autocomplete and an optional `--thinking medium` (or another supported level) are available.

`/model-next status` shows a pending transfer; `/model-next cancel` cancels it, and `/mn` accepts the same arguments. Once model application is in progress, wait for its result before cancelling. Pending transfers survive `/reload` and restarts; navigating to another branch or session, or manually choosing a model, cancels them.

If the turn finished on its own, compaction follows it at once and the continuation adds no extra message.

If compaction fails or you cancel it, the transfer stays queued and is applied by the next successful compaction: running `/compact` again is enough. Until then work continues on the previous model. A failed summary request has up to two retries. If the output limit cuts the summary short, the extension uses one of them to request a shorter rewrite and raises the limit within the reserved budget when possible. Partial text is never saved. A warning reports each retry and its cause. A turn that starts during manual compaction, for example from a subagent notification, waits for it to finish: after successful compaction it goes to the new model with the compacted window; after failure it continues on the previous model; if the owner cancels compaction, the waiting turn is not sent.

If compaction is saved but the new model cannot be applied or the compacted context does not fit it, the transfer stops and reports why: cancel it or select the model again. Until it is resolved, turns are not sent, and every stopped turn names the reason and both commands. Smaller-window capacity is checked using an estimate of the summary, recent tail, system instructions and tools, not the provider's exact tokenizer. System instructions and the recent tail remain in the new model's input; cache transfer is not promised.

If threshold compaction fails twice in a row during an active goal, the extension stops the run and pauses the goal. The pause reason includes the last failure. Check `/context status`, switch models if necessary, run `/compact`, then resume with `/gr` after success. Cancellation, manual attempts and retries within one request do not count as separate failures. A saved summary resets the count; a regular model response does not.

If the provider rejects an active goal request with a policy check (for example `cyber_policy` or a suspected cybersecurity risk), the goal pauses with the refusal reason. The extension makes one attempt to replace the window through regular compaction: first it uses a ready twin summary for the same goal, and otherwise produces a summary with `contextCompaction.backupSummaryModel`. The model that refused does not make the summary, and the active model stays unchanged. After the summary is saved and the goal document is synchronized, the pause is lifted and the same goal takes its next work step by itself. If the summary fails, the summary model is unavailable or the ready memory does not fit, the goal stays paused without an automatic retry; a repeated refusal on the summary model also leaves the pause.

When Pi truncates long `bash` output, the standard summary can still include result lines from Node.js, pytest or unittest. The summarizer sees them just after the start of the same log. A `codemode` response can combine several commands, so the extension only completes a cut at the boundary without skipping text before the figures. One test run does not establish that the whole command succeeded.

These excerpts share a limit of 2048 characters per request, starting with the latest checks. If the estimated request would not fit, Pi sends the standard request without excerpts. No extra model call is made. Append mode and background summaries are unchanged.

### Window modes

- `economy` — the default: a window of at most 272 thousand tokens; Pi starts compacting at about 256 thousand.
- `long-once` — up to 372 thousand until the next successful compaction, then back to `economy`.
- `long-chat` — up to 600 thousand for the whole conversation.
- `off` — the model registry window without the extension's cap.

Long modes require a Pi registry entry and a verified window larger than `economy`. An exact `compactCapabilities` entry can increase the registry window. Without a registry entry it applies only to summaries. Pricing does not determine capacity. Long modes leave 4,096 tokens plus the model output maximum (capped at 16,000 when `outputLimitEnforced: true`) inside the summary window. For example, a 600,000 window with a 128,000 output maximum and no verified output cap gives `long-chat` a working window of 467,904 and a threshold of 451,904. The prepared request is checked again against the actual output budget. `/context status` shows the working and summary windows separately. Summaries can use the verified route capacity even in `economy`. Requests above a pricing threshold may cost more. The extension does not edit `models.json`.

### Append compaction for the current window

`/context append on` enables continuing the last working request to produce the summary; `/context append off` turns it off. The choice lasts until `/new`, and a new window starts with the mode off. The state is shown by `/context status`: `append=on`, `append=off`, or `append=forbidden` when settings do not allow it.

While the summary runs, the working line says `Compact: append on the last request cache` or `Compact: standard summary`, not generation. After compaction the feed keeps a card: `◆ append compact · cache hit 92% · 258.8k → summary ~4.1k · 12.3 s · $0.0208`, and expanding it shows the separate append time, its cost and the model. If append did not apply, the owner sees `◆ standard compact · append fallback (<reason>)` in the warning colour, and the same reason stays in the expanded card instead of only flashing by as a notice.

Every compaction result is also recorded machine-readably in `goal-compact-compact-metrics`: the kind of compaction, the cache outcome, sizes before and after, time, cost and the fallback reason. That record is what makes the mode reviewable after the session, not only in the moment.

### Summarizer: background summary

To try the summarizer, add `"twin": true` to `contextCompaction` and reload the extension. It is disabled by default. An active goal enables it automatically in interactive Pi. Completing the goal turns it off unless you enabled it manually. After a goal is completed or cleared, the summarizer builds new memory from the messages that follow. The old summary remains in the transcript. Background runs and child agents do not enable it automatically.

- `/context twin on` enables it on this branch of the current session, even without a goal. This choice survives goal completion and `/reload`, not a new session.
- `/context twin off` cancels preparation and clears the manual choice. The current goal cannot re-enable it; the next one will. Past summaries are not rewritten.
- `/context twin status` shows the mode and model. When enabled it reports preparation in progress, the last entry covered, context changes, new events and the cost of finished requests. It does not call a model. `/context off` cancels the background request and disables window management without clearing your preference.
- `/context twin show` reads the last saved summary on this branch, including a standard fallback. Expand Pi's compaction entry (Ctrl+O by default) for the text. The summarizer line shows requests, cost, context size before compaction, approximate summary size without the tail and handover time. Expand for model, total preparation time and approximate sizes of memory, added plan, primary sources and file hints. On fallback the reason, standard duration and cost are shown separately from background spending.

The current model starts preparing a summary once the window is at least halfway to the threshold and within 20,000 tokens of it. After success the summarizer batches new events until they fill about three quarters of Pi's configured tail. If the tail is shorter than the preparation interval, each turn with new results can still trigger a refresh. New instructions and answers to questions do not wait for a batch.

A child report is evidence, not an instruction. Its wake signal does not invalidate prepared memory only when the log links it to an extension input following that report. Similar manual input remains in history. A terminal message pointer is marked as a possible notice but kept verbatim and still requires a refresh.

The summarizer neither changes when Pi compacts nor gives advice. Its ready history replaces the standard summary. Original requests and clarifications come directly from the journal. Pi keeps the recent tail, and the extension adds the agreement for an open goal. Handover checks the actual cut point, not the estimate. If the goal has a plan, the summary includes its latest recorded excerpt with a freshness flag and decision rationales. The narrative may lag behind it.

The summarizer keeps the full request or falls back to standard compaction. Before handing over it checks the retained messages and budgets up to one token per UTF-8 byte for the summary, plan, original records and file hints, leaving room before the next refresh. Completion checks and usage updates do not invalidate memory. Changing the agreement and then restoring its text does.

If the summary is missing, stale, oversized, leaves a gap before the tail, or you supplied custom instructions, Pi uses standard compaction without waiting. The summarizer takes precedence over append. A background request may cost money even on fallback. The `observer` field of `goal-compact-compact-metrics` tracks preparation separately from the fallback cost. A goal pause record does not invalidate a ready twin summary; a changed agreement, another goal or a new owner message still require fresh context. To disable the feature entirely, set `"twin": false` and reload.

## Settings

Language and the compaction window are set in Pi's `settings.json`:

```json
{
  "contextCompaction": {
    "language": "en",
    "localProxyCatalog": false,
    "compactCapabilities": []
  }
}
```

- `language` — `ru` (the default) or `en`: the language of goal prompts, summaries and notifications. The older `summaryLanguage` key is also read.
- `localProxyCatalog: true` opts into one background GET to `http://127.0.0.1:8317/v1/models?client_version=` per extension load when Pi lists a local OpenAI Responses route. Enable only if `OPENAI_API_KEY` is the key for this local proxy. No redirects, generation or session content. Use `/reload` to refresh.
- `/context status` shows the summary window and its source. Manual entries win. Only an unambiguous Codex entry with a matching slug, display name, full budget metadata, normal window and output limit matching Pi can supply `max_context_window`. This is a declaration, not a measured limit. While loading, on failure or mismatch, Pi limits apply. Direct Codex is separate.
- `compactCapabilities` — verified windows matched by exact `provider`, `model`, and `baseUrl`. Supply `contextWindow` and evidence in `source`. For summaries this entry replaces the registry window. By default the full model output maximum is reserved; set `outputLimitEnforced: true` to reserve only the requested limit when the route actually enforces it.
- `appendCompaction` permits append but does not enable it: `false` and `true` both leave the mode off until the owner turns it on in the window with `/context append on`. This extension does not change the working installation or its settings.
- `backupSummaryModel` — optional `provider/model` string for standard compaction summaries. The active model and its selected reasoning level do not change; append is not used with a different summary model. Without this setting summaries use the active model as before. On a policy refusal of an active goal this setting or a ready twin summary enables automatic recovery.

Goal behavior is configured in `goal-reports.json`: globally in Pi's agent directory and per project in `.pi/goal-reports.json`. The project file overrides only the fields it names; feature switches are merged one by one.

```json
{
  "afterActiveSeconds": 500,
  "afterAssistantTurns": 30,
  "maxHiddenContinuations": 0,
  "features": {
    "agreementInWindow": true,
    "completionReturn": true,
    "selfDecidedList": true,
    "askBeforeGoal": true,
    "singleFactOwner": true,
    "ownerRepliesWithoutGoal": true,
    "amendNeedsOwner": true,
    "checkpointCompactContinue": false
  }
}
```

`afterActiveSeconds` and `afterAssistantTurns` set how often the agent publishes a report. `maxHiddenContinuations` limits hidden continuations in a row without an owner message; `0` means no limit.

The switches in `features` change one improvement without touching the others. Goal settings reload when opening a session or switching branches; the checkpoint registration flag is read when loading the extension.

| Switch | What it turns on |
|---|---|
| `agreementInWindow` | The agreement at the start of the window right after the summary |
| `completionReturn` | The first close attempt returns the agreement |
| `selfDecidedList` | The "decided by me" list; only the owner changes an item's state |
| `askBeforeGoal` | The rule to ask questions before setting a goal |
| `singleFactOwner` | Each fact lives in one place: the summary does not retell the goal, the continuation does not repeat it |
| `ownerRepliesWithoutGoal` | Without a goal, the owner's latest messages follow the summary verbatim |
| `amendNeedsOwner` | An amendment requires an owner message, an `ask_user` answer or a command through the authorized Capri MCP channel |
| `checkpointCompactContinue` | Offers `checkpoint_compact_continue` to the model; defaults to `false` |

To restore the tool, set `features.checkpointCompactContinue: true` in `goal-reports.json` and run `/reload` or restart Pi in the project directory. With `false`, the tool is not registered at all. The flag does not change automatic threshold or overflow compaction, `/compact`, `session_before_compact`, or `session_compact`.

`create_goal` always requires an agreement; the switches do not change that.

### Request recovery in chat, during an active goal, and in subagents

When preparing a separate profile without PiRetry, add this to the global `settings.json`:

```json
{ "piGoalCompact": { "providerRetry": { "enabled": true, "windowMs": 900000, "allowSwitch": true } } }
```

The new policy is off unless explicitly enabled. Leave Pi’s built-in `retry` enabled. `windowMs` starts at the first confirmed temporary failure and defaults to 15 minutes. `allowSwitch: false` disables the switch from Astra to Sol without disabling retries. A shared outage, an unknown cancellation or an unverified tool outcome does not authorize a model switch.

The TUI extends recovery in ordinary chat and during an active goal. If safe chat recovery reaches its deadline, `/retry-request` explicitly retries the last request on the same branch and model; new input invalidates that offer.

Subagent recovery requires `pi-subagents` with `pi-subagents:provider-recovery` support and `pi-goal-compact` loaded in the child session. Waiting does not extend the task deadline, and model switches still obey the role’s restrictions. If PiRetry is loaded in the same session, it remains in charge of extended retries.

An empty response, including reasoning without an answer, can be retried once. After an output limit, the model receives the text it already wrote and can continue it, up to three additional requests per run. These attempts do not switch models. If the cap is reached, generated text is kept; a subagent returns it as an incomplete response.

## Moving from the earlier extensions

- Goals, reports and records of `pi-codex-goal`, and the window mode and cards of `context-compaction`, are read from session logs under their old names. Logs are not rewritten.
- Documents of goals started with the earlier extension keep growing in the old `.pi/pohuy-goal/` directory. New goals are written to `.pi/goal-compact/`.
- A goal from the earlier pair has no agreement. The window shows the old goal text instead.
- Before compaction, the goal's hidden continuations are removed from the summary input, including those written by the earlier extension. The very earliest continuation wordings are recognized neither by the new version nor by the old one. In the summaries we checked, the model did not carry them over.

## Limitations

- Append compaction never turns itself on: without `/context append on` the standard summary runs, and no Pi setting enables the mode.
- Append does not promise a provider cache hit: with a short prefix or after a route change the miss shows up in the card as a warning.
- A previous summary does not block the continuation: it goes into the text of the new message while the captured prefix stays the same. If the request still diverges, the refusal shows as `payload-mismatch`.
- The model writes the agreement in its own words. The extension stores it unchanged, but how faithful the retelling is depends on the model.
- With `language: "en"` the summary instruction does not name a language explicitly: over a Russian conversation the summary comes out in Russian.
- An RPC `compact` command in the middle of a turn aborts the turn, and the goal pauses. A manual `/compact` while idle does not.

## How it is verified

- `npm run check:golden` runs Б1–Б6 offline. It requires tmux and `PI_TEST_LEGACY_ROOT`. Unlike `verify`, it does not allow skipping Б5.
- `npm run check:tui` runs Б4 offline in a private tmux server. It prints the directory containing the screen captures and session logs.
- For Б5, set `PI_TEST_LEGACY_ROOT` to a directory containing trusted checkouts of `pi-codex-goal` and `context-compaction`. An incomplete explicit directory fails the test. Without this variable the test looks for sibling repositories and reports a skip if they are missing.
- `npm run verify` checks types, layers, dead code, tests, privacy boundaries, and the TLA+ models.
- The TLA+ models check goal continuation, the agreement, model transfer, request retry, and recovery after context overflow. Correct models pass; deliberate faults produce counterexamples. See the [formal checks](formal/README.md) and [decision 0008](docs/adr/0008-formalnaya-proverka.md) (in Russian).
- Smoke runs on real Pi without network: an answer to a question survives compaction and restart, a session of the earlier pair continues under the new version, a goal change without an owner message is rejected, the context window is restored after the host rebuilds the model, and overflow followed by a `length` reply ends in a paused goal.
- Model scenarios that used to catch failures: verification loops instead of closing, four merge requests lost after compaction, a decision accepted without consent, closing on counters instead of the result. The new version passes them no worse than the earlier pair.

## Development

```sh
npm install
npm run verify
```

Repository rules are in [AGENTS.md](AGENTS.md), the process in [docs/workflows.md](docs/workflows.md), accepted decisions in [docs/adr/](docs/adr/README.md). Project documents are written in Russian. The TLA+ models need Java; `npm run check:formal` downloads `tla2tools.jar` on first run.

## Origin and license

The core is written from scratch. Proven modules are carried over from `pi-codex-goal` (upstream: [fitchmultz/pi-codex-goal](https://github.com/fitchmultz/pi-codex-goal)) and `context-compaction` together with their tests. See [NOTICE](NOTICE).

MIT, see [LICENSE](LICENSE).
