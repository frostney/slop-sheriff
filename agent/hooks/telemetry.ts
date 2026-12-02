import { defineState } from "eve/context";
import { call, interaction, runs, usage } from "eve/events";
import { forgetSummaryRuns, isSummaryRun, recordModelRequest } from "../lib/model-runs";
import { recordTurnUsage, summarizeTurnUsage, type TurnUsageState } from "../../src/telemetry/turn-usage";
import { getReviewEvidenceSandbox } from "../lib/evidence-sandbox";
import { defineHook, type HookContext } from "eve/hooks";
import { githubAdapter } from "../../src/github/chat-adapter";
import {
  publishBudgetExhaustedCheck,
  publishFailClosedCheck,
  writeReviewFailureState,
} from "../../src/github/publication";
import {
  reviewContextAttributes,
  trustedGitHubContext,
} from "../../src/github/trusted-context";
import { memoryPolicyHash } from "../../src/memory/policy";
import type { ReviewRoute } from "../../src/models/routing";
import { reviewRouteState } from "../lib/review-route";
import { shadowInputExceedances } from "../../src/telemetry/budget-policy";
import {
  gatewayTelemetryIdentity,
  reconcileGatewayTelemetry,
  type PendingGatewayTelemetry,
  type ReconciledGatewayTelemetry,
} from "../../src/telemetry/gateway-reconciliation";
import { ownsReviewLifecycle } from "../../src/review/execution-session";
import { exhaustedBudget, ownBudgetPrompt, reviewSessionNewInputTokens } from "../../src/review/execution-budget";
import { readLaneCheckpoint } from "../../src/review/lane-checkpoint";
import {
  advanceReviewRecovery,
  buildReviewFailureEnvelope,
  reviewRecoveryStateSchema,
  type ReviewFailureEnvelope,
  type ReviewRecoveryState,
} from "../../src/review/recovery";
import {
  currentRecoveryState,
  recoveryStateFromAuth,
  reviewRecoveryState,
} from "../lib/review-recovery";
import {
  currentReviewReportState,
  reportAssemblyIdentityFromAuth,
  reviewReportState,
} from "../lib/review-report";
import { currentLaneCheckpointIdentity } from "../lib/review-evidence";
import {
  enqueueGatewayTelemetry,
  pendingGatewayTelemetry,
} from "../lib/gateway-telemetry";
import { beginReportAssembly } from "../../src/review/report-assembly";

// What each model run was asked for, recorded when it starts: the run's
// requested model and the review route it served.
const runRoutes = defineState<Readonly<Record<
  string,
  { readonly requestedModel: string; readonly route: ReviewRoute }
>>>("known-good-review.run-routes.v1", () => ({}));
// Gateway generation ids, recorded when each run settles.
const runGenerations = defineState<Readonly<Record<string, string>>>(
  "known-good-review.run-generations.v1", () => ({}),
);
const publishedTurnId = defineState<string | null>(
  "known-good-review.published-turn.v1", () => null,
);
const turnUsage = defineState<TurnUsageState | null>(
  "known-good-review.turn-usage.v1", () => null,
);
// Set when this hook cancelled the turn because the session ran out of budget.
const budgetExhausted = defineState<ReturnType<typeof exhaustedBudget>>(
  "known-good-review.budget-exhausted.v1", () => null,
);

function isLifecycleOwner(ctx: {
  readonly channel: { readonly kind?: string };
  readonly session: { readonly parent?: unknown };
}): boolean {
  return ownsReviewLifecycle({
    channelKind: ctx.channel.kind,
    hasParent: ctx.session.parent !== undefined,
  });
}

function executionRoute(channelKind: string | undefined): ReviewRoute {
  if (channelKind !== "subagent") {
    return { role: "coordinator", attempt: 0 };
  }
  return reviewRouteState.get() ?? { role: "coordinator", attempt: 0 };
}

function reviewAxis(route: ReviewRoute): string {
  if (route.role === "lane" || route.role === "warm") return route.axis;
  return route.role;
}

function reviewPhase(route: ReviewRoute): string {
  if (route.role === "lane") return "fresh-axes";
  if (route.role === "warm") return "cache-warm";
  if (route.role === "revalidation") return "revalidation";
  if (route.role === "scout") return "axis-investigation";
  return "coordination";
}

function logCompletedModel(
  observation: PendingGatewayTelemetry,
  generation: ReconciledGatewayTelemetry | null,
): void {
  // This record takes the served model only from the Gateway generation
  // lookup, because the SDK reports the requested model id even after a
  // Gateway fallback. A call without a generationId is logged at once with no
  // served model; calls with one wait for the lookup. A routing record, where
  // the call produced one, carries the same generationId, and its
  // `fallbackUsed` is the one to use (docs/architecture.md).
  const actualModel = generation?.actualModel ?? null;
  console.info(
    JSON.stringify({
      event: "known-good-review.model.completed",
      telemetryId: gatewayTelemetryIdentity(observation),
      sessionId: observation.sessionId,
      turnId: observation.turnId,
      stepIndex: observation.stepIndex,
      reviewKind: observation.reviewKind,
      phase: observation.phase,
      reviewAxis: observation.reviewAxis,
      attempt: observation.attempt,
      memoryPolicyHash: observation.memoryPolicyHash,
      requestedModel: observation.requestedModel,
      actualModel,
      fallbackUsed: actualModel === null ? null : actualModel !== observation.requestedModel,
      provider: generation?.provider ?? null,
      generationId: observation.generationId || null,
      inputTokens: generation?.inputTokens ?? observation.inputTokens,
      outputTokens: generation?.outputTokens ?? observation.outputTokens,
      cacheReadTokens:
        generation?.cacheReadTokens ?? observation.cacheReadTokens,
      cacheWriteTokens:
        generation?.cacheWriteTokens ?? observation.cacheWriteTokens,
      costUsd: generation?.costUsd ?? observation.costUsd,
      sdkCostUsd: generation === null ? observation.costUsd : generation.sdkCostUsd,
      gatewayNativeUsage: generation?.gatewayNativeUsage ?? null,
      durationMs: generation?.durationMs ?? null,
      latencyMs: generation?.latencyMs ?? null,
      outcome: "succeeded",
    }),
  );
}

async function reconcilePendingGatewayTelemetry(
  boundary: string,
): Promise<void> {
  try {
    const current = pendingGatewayTelemetry.get();
    if (current.length === 0) return;
    const selectedIds = new Set(current.map(gatewayTelemetryIdentity));
    const reconciliation = await reconcileGatewayTelemetry({
      pending: current,
    });
    for (const generation of reconciliation.resolved) {
      logCompletedModel(generation, generation);
    }
    for (const diagnostic of reconciliation.diagnostics) {
      console.warn(
        JSON.stringify({
          event: "known-good-review.telemetry.reconciliation_pending",
          boundary,
          ...diagnostic,
        }),
      );
    }
    pendingGatewayTelemetry.update((latest) => [
      ...latest.filter(
        (observation) =>
          !selectedIds.has(gatewayTelemetryIdentity(observation)),
      ),
      ...reconciliation.pending,
    ]);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "known-good-review.telemetry.reconciliation_failed",
        boundary,
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
  }
}

function recordModelObservation(observation: PendingGatewayTelemetry): void {
  const previous = turnUsage.get();
  const next = recordTurnUsage(previous, observation);
  if (next === previous) return;
  turnUsage.update(() => next);
  if (observation.generationId) enqueueGatewayTelemetry(observation);
  else logCompletedModel(observation, null);
}

/**
 * Records every completed model run of the turn once, from the session's own
 * view: its usage, Gateway generation and the route it served.
 */
function recordTurnRuns(ctx: HookContext, turnId: string): void {
  const routes = runRoutes.get();
  const generations = runGenerations.get();
  let modelCalls = 0;
  for (const run of runs(ctx.view, { turnId })) {
    // A compaction summary is logged under the turn but is not one of its steps.
    const summary = isSummaryRun(run.runId);
    const stepIndex = summary ? modelCalls : modelCalls++;
    if (run.status !== "settled" || run.outcome !== "completed") continue;
    const step = routes[run.runId];
    const route = step?.route ?? executionRoute(ctx.channel.kind);
    recordModelObservation({
      eventId: run.runId,
      sessionId: ctx.session.id,
      turnId,
      stepIndex,
      generationId: generations[run.runId] ?? "",
      reviewKind: reviewKind(ctx.session.auth.current?.attributes ?? {}),
      phase: summary ? "compaction" : reviewPhase(route),
      reviewAxis: reviewAxis(route),
      attempt: route.attempt,
      memoryPolicyHash: memoryPolicyHash(),
      requestedModel: step?.requestedModel ?? run.modelId ?? "unknown",
      inputTokens: run.usage?.inputTokens ?? null,
      outputTokens: run.usage?.outputTokens ?? null,
      cacheReadTokens: run.usage?.cacheReadTokens ?? null,
      cacheWriteTokens: run.usage?.cacheWriteTokens ?? null,
      costUsd: run.usage?.costUsd ?? null,
    });
  }
}

function symbolicErrorClass(value: string): string {
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 64);
  return /^[A-Z]/.test(normalized)
    ? normalized
    : `TURN_${normalized}`.slice(0, 64);
}

async function recoveryWithObservedAxes(
  ctx: HookContext,
): Promise<ReviewRecoveryState> {
  let recovery = currentRecoveryState(ctx.session.auth.current);
  const trusted = trustedGitHubContext(ctx.session.auth.current);
  if (!trusted.patchFingerprint) {
    throw new Error("Trusted review recovery is missing patch identity");
  }
  const sandbox = await getReviewEvidenceSandbox(ctx);
  const checkpointIdentity = await currentLaneCheckpointIdentity(
    ctx.session.auth.current,
    sandbox,
  );
  const completedAxes: typeof recovery.completedAxes = [];
  for (const axis of recovery.activeAxes) {
    const checkpoint = await readLaneCheckpoint(
      sandbox,
      checkpointIdentity,
      axis,
    );
    if (checkpoint?.status === "complete") completedAxes.push(axis);
  }
  recovery =
    recovery.stage === "started" &&
    completedAxes.length === recovery.activeAxes.length
      ? advanceReviewRecovery(recovery, {
          completedAxes,
          stage: "axes-complete",
        })
      : reviewRecoveryStateSchema.parse({ ...recovery, completedAxes });
  reviewRecoveryState.update(() => recovery);
  return recovery;
}

async function failureEnvelope(
  ctx: HookContext,
  turnId: string,
  errorClass: string,
  retryEligible?: boolean,
): Promise<ReviewFailureEnvelope> {
  const diagnostics = currentReviewReportState(
    ctx.session.auth.current,
  ).diagnostics;
  return buildReviewFailureEnvelope({
    ...(diagnostics.length === 0 ? {} : { diagnostics }),
    errorClass: symbolicErrorClass(errorClass),
    recovery: await recoveryWithObservedAxes(ctx),
    ...(retryEligible === undefined ? {} : { retryEligible }),
    run: { sessionId: ctx.session.id, turnId },
  });
}

async function observedFailureEnvelope(
  ctx: HookContext,
  turnId: string,
  errorClass: string,
  retryEligible?: boolean,
): Promise<ReviewFailureEnvelope | null> {
  try {
    return await failureEnvelope(ctx, turnId, errorClass, retryEligible);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "known-good-review.state.failure_envelope_unavailable",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  }
}

function failureSummary(failure: ReviewFailureEnvelope): string {
  const completed =
    failure.completedAxes.length > 0
      ? failure.completedAxes.join(", ")
      : "none";
  const diagnostics = failure.diagnostics?.map(
    (diagnostic) =>
      `${diagnostic.code} at ${diagnostic.path.length === 0 ? "<root>" : diagnostic.path.join(".")}`,
  );
  return [
    `Review execution stopped at ${failure.failedStage}.`,
    `Completed axes: ${completed}.`,
    `Recovery revision: ${failure.executionRevision}.`,
    `Retry eligible: ${failure.retryEligible ? "yes" : "no"}.`,
    `Error class: ${failure.errorClass}.`,
    ...(diagnostics && diagnostics.length > 0
      ? [`Schema diagnostics: ${diagnostics.join(", ")}.`]
      : []),
  ].join(" ");
}

async function persistFailureEnvelope(
  context: ReturnType<typeof trustedGitHubContext>,
  failure: ReviewFailureEnvelope | null,
  octokit: ReturnType<typeof githubAdapter>["octokit"],
): Promise<boolean> {
  if (!failure) return false;
  try {
    await writeReviewFailureState({ context, failure, octokit });
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "known-good-review.state.failure_envelope_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return false;
  }
}

function logTurnUsage(sessionId: string, turnId: string): void {
  const state = turnUsage.get();
  if (!state || state.turnId !== turnId || state.completed) return;
  const usage = summarizeTurnUsage(state);
  turnUsage.update(() => ({ ...state, completed: true }));
  console.info(
    JSON.stringify({
      event: "known-good-review.budget.completed",
      sessionId,
      turnId,
      scope: "session-turn",
      ...usage,
      shadowInputExceedances: usage.inputTokens === null ? null : shadowInputExceedances(usage.inputTokens),
    }),
  );
}

function finishTurnTracking(ctx: HookContext, turnId: string, preservePublication = false): boolean {
  recordTurnRuns(ctx, turnId);
  logTurnUsage(ctx.session.id, turnId);
  const turnRuns = new Set(runs(ctx.view, { turnId }).map((run) => run.runId));
  const forget = <T>(current: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(current).filter(([runId]) => !turnRuns.has(runId)));
  runRoutes.update(forget);
  runGenerations.update(forget);
  forgetSummaryRuns(turnRuns);
  const published = publishedTurnId.get() === turnId;
  if (published && !preservePublication) publishedTurnId.update(() => null);
  return published;
}

function reviewKind(
  attributes: Readonly<Record<string, string | readonly string[]>>,
) {
  const raw = attributes[reviewContextAttributes.plan];
  if (typeof raw !== "string") return "unknown";
  try {
    const parsed = JSON.parse(raw) as { kind?: string };
    return parsed.kind ?? raw;
  } catch {
    return raw;
  }
}

function parsedPlan(
  attributes: Readonly<Record<string, string | readonly string[]>>,
): { kind: string; reason?: string } | null {
  const raw = attributes[reviewContextAttributes.plan];
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as { kind?: string; reason?: string };
    return typeof parsed.kind === "string"
      ? {
          kind: parsed.kind,
          ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * A review never asks a person to continue past its budget: it stops and fails
 * closed, as it did before Eve offered the prompt.
 */
function stopOverBudget(ctx: HookContext): void {
  // Reviews never accept a continuation, so the window is the whole session.
  const { total } = usage(ctx.view);
  const exhausted = exhaustedBudget(total);
  budgetExhausted.update(() => exhausted ?? {
    axis: "input", usedTokens: total.inputTokens - total.cacheReadTokens, limit: reviewSessionNewInputTokens,
  });
  ctx.cancel("The review execution budget is exhausted.");
}

async function failTurn(
  ctx: HookContext,
  turnId: string,
  code: string,
): Promise<void> {
  const plan = parsedPlan(ctx.session.auth.current?.attributes ?? {});
  if (plan?.kind !== "full" && plan?.kind !== "delta") return;
  const route = executionRoute(ctx.channel.kind);
  try {
    const trusted = trustedGitHubContext(ctx.session.auth.current);
    const adapter = githubAdapter(trusted.installationId);
    const budget = budgetExhausted.get();
    const failure = await observedFailureEnvelope(ctx, turnId, code, budget ? false : undefined);
    const recoveryAvailable = await persistFailureEnvelope(trusted, failure, adapter.octokit);
    if (budget) {
      await publishBudgetExhaustedCheck({
        context: trusted,
        budgetAxis: budget.axis,
        reviewAxis: reviewAxis(route),
        usedTokens: budget.usedTokens,
        limit: budget.limit,
        octokit: adapter.octokit,
      });
    } else {
      await publishFailClosedCheck({
        context: trusted,
        message:
          failure && recoveryAvailable
            ? failureSummary(failure)
            : `Review execution failed closed (${symbolicErrorClass(code)}). Recovery state is unavailable; continuation is disabled.`,
        octokit: adapter.octokit,
      });
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "known-good-review.state.fail_closed_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
  }
}

async function failClosedUnpublished(ctx: HookContext, turnId: string): Promise<void> {
  const plan = parsedPlan(ctx.session.auth.current?.attributes ?? {});
  if (plan?.kind !== "full" && plan?.kind !== "delta") return;
  try {
    const trusted = trustedGitHubContext(ctx.session.auth.current);
    const adapter = githubAdapter(trusted.installationId);
    const failure = await observedFailureEnvelope(ctx, turnId, "WORKFLOW_INCOMPLETE");
    const recoveryAvailable = await persistFailureEnvelope(trusted, failure, adapter.octokit);
    await publishFailClosedCheck({
      context: trusted,
      message:
        failure && recoveryAvailable
          ? failureSummary(failure)
          : "Review execution completed without publishing a validated v2 findings artifact. Recovery state is unavailable; continuation is disabled.",
      octokit: adapter.octokit,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "known-good-review.state.fail_closed_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
  }
}

export default defineHook({
  events: {
    "turn.started"(_event, ctx) {
      budgetExhausted.update(() => null);
      if (!isLifecycleOwner(ctx)) return;
      const attributes = ctx.session.auth.current?.attributes ?? {};
      const plan = parsedPlan(attributes);
      if (plan?.kind !== "full" && plan?.kind !== "delta") return;
      if (
        attributes[reviewContextAttributes.event] === "review-control-response"
      ) {
        return;
      }
      reviewRecoveryState.update(() =>
        recoveryStateFromAuth(ctx.session.auth.current),
      );
      reviewReportState.update(() =>
        beginReportAssembly(
          reportAssemblyIdentityFromAuth(ctx.session.auth.current),
        ),
      );
    },
    "call.settled"(event, ctx) {
      const observed = call(ctx.view, event.data.callId);
      const started = observed?.startedAt ? Date.parse(observed.startedAt) : NaN;
      const ended = observed?.endedAt ? Date.parse(observed.endedAt) : NaN;
      console.info(JSON.stringify({
        event: "known-good-review.action.completed",
        sessionId: ctx.session.id,
        turnId: observed?.turnId ?? null,
        name: observed?.name ?? null,
        kind: observed?.kind ?? null,
        durationMs: Number.isFinite(started) && Number.isFinite(ended) ? ended - started : null,
        outcome: event.data.outcome,
      }));
      if (event.data.outcome === "completed" && observed?.kind === "tool" && observed.name === "publish_review") {
        if (observed?.turnId) publishedTurnId.update(() => observed.turnId ?? null);
        const recovery = reviewRecoveryState.get();
        if (recovery?.stage === "report-reconciled") {
          reviewRecoveryState.update(() =>
            advanceReviewRecovery(recovery, { stage: "published" }),
          );
        }
      }
    },
    "model.requested"(event) {
      recordModelRequest(event.data);
    },
    "model.started"(event, ctx) {
      // A retried attempt keeps its run; the first attempt's route stands.
      if (runRoutes.get()[event.data.runId]) return;
      runRoutes.update((current) => ({
        ...current,
        [event.data.runId]: {
          requestedModel: event.data.modelId,
          route: executionRoute(ctx.channel.kind),
        },
      }));
    },
    "model.settled"(event, ctx) {
      const { runId, generationId, outcome } = event.data;
      if (generationId) {
        runGenerations.update((current) => ({ ...current, [runId]: generationId }));
      }
      if (outcome !== "failed") return;
      const step = runRoutes.get()[runId];
      const route = step?.route ?? executionRoute(ctx.channel.kind);
      console.info(
        JSON.stringify({
          event: "known-good-review.model.failed",
          sessionId: ctx.session.id,
          turnId: event.scope?.turnId ?? null,
          runId,
          reviewKind: reviewKind(ctx.session.auth.current?.attributes ?? {}),
          phase: reviewPhase(route),
          reviewAxis: reviewAxis(route),
          attempt: route.attempt,
          memoryPolicyHash: memoryPolicyHash(),
          requestedModel: step?.requestedModel ?? "unknown",
          actualModel: null,
          fallbackUsed: null,
          code: event.data.error?.code ?? null,
          outcome: "failed",
        }),
      );
    },
    "interaction.opened"(event, ctx) {
      // A prompt a child relayed is the child's own, which this hook cancels there.
      if (event.data.origin !== undefined) return;
      if (interaction(ctx.view, event.data.interactionId)?.request.kind !== "budget") return;
      stopOverBudget(ctx);
    },
    "turn.paused"(_event, ctx) {
      // Eve does not rerun a hook for an event saved before an interruption,
      // so a missed cancel above would leave the turn paused for good.
      if (ownBudgetPrompt(ctx.view, ctx.session.id)) stopOverBudget(ctx);
    },
    async "turn.settled"(event, ctx) {
      const { turnId, outcome } = event.data;
      const published = finishTurnTracking(ctx, turnId, outcome === "completed");
      // Every session's runs are reconciled when its turn ends, lanes included.
      await reconcilePendingGatewayTelemetry("turn.settled");
      if (!isLifecycleOwner(ctx)) return;
      if (outcome === "failed") {
        await failTurn(ctx, turnId, event.data.error?.code ?? "TURN_FAILED");
      } else if (outcome === "cancelled" && budgetExhausted.get()) {
        await failTurn(ctx, turnId, "SESSION_USAGE_LIMIT_REACHED");
      } else if (outcome === "completed" && !published) {
        await failClosedUnpublished(ctx, turnId);
      }
    },
    async "session.ended"(event, ctx) {
      // A session that fails outside a turn's end still logs the turn's runs.
      const turnId = event.data.cause && "turnId" in event.data.cause ? event.data.cause.turnId : undefined;
      if (typeof turnId === "string") finishTurnTracking(ctx, turnId);
      await reconcilePendingGatewayTelemetry("session.ended");
    },
  },
});
