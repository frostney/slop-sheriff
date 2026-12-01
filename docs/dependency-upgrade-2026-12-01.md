# Dependency upgrade, 1 December 2026

The upgrade moves Eve from 0.52.5 to 1.6.1 and its peers with it. It starts at
`origin/main` commit `e4807a7`. Versions were checked against npm metadata on
1 December 2026. All direct dependencies remain exactly pinned.

## Version audit

| Dependency | Previous | Selected | Why |
| --- | --- | --- | --- |
| `eve` | 0.52.5 | 1.6.1 | Latest release when checked (published 1 December 2026) |
| `ai` (dependency and override) | 7.0.97 | 7.0.186 | Eve 1.6.1 needs `^7.0.172` |
| `@ai-sdk/gateway` | 4.0.78 | 4.0.159 | Matches `ai` 7.0.186 |
| `chat`, `@chat-adapter/github` | 4.40.0 | 4.45.0 | Eve 1.6.1 needs `chat` `^4.42.0` |
| `@vercel/connect` | 2.0.4 | 2.9.6 | `@vercel/connect/eve` for Eve 1.x |
| `just-bash` (dev) | 3.4.2 | 3.6.1 | Eve 1.6.1 needs `^3.6.0` |

The smoke fixture pins the same Eve, because a deployment whose agents run
different Eve versions fails to build. Other dependencies are unchanged.

## What the upgrade replaces

- **Review windows.** A lane's probe window (twelve model calls) and the
  coordinator's (sixteen) are enforced by one agent-wide approval policy. The
  dynamic model records whether a window has closed before each model call,
  and the policy denies calls that would reach new material, with the action
  the role must take. Before, a dynamic tool file swapped every tool for a
  blocked copy with the same definition, and a hook rejected the deferred
  tools it could not swap. Eve 1.x no longer lets a dynamic map override a
  static or built-in tool, and its hooks run after an event is saved. The
  tool list now never changes, which keeps the cached prompt prefix that #53
  protected. A compaction summary inside a turn does not count as one of its
  calls. Eve's own `sleep` skips agent approval, so the agent authors an
  equivalent durable `sleep` the policy can deny; like Eve's, a steering
  message or a cancel interrupts it. Provider-executed web search and Eve's
  catalog tools `eve__skill` and `eve__search` are beyond any approval policy
  and stay available. A call through `eve__tool` takes the policy of the tool
  it resolves to.
- **Telemetry.** The telemetry hook reads Eve's v27 events (`model.started`,
  `model.settled`, `turn.settled`, `session.ended`, `call.settled`) and each
  model run's usage from the session view. The custom instrumentation provider
  that joined SDK call observations, and the hand-written sandbox stops, are
  gone: Eve stops an idle sandbox by itself. A compaction summary is logged
  with phase `compaction`; a turn's budget record counts its tokens but not
  its call as a model step.
- **Failed sessions.** Eve 1.x ends a session that exhausts a step's retries
  with a failed `session.ended`. The GitHub channel's handler for it replaces
  the `session.failed` handler from #50, through an adapter that keeps the
  handler and its recorded replay unchanged.
- **Budget.** Eve 1.x asks a person to continue past `limits.sessionUsage`. A
  review cancels that prompt as it opens and publishes the budget check, so an
  over-budget review still fails closed, as it did in task mode. If the hook
  missed the prompt, because Eve was interrupted after saving it, the turn's
  pause cancels it instead. The GitHub channel posts no prompt, and a prompt
  a child relays to the coordinator is left to the child.
- **Sessions.** Task mode is gone. A new review dispatch ends the pull
  request's earlier session, when it has one, before it starts a fresh one. Closing or merging a
  pull request, or turning it into a draft, ends its session with no model
  turn, which also deletes its sandbox. The `cleanup_review` tool and its
  policy text are removed.
- **Workflow.** Lanes open through `ctx.agent("agent").send(...)`. Eve names
  the workflow call as each child's parent, so a lane attests to that call;
  axis and attempt still tell dispatches apart, and the run-id prefix the
  dispatches carried is gone. The production workflow and the smoke fixture
  share one guard: coordinator only, and one run per session.
- **Instructions.** Eve 1.x resolves instructions before every model call,
  after model selection. A child's system prompt stays the shared child
  policy, as on `main`, and its task policy arrives once, in the dispatch
  message.
- **Sandbox.** Reviews use `VercelSandbox` directly. The template is created
  with `snapshotExpiration: 0`, so the snapshot a deployment starts every
  review from never expires (the guarantee from #49); review sessions are
  created with Vercel's default of 30 days. The local Docker and microsandbox
  fallbacks are gone.
- **Routes.** The `/robots{.txt}` route workaround is gone; Eve 1.x serves
  `/robots.txt` and `/llms.txt` as literal routes.

## Validation

- `bun run check` passes: TypeScript, the unit tests, the runtime smoke eval,
  `eve info` with no diagnostics, and the production build.
- The runtime smoke eval runs the production instructions, telemetry, workflow
  protocol and window policy on Eve 1.6 with a mock model. It covers routes,
  the session budget with recorded descendant usage, a root review that
  crosses its budget and ends cancelled with no prompt left open, role
  routing with the shared child prompt, task
  delegation, waiting workflow children, the authored review with lanes, a
  scout and a fresh continuation, same-root replay, the nested and concurrent
  workflow guards, and the coordinator window: its sixteenth model call still
  runs, and from the seventeenth `workflow`, `sleep` and `agent` are denied.
- The provider-visible JSON Schema of every tool the app authors is
  byte-identical to `main`, `sleep` included. Eve's built-in tools changed:
  `edit_file` is new, `agent` gains a `taskId`, and `todo`, `load_skill`,
  `ask_question`, `task_update` and `task_cancel` are no longer registered
  tools (`cleanup_review`, the app's own, is removed). The first review after
  the cutover therefore misses the prompt cache once.
- `bun run replay:pr61` preserves all four recorded finding transitions.
- Unit tests drive the installed Eve boundary where it matters: the Vercel
  binding's template and session options, Eve's own wrapper around a
  delegated message, the model profile and resolution of a wrapped Gateway
  model, and hook context folded from v27 events with Eve's reader.

These checks establish offline contracts and runtime execution with a mock
model, not model finding quality or hosted sandbox execution. The first
production review after deployment is the canary.

## Cutover

Sessions started on Eve 0.81.0 or earlier never move to a new deployment, so a
review running on 0.52.5 at cutover finishes there. A new review dispatch ends
such a session and starts a fresh one on the new deployment. A `continue` for
a review that started before the cutover cannot reach its old session, so
deploy when no review is running, or rerun such a review in full.

## Sources

- The installed `eve/docs/guides/upgrade/` pages (agent files, session events,
  channels, evals and CLI) and the installed declarations and source for
  dynamic capabilities, approvals, hooks, sandbox providers and the Vercel
  binding.
- npm registry metadata for every package above, and Vercel's Sandbox SDK
  documentation for the default snapshot expiration.
