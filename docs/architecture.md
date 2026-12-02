# Architecture

## Runtime boundaries

```mermaid
flowchart LR
  GH["GitHub App events"] --> VC["Vercel Connect"]
  VC --> GI["Verified GitHub ingress"]
  GI --> EC["Eve GitHub channel"]
  GI --> MD["Installation memory deletion"]
  EC --> LC["Deterministic lifecycle and trusted config"]
  LC --> ER["Eve coordinator"]
  ER --> WF["Workflow axes and scouts"]
  ER --> VS["Persistent Vercel Sandbox"]
  ER --> AG["Vercel AI Gateway"]
  ER --> CM["Convex RAG memory"]
  MD --> CM
  ER --> CS["Chat SDK GitHub adapter"]
  CS --> CR["Aggregate and axis Checks, result summary, and inline findings"]
  CR --> GH
```

The native Eve GitHub route remains the only inbound webhook path. A thin route
decorator recognizes GitHub App installation lifecycle payloads, verifies them
with Eve's existing Connect OIDC verifier, and sends cleanup admission directly
to Convex. Every other request is delegated unchanged to Eve, which keeps one
conversation address per PR and uses `steer` to cancel stale turns. An accepted
full or delta review starts a fresh session at that address; a review-control
response continues the current one (`withFreshReviewSessions`). The
channel turns off Eve's own checkout; the review's trusted preparation checks
out the pinned revisions (see [Sandbox and telemetry](#sandbox-and-telemetry)).

The official Chat SDK GitHub adapter is instantiated with the same Connect
connector and a webhook-specific installation ID. This application uses its
typed Octokit escape hatch because GitHub Checks are not a generic chat
operation. It does not register the adapter's webhook route.

## Admission and dispatch

Before a model can run, the channel fetches current PR metadata, reads config at
the base SHA, validates its closed schema, lists current PR files, decodes the
GitHub-owned baseline, computes the effective patch, and chooses exactly one
lifecycle plan. Invalid config and lost state create a failed Check directly.
Semantic no-ops reuse the prior v2 artifact directly. Neither path invokes a
model.

For model-backed paths, the channel writes the trusted base/head/config/plan
into Eve auth attributes and adds a review envelope to context. Publication
tools accept no report or target from the model. They load a validated staged
report whose repository, PR, base, head, patch, and plan match trusted context.

## Review execution

Slop Sheriff selects a locally authored role policy for each Eve turn. The
existing authored workflow maps trusted active axes one-to-one to Eve root
copies, preserving their shared sandbox, signed checkpoints and bounded scout
continuations. Core deduplication, claim/specification, engineering-quality
and conditional discoverability coverage remains intact. A test-against-spec
lane traces explicit requirements through the shared source and marks every
requirement that needs execution unverified; a writing
lane activates for potentially authored prose, UI strings or comments.
A conditional test-health lane inspects changed or affected tests as a frozen
external contract: establish consumer expectations before the implementation,
then check meaningful public outcomes, failure sensitivity and tolerance of
behavior-preserving refactors. It never derives expectations from the current
implementation or changes tests to make observed behavior pass. Engineering
quality retains its existing test-value coverage; spec testing judges product
behavior, while test health judges the independence and reliability of tests.

Eve resolves the model before the instructions for every model call. A lane or
warm child gets the static lane policy as its system prompt, and a scout or
revalidation child the investigating child policy; the routed dispatch message
carries each child's exact application-authored task policy. The
dynamic model binds a child's route from the routing envelope in that message,
for model routing, review windows and tools only. Coordinator procedure never
enters a child's system context. The deterministic runtime smoke imports the
production resolver and verifies this lifecycle against the native mock model.

Specialist packets preserve every manifest index and its coverage obligation.
(On a first attempt the entries the lane's bundle delivers are not repeated in a
packet; the same obligations arrive in the lane's first message instead.)
Spec packets include potential specification patches and implementation
metadata; omitted patches never establish behavioral success. Writing packets
omit known binary/lock payloads while retaining explicit classification work.
Test-health packets include potential test and contract sources, with metadata
for implementation/dependency entries and an obligation to locate affected
consumer-facing tests.
Every completed specialist report classifies all manifest entries with
passed, failed, unverified or out-of-scope evidence. Failed and unverified
results remain in canonical probes and limitations through deterministic
assembly. Core packets still include the complete classified review scope.
The sixteen-dispatch limit includes new lanes, continuations and scouts, not the
best-effort warm children; exhaustion fails closed without reducing coverage or
silently raising the limit.

After the root revalidates the exact PR
head, an Eve `call.settled` hook performs one application-owned preparation
phase without putting preparation commands or raw patches in model history.
Its immutable ledger binds the trusted repository, pull request, base, head,
patch, plan, and execution revision to component digests for the classified
patch, capability inventory, exact-head GitHub Checks, workflow artifacts,
common probes, and typed gaps. The same ledger records stable content-derived
identities for shared patch preparation, capability discovery, exact-head
evidence, repository history, repository memory, and probes. Prepared memory
contains only normalized findings and provenance; prepared history contains
only revision identities and paths.

The trusted application boundary lists Checks and workflow runs at the exact
head. It accepts only unexpired artifact archives whose workflow repository,
head repository, head SHA, run identity, and SHA-256 digest match GitHub
metadata. Validated archives enter only the credential-free sandbox as
untrusted data and are never executed. Missing artifacts have one stable
repository-owned disposition. Stale, mismatched, or unavailable
application-owned evidence fails closed before lanes run.

The same preparation phase writes one deterministic text bundle that every lane
reads, and binds its SHA-256 in the ledger (execution revision
`review-evidence-v4`; a ledger recorded under an older revision counts as absent
and is prepared again). The bundle holds the common evidence and the core packet from the start
of the manifest, the full head text of every changed non-binary file that is
not generated or vendored, the unchanged non-test source files one relative
import away from changed source (imported by it or importing it), and the
unchanged tests that import changed or related source. Related files are chosen
by import relationship alone, for JavaScript, TypeScript and Python; no file or
line count ranks them. One total character budget, the packet's own, is charged
for everything in the text (common evidence, packet, file wrappers and the
omitted list) and filled in that order: packet, changed files, related source,
related tests. A file that does not fit is listed by path as omitted (when even the list
does not fit, it names what fits and counts the rest) and never truncated; a
symlink is not a file here, and a changed file that is not valid UTF-8 text is omitted the same way,
and an unreadable one fails preparation. The bundle also records which manifest
entries it delivers, which is a lane's attempt-zero progress. Preparation runs
in the credential-free sandbox like the rest of it.

A lane's or warm child's system prompt is the static lane policy followed by that
bundle, so the tools and system prompt are one byte-identical cached prefix
across them. Each child session reads the bundle from the sandbox once, on its
first evaluation, and keeps it in Eve's memo in parts that stay under Eve's
per-result and per-evaluation memo limits. Scouts and revalidation children
investigate on their own and keep the plain child policy without the bundle. The
coordinator's instructions do not change. The dispatch message still carries the
child's task policy. Lanes page the packet after the bundle through
`read_review_evidence` only when the bundle did not cover every entry. Their
checkpoints bind the ledger digest. Child routing envelopes contain an exact
skill axis or the `warm`, `revalidation` or `scout` role. Dynamic model routing
maps these roles directly to trusted `agents` configuration.

AI Gateway receives the first model and its ordered `models` fallback array.
The Gateway generation lookup records the actual model and provider that
served the response, including when a fallback succeeded.

Every active axis is a fresh invocation. When the workflow starts it dispatches
one `warm` child for each distinct lane model that still has a lane to run. A
warm child has its lane's model and options (without fallback models), the
lanes' system prompt and bundle, and the lanes' receipt output schema, so Eve
sends it the same tool list (the reply tool exists only with an output schema)
and the request prefix matches. Its task is to return the smallest valid
receipt at once, which the application discards and never treats as a lane
receipt. A lane whose checkpoint is complete only returns its attestation and
gets no bundle. Warming is best effort and
outside the sixteen lane and scout dispatches: a failed warm child is logged and
the lanes start regardless. Once every warm child has settled, every
attempt-zero axis starts in one concurrent fan-out, and each lane reads the
cache instead of racing to write it. A warm child can only reply: its approval
window denies every gated tool, so it is not given a timer. Provider web
search and Eve's catalog tools stay ungated, as for lanes. No axis waits for claim-and-specification. Prepared repository
memory is advisory evidence that each axis must revalidate against the current
pull request.

A lane is static. Its evidence is in its system prompt, and it has no shell,
file, web-fetch or delegation tool: the approval policy denies them from its
first call, while `read_review_evidence` paging and `review_lane_checkpoint`
stay. Provider-run `web_search` and Eve's catalog tools cannot be denied, and
Eve's dynamic tool slot cannot hide only `web_search`, so the lane policy tells
a lane not to use search or load skills. It thinks the
review through, writes one checkpoint as its first tool call (complete, or
in-progress when the bundle did not cover every entry), and returns the
receipt. A specialist lane's first message also carries the obligations of the
entries its bundle delivers. The policy asks for every candidate to be `staticOnly` and for specialist
checks that need execution to be `unverified` (code does not enforce either), and churn comes from the prepared history with
any file-level fallback disclosed. When the bundle did not cover every entry,
the lane writes an in-progress checkpoint and a fresh continuation pages the
rest. A lane asks for a scout only when a finding depends on a file the bundle
lacks. Test lanes judge a test by its assertions, never by its name or
comments.

Before dispatching a lane's first attempt, the workflow reads that axis's
checkpoint state and records it in the lane's routing envelope (the only place
the application reads it from); a continuation always follows an in-progress
checkpoint. The delegation also tells the lane. A lane reads its checkpoint only when one
exists (complete, to return its attestation, or in progress, to continue), so
completed work is not repeated and no call is wasted otherwise.

Each lane writes one compact schema-v3 checkpoint before it returns. A lane's
reviewed entries on its first attempt are the entries its bundle delivers,
which the application knows; packet reads record progress for continuations. A complete
checkpoint owns a strict typed terminal report of its scope, coverage, churn,
probes, candidates, verified claims, and limitations, and prevents duplicate
work; the authored `workflow` tool returns only completion receipts. Lane candidates contain
evidence and remediation facts but no severity, category, status, identifier,
or verdict. An incomplete checkpoint records reviewed and remaining manifest
entry indexes, reproduced observations, next steps, and limitations. The same
authored Eve workflow starts a fresh built-in subagent that reconciles that
packet with the immutable manifest, without inheriting the prior model history.
This reuses the checkpoint-and-reconcile semantics of Milestone Rush; it does
not introduce another workflow runtime or state service.

Application code owns the lane/scout loop through `defineWorkflowTool` and
`ctx.agent`. Trusted session context fixes axes, identity and plan. The model
supplies one bounded common claim/context field, treated as a hypothesis below
that authority. Each lane copies an application-issued checkpoint attestation
into its strict native task result. The attestation binds the signed checkpoint
to the root session, native invocation, axis, attempt, revision and review
identity. Only a fresh write can authorize incomplete continuation. Complete
checkpoint reads support authorized recovery without repeating investigation.

Attestations establish what the checkpoint tool validated; they do not replace
current sandbox reads. Existing recovery and report assembly still require
every actual signed terminal checkpoint before publication. Sandbox authority
stays in ordinary tools, which check the lane's bound route.

Sixteen logical child dispatches are allowed per workflow invocation, matching
the former experimental tool. Each dispatch opens its own child session through
`ctx.agent`, and Eve names the workflow call as that session's parent, so a
lane attests to the call that opened it and its axis and attempt tell
dispatches apart. A native hook lock rejects competing active workflow runs
for the same root.

A lane is denied its shell, file, web-fetch, memory, delegation and head-verification tools
from its first call; its remaining evidence window closes after twelve model
calls of its turn, and the coordinator's after sixteen in a full or delta
review. Before each model call
the dynamic model records whether a window has closed, and the agent-wide
approval policy then denies calls that would reach new material: the shell,
file and web-fetch tools, evidence reads, memory and head verification, plus
publishing for a lane and delegation, sleeping and the workflow for the
coordinator. A denied call returns the action the role must take next. The
policy cannot reach provider-executed web search or Eve's catalog tools, so
those stay available; skill loading reads only the review policy. Eve's own
`sleep` skips agent approval, so the agent authors an equivalent durable
`sleep` that the policy can deny. The tool list itself never changes, so the cached prompt prefix and
the model's preserved reasoning survive the window's close.
Both orchestration APIs share Eve's at-least-once child-start path. This does
not promise exactly-once physical execution, a session-wide dispatch budget,
or recovery across an untested process crash. A failed child never triggers
an application retry or a partial verdict.

When a lane needs bounded related-source, history, rendered-page, or web
evidence, the coordinator starts a fresh routed scout and passes its compact
evidence to the next fresh lane. Selected-finding outcomes are persisted before
report assembly. After all typed axis reports pass application validation, the
coordinator filters candidates, reconciles duplicates and conflicts, and
assigns severity and category through the strict assembly contract. Typed
application code then coalesces duplicate fresh identities, merges prior and
fresh findings, sets fresh findings open, derives skipped-axis coverage,
preserves stable prior IDs, assigns new IDs, injects trusted review identity,
derives the verdict, validates the v2 report, and stages it beside the
unchanged baseline. The app then derives exact-copy
text and code segments deterministically from canonical finding text, location
paths, and symbols.

Eve compacts a lane at 25 percent of the selected model's context window. The
percentage adapts to arbitrary Gateway models while leaving enough room for a
large evidence chunk, related source, and probe output. Compaction and fresh
checkpoint continuation preserve review depth; neither is a completion gate.

## Repository memory

Successful full and delta publication queues an idempotent Convex ingestion;
publication never waits for embedding completion. Convex schedules bounded
retries and stores normalized outcomes in an `@convex-dev/rag` namespace keyed
by immutable GitHub repository ID. Prompts, patches, source, model responses,
credentials, and probe output are never stored.

Repositories start in bootstrap mode. Adaptive short, mid, and long tiers
activate only after the confirmed age, review-count, review-day, and span
gates. Retrieval post-ranks semantic matches by recency tier, severity, open
state, and distinct-PR recurrence. New memories reuse their one generated
embedding for both RAG storage and nearest-cluster assignment. Later ingestions
reuse a ready RAG entry when its text hash and embedding configuration match.
Search joins its vector identity to current application records for outcome,
severity, timestamp and provenance; orphaned and superseded entries are excluded.
Older metadata-inclusive hashes are replaced on the next ingestion. Short-term
matches remain individual, mid-term retrieval keeps up to two representatives
per semantic cluster, and long-term retrieval keeps one. The clustering score
and tier caps live in the hashed memory policy for deterministic replay and
explicit tuning. A current review always owns the verdict.

An embedding-model change builds a pending RAG namespace while the active
namespace continues serving reads, then promotes the replacement atomically.
Pages and retries have durable job identities and an 11-minute expiry. Ready
ingestions on the active model drain before another migration claims work,
preventing queued configurations from repeatedly switching before ingestion.

Admission receipts come from a persistent installation/repository access record
created before a fresh native GitHub installation-access check. Removal advances
its generation before asynchronous cleanup. Ingestion requires the current
receipt; deleting content never deletes this revocation barrier. Re-adding a
repository permits a newly checked receipt, while a complete uninstall blocks
that installation ID. These access and delivery records contain identifiers
only. Previously running sessions without a receipt skip memory ingestion.
Access checks stop once the repository is found and have a five-second deadline;
full lifecycle reconciliation enumerates all pages within fifteen seconds.

Native delivery IDs deduplicate webhook redelivery. Headerless forwarded events
use an application job ID; current access is checked for every removal event.
Reconciliation pages through access registrations and stored repositories, so a
review registered before its first memory write is still revoked. Cleanup jobs
are bound to the original repository document ID and resume after abandoned
actions. They drain writers, delete every RAG namespace version through the
component's native API, then delete application rows. This also removes orphan
entries left by a crash between RAG insertion and saving the app's vector row.

## State and publication

An accepted model-backed review creates or updates an active current-head
aggregate Check and one Check per active axis as `in_progress`; conditional
axes are `skipped`. A rerun after completion creates fresh same-name Checks
because a completed run is terminal. Manual comment triggers receive an
eyes reaction from the webhook handler while it still owns the exact triggering
comment. Completion moves the active Check Run to its final verdict.

The validated report is written into `pendingPublication` before any visible
review is submitted. That state is bound to the exact trusted review identity
and coexists with the last successful baseline. A publication failure therefore
leaves the prior baseline intact and gives `@known-good-review continue` one
application-only operation: reload the staged report and retry GitHub. It does
not start an Eve coordinator turn, lane, or revalidation worker. Publication
turns the attempt's axis Checks that were concluded as incomplete into the
published result, since the staged report is what those axes completed.

Every successful publication also updates one visible PR summary containing the
result and a hidden canonical state schema v2 artifact, baseline head,
whole-patch fingerprint, and per-file fingerprints. Findings use native inline
review threads at their exact diff locations. Hidden semantic fingerprints,
derived from the canonical cause, invariant, and remedy, own reconciliation;
`CR-N` is the readable canonical report identifier. A fixed finding receives one
reply on its original inline thread, which is then resolved; it is never
reposted. Replacement threads are submitted and the Check and state artifact
are made durable before old threads are retired. Retirement failures are
reported as cleanup telemetry and retried by later publication without
invalidating the new artifact. Check lookup is scoped to the current head, the
fixed aggregate and axis names, and the pull request that each run's external
id names. Check runs belong to a commit, so pull requests that share a head
commit each open, conclude and publish only their own runs. Lookup lists all
runs (`filter=all`), because GitHub's default listing keeps only the most
recently completed run of each name on a commit. Any GitHub App can publish a
run with the same name, so only runs whose `app.id` is this deployment's App,
as the Vercel Connect connector reports it, count; the id, unlike the slug,
survives a rename. If the connector's metadata cannot be read, or reports no
App id, the lookup logs `known-good-review.app_identity.unavailable` and counts
runs by name and pull request only, as before. This scoping changes only
Slop Sheriff's own lookups and writes; it does not change how GitHub displays
checks or evaluates required checks.

State uses a single comment when it fits, gzip when necessary, then immutable
digest-addressed parts when compressed state needs multiple comments. Parts must
all exist before the summary pointer changes; failed writes preserve the previous
baseline, and retries reuse existing parts. Each comment is bounded to 65,000
bytes, serialized state to 8 MiB, and compressed storage to 64 parts of 60,000
characters. Invalid or oversized state and inline findings fail before advancing
the baseline. A completed or failed Eve
turn that did not publish a validated artifact becomes a failed Check; an
initial failure marks the baseline lost so a later webhook cannot silently run
a second full review.

A session that fails without a failed turn, because a durable step exhausted
its retries and Eve ended the session with `session.ended` and outcome
`failed`, takes the same course through the GitHub channel's `session.ended`
handler; a session that ends normally posts nothing there. While the session's review
attempt still holds the checks on the head it was accepted for, the handler
concludes the ones still running as `action_required`, with what stopped and
no advice. If the pull request is still on that head with no baseline or
pending publication, it records the initial review as failed, creating the
review state when the pull request has no state comment at all; a state
comment that does not decode is left for recovery. It does not record a
failure envelope. When the attempt had itself staged its validated report for
that head on the current base (the report records the attempt that staged it,
which must be the one the aggregate check names), no verdict covers that
comparison, no other stage's or review's envelope is recorded, the pull
request is open, and the handler concluded the attempt's aggregate check, the
comment offers `@slop-sheriff continue`. That publishes the staged report while
the pull request's newest aggregate check reads as incomplete and names that
attempt; a running review, or one completing its own publication, is left to
publish it. The retry accepts such a report only when it matches the trusted
review, effective patch included, and resumes no other stage. While a newer
review's aggregate is running, `continue` publishes nothing, even under a
publication-stage envelope. The retry stops before writing, and only replies,
if the stored report, its failure envelope or the aggregate's owner changed
after it admitted the report, or if it cannot reread them; it then publishes
exactly the record it checked. A takeover after that check is the race #57
covers. When the attempt stopped after publication updated its verdict check
but before the review state was saved, the handler reopens that aggregate as
incomplete under the attempt, if it is still that comparison's, so the same
retry finishes the write; a retry whose own write fails does the same. Publication replaces an axis check left incomplete only
for an axis the report covers; a skipped axis gets a check of its own.
Otherwise the comment asks for
a manual full review only when the handler found no other attempt running, no
verdict published for that head on the current base, the pull request still
on that head and not a draft; when the pull request has moved, it names the
failed attempt's commit instead, and when the handler could not read the
checks or the pull request, it asks for one. The handler reads the checks and the review state
before it updates them, as the failed-turn path does for the state, so a
replacement that takes over in between can still have its checks concluded or
its state marked failed (#57).

A current-head failure also records a bounded, sanitized envelope beside the
unchanged successful baseline. It binds the failed stage and completed axes to
the trusted base, head, effective patch, plan, session, turn, and recovery
revision. Schema failures retain bounded issue codes and field paths without
input values. Authorized continuation reuses only matching durable state and
lane checkpoints; token-limit failures remain ineligible.

## Sandbox and telemetry

Reviews run in Vercel Sandboxes that allow only GitHub domains and deny private
network ranges. GitHub checkout authentication stays in the firewall; no token
is placed in the sandbox. The GitHub channel replaces Eve's default turn
checkout with a handler that does nothing, because that checkout opens the
sandbox to every host and brokers the installation token for every github.com
path. The review's own checkout brokers the token only for the pull request's
repository, only while it fetches, and then restores the GitHub-only policy.

A deployed runtime starts every review sandbox from the template snapshot
`eve build` recorded and never rebuilds a missing one, so the template is
created with no snapshot expiration, while review sessions keep Vercel's default
of 30 days after a snapshot's last use.

Eve stops an idle session's sandbox by itself, and ending a session deletes its
sandbox. A new review dispatch ends the pull request's earlier session first,
and closing or merging the pull request, or turning it into a draft, ends its
session without a model call, which stops a running review and deletes its
sandbox. The GitHub state artifact remains so review history is auditable.

OpenTelemetry inputs and outputs are disabled. Eve emits its normal structural
run tags, while the metadata hook records Gateway generation model/provider,
tokens, cache tokens, exact USD cost, generation time, latency, outcome, and
review kind. Offline replay deduplicates measurements by Agent Run, session,
and generation identity, then compares recorded and candidate phases without
using any measurement as an acceptance gate. Generation lookup failures are
visible but do not expose prompts or source. Each metadata request has a
five-second timeout; unresolved records remain pending. Completed, failed and
cancelled turns release their transient tracking and flush observed usage.
A `model.completed` record takes the served model from the generation lookup,
because the SDK reports the requested model even after a Gateway fallback. A
call the Gateway returned no generation id for has nothing to look up, so its
record is logged at once with `actualModel` and `fallbackUsed` null, and it
cannot be joined to a routing record either.

Eve passes on only the Gateway's cost and generation id, so the agent wraps
its Gateway model in `src/models/gateway-routing.ts`, which logs at most one
`known-good-review.model.routing` record per Gateway request. Each SDK retry
of a rejected request is a request of its own and can log its own record,
which carries a generation id only when the Gateway returned one. A call the
Gateway answered with routing metadata logs `outcome: "succeeded"`: the requested and served
model, the final provider, and every model and provider attempt with its
status code and success, each of which may be null when the Gateway leaves
it out. A call whose response carries no routing metadata logs no success
record. A failed call logs `outcome: "failed"` with the error class, plus
only what that error carries: the HTTP status of the Gateway's response and
the generation id the Gateway returned with it. A connection failure or client
timeout has neither, and neither has a stream that failed through an error
part or an end without a finish part, even after a 200 response or when a
later finish part names a generation; the record is logged when the failure
arrives. That covers a request the Gateway rejected, which includes, but is
not only, every model in the chain failing, and a stream that failed after
it opened: an error part, a rejected read or an end without a finish part.
The failed record does not say which of these it was beyond its error class.
Once the caller's signal is aborted, a failed request is logged only when it
carries the Gateway's own HTTP response, and a rejected read or an end without
a finish part is not logged, since the wrapper cannot tell whether the abort
caused it. A stream the caller cancelled logs nothing. An error part is the
Gateway's own report and is logged even after an abort, and so is a finish
part, because the Gateway served that call. Provider error text
is never logged.
A routing record joins its `model.completed` record only through a non-null
`generationId` both carry. Where they disagree on `fallbackUsed`, use the
routing record's. It is false when the first model the Gateway tried
succeeded, and true when that attempt failed and a later one served the call.
Without that attempt's result, it compares the served model with the first
model under the Gateway's own name for it, and is null when either name is
missing. `model.completed` instead compares the lookup's model id with the
configured id as written, so a configured alias the Gateway renames can read
there as a fallback.
The wrapper leaves the Gateway request unchanged while routing sets
`gateway.caching: "auto"` itself, which Eve adds only to model id strings, and
while every configured `-thinking` id is an exact slug in Eve's model catalog.
For a `-thinking` id whose exact slug the catalog lacks, Eve would send a
model id string with the `-thinking` suffix removed, while the wrapped model
sends the id as configured. `tests/model-routing-sdk.test.ts` checks Eve's
preparation of the selection (catalog resolution, safety identifier and
caching) for both forms and compares the Gateway requests they produce; it
does not run a whole Eve session. The wrapper
does change Eve's `$eve.model` run attribute to `gateway/<model id>`.
The same wrapper bounds one kind of tool error in the prompt it sends. When a
tool call's input does not parse as JSON, or does not match the tool's schema,
the AI SDK's error repeats the whole input before its `Error message:`
diagnostic, and Eve re-sends that error on every later step. While reviewing
PR #52 on 28 Nov, one lane re-sent a 642,832-character error
(`tests/fixtures/runaway-tool-error-2026-11-28.json`). The bound applies only
to a tool error that starts the way the SDK renders that error
(`AI_InvalidToolInputError: Invalid input for tool <name>:` followed by its
JSON-parse or type-validation cause) and is over 4,000 UTF-16 code units. The
part before the diagnostic (the error prefix and the echoed input) then keeps
at most its first 2,400 and last 600 units, and the diagnostic is kept whole up
to 16,000 units, beyond that keeping at most its first 12,000 and last 3,000.
A cut keeps a little less when it would otherwise split a surrogate pair, and
is not made at all when it would omit fewer than 100 units, so an error just
over 4,000 can stay whole. Every other tool result is sent unchanged,
including other tool errors and provider-executed results in assistant
messages. Input that parses but fails the schema also stays in the model's own
tool call, which is sent unchanged, so for that case the bound removes the
second copy only; input that does not parse is stored in the call as `{}`. The
stored history keeps the full text, and the bound is deterministic, so the
error is sent as the same bytes on every step and does not by itself break a
prompt prefix the provider could otherwise cache.

A session stops at Eve's default of 40,000,000 new input tokens (input less
cache reads) or at 512,000 output tokens (`limits.sessionUsage`). A child's
usage also counts in its parent's, and each child session checks its own usage
against the same limits. The former 8,000,000 input override stopped
PR42's coordinator at 10,283,914 tokens after all seven lanes had completed,
before reconciliation could run. A deterministic native Eve test now replays
that descendant usage and verifies the coordinator can execute its next tool
and finish. It replaces tests that merely repeated local budget arithmetic.
The quota is an execution guard, not a review-quality or performance target.
Every selected lane and coverage obligation still has to complete.
Cached input is a subset reported separately for telemetry, not an amount added
again to input usage. Eve would offer a person a prompt to continue past the
limit; the telemetry hook cancels that prompt as it opens, so the cap cannot be
renewed through a conversation and the GitHub channel posts no prompt. Exhaustion publishes an
`action_required` Check with measured usage and the configured cap, publishes
no partial verdict, and never retries automatically. Input telemetry also
evaluates 2M, 3M, 4M, and 6M comparison thresholds during the provisional
rollout.
