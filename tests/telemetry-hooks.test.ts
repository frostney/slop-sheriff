import { expect, spyOn, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import { streamText } from "ai";
import * as chatAdapter from "../src/github/chat-adapter";
import { reviewContextAttributes } from "../src/github/trusted-context";
import type { HookContext } from "eve/hooks";
import { ContextContainer, contextStorage, deserializeContext, serializeContext } from "./fixtures/eve-context";
import { RecordedSession, type RecordedEvent } from "./fixtures/v27-session";
import { reviewRouteState } from "../agent/lib/review-route";
import { ownBudgetPrompt } from "../src/review/execution-budget";
// Eve's own builder for a session's budget prompt.
import { createSessionLimitContinuationRequest } from "../node_modules/eve/dist/src/harness/hitl/budget-request.js";
import { turnModelCalls } from "../agent/lib/model-runs";
import telemetry from "../agent/hooks/telemetry";
import { reviewGatewayModel } from "../src/models/gateway-routing";
import recorded from "./fixtures/gateway-routing-2026-11-30.json";

type Hook = typeof telemetry;
type Handler = (event: RecordedEvent, ctx: HookContext) => unknown;

function dispatch(hook: Hook, event: RecordedEvent, ctx: HookContext): unknown {
  const handler = (hook.events as Record<string, Handler | undefined> | undefined)?.[event.type];
  return handler?.(event, ctx);
}

/** Records one event and runs the hook on it with the session as of that event. */
async function record(
  hook: Hook,
  session: RecordedSession,
  ctx: () => HookContext,
  type: string,
  data: Record<string, unknown>,
  scope?: Record<string, string>,
): Promise<void> {
  const event = session.record(type, data, scope);
  await dispatch(hook, event, ctx());
}

/** A model run's events, each dispatched to the hook as it is recorded. */
async function modelRun(
  hook: Hook,
  session: RecordedSession,
  ctx: () => HookContext,
  turnId: string,
  runId: string,
  run: { readonly modelId: string; readonly generationId?: string; readonly usage: Record<string, number> },
): Promise<void> {
  const scope = { turnId, runId };
  await record(hook, session, ctx, "model.requested", { runId, owner: { turnId } }, scope);
  await record(hook, session, ctx, "model.started", { runId, modelId: run.modelId, attempt: 0 }, scope);
  await record(hook, session, ctx, "model.settled", {
    runId, outcome: "completed", finishReason: "stop", ...run.generationId ? { generationId: run.generationId } : {},
  }, scope);
  await record(hook, session, ctx, "usage.recorded", { owner: { runId }, kind: "model", usage: run.usage }, { turnId });
}

function captureLogs() {
  const logged: Record<string, unknown>[] = [];
  const spy = spyOn(console, "info").mockImplementation((value) => { logged.push(JSON.parse(String(value))); });
  return { logged, restore: () => spy.mockRestore() };
}

const lane = { role: "lane" as const, axis: "engineering-quality" as const, attempt: 1 };

test("logs each completed model run of a turn once, with its route, usage and the turn's budget", async () => {
  const { logged, restore } = captureLogs();
  try {
    const session = new RecordedSession();
    const ctx = () => session.context({ sessionId: "lane-session", channelKind: "subagent", parent: true });
    await contextStorage.run(new ContextContainer(), async () => {
      reviewRouteState.update(() => lane);
      await record(telemetry, session, ctx, "turn.started", { turnId: "turn_0", cause: {}, follows: null }, { turnId: "turn_0" });
      await modelRun(telemetry, session, ctx, "turn_0", "run_0", {
        modelId: "openai/gpt-6.2-sol",
        usage: { inputTokens: 120, outputTokens: 8, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: 0.01 },
      });
      await modelRun(telemetry, session, ctx, "turn_0", "run_1", {
        modelId: "openai/gpt-6.2-sol",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      const settled = session.record("turn.settled", { turnId: "turn_0", outcome: "cancelled" }, { turnId: "turn_0" });
      await dispatch(telemetry, settled, ctx());
      // A replayed terminal event logs nothing again.
      await dispatch(telemetry, settled, ctx());
    });
    const models = logged.filter((record) => record.event === "known-good-review.model.completed");
    expect(models.map(({ stepIndex, requestedModel, phase, reviewAxis, attempt }) =>
      ({ stepIndex, requestedModel, phase, reviewAxis, attempt }))).toEqual([0, 1].map((stepIndex) => ({
      stepIndex, requestedModel: "openai/gpt-6.2-sol", phase: "fresh-axes", reviewAxis: "engineering-quality", attempt: 1,
    })));
    // Measured zeros stay zero, and a cost the provider did not report is unknown.
    expect(models[0]).toMatchObject({ inputTokens: 120, outputTokens: 8, cacheReadTokens: 20, costUsd: 0.01 });
    expect(models[1]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null });
    const budgets = logged.filter((record) => record.event === "known-good-review.budget.completed");
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({ modelSteps: 2, inputTokens: 120, outputTokens: 8 });
  } finally {
    restore();
  }
});

test("a compaction summary inside a turn is logged as compaction and does not count as a step", async () => {
  const { logged, restore } = captureLogs();
  try {
    const session = new RecordedSession();
    const ctx = () => session.context({ sessionId: "compacting-lane", channelKind: "subagent", parent: true });
    await contextStorage.run(new ContextContainer(), async () => {
      reviewRouteState.update(() => lane);
      const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
      await modelRun(telemetry, session, ctx, "turn_0", "run_0", { modelId: "openai/gpt-6.2-sol", usage });
      // Eve summarizes for compaction in a run its context change owns.
      const summary = { turnId: "turn_0", runId: "run_1", changeId: "change_0" };
      await record(telemetry, session, ctx, "context.started", { changeId: "change_0", kind: "compaction", turnId: "turn_0" }, { turnId: "turn_0", changeId: "change_0" });
      await record(telemetry, session, ctx, "model.requested", { runId: "run_1", owner: { changeId: "change_0" } }, summary);
      await record(telemetry, session, ctx, "model.started", { runId: "run_1", modelId: "openai/gpt-6.2-sol", attempt: 0 }, summary);
      await record(telemetry, session, ctx, "model.settled", { runId: "run_1", outcome: "completed", finishReason: "stop" }, summary);
      await record(telemetry, session, ctx, "usage.recorded", { owner: { runId: "run_1" }, kind: "model", usage }, { turnId: "turn_0" });
      // The window counts the turn's own calls only.
      expect(turnModelCalls(session.view, "turn_0").map((run) => run.runId)).toEqual(["run_0"]);
      await modelRun(telemetry, session, ctx, "turn_0", "run_2", { modelId: "openai/gpt-6.2-sol", usage });
      await record(telemetry, session, ctx, "turn.settled", { turnId: "turn_0", outcome: "cancelled" }, { turnId: "turn_0" });
    });
    const models = logged.filter((record) => record.event === "known-good-review.model.completed");
    expect(models.map(({ telemetryId, stepIndex, phase }) => ({ telemetryId, stepIndex, phase }))).toEqual([
      { telemetryId: "run_0", stepIndex: 0, phase: "fresh-axes" },
      { telemetryId: "run_1", stepIndex: 1, phase: "compaction" },
      { telemetryId: "run_2", stepIndex: 1, phase: "fresh-axes" },
    ]);
    // The turn's budget record counts its two steps, and the summary's tokens.
    const budgets = logged.filter((record) => record.event === "known-good-review.budget.completed");
    expect(budgets).toEqual([expect.objectContaining({ modelSteps: 2, compactionSummaries: 1, inputTokens: 30, outputTokens: 3 })]);
  } finally {
    restore();
  }
});

test("a run's route and generation survive worker turnover through the durable context", async () => {
  const { logged, restore } = captureLogs();
  let moduleIndex = 0;
  // A distinct module instance at each boundary reproduces Workflow worker turnover.
  const freshHook = async () =>
    (await import(`../agent/hooks/telemetry.ts?turnover=${moduleIndex++}`)).default as Hook;
  try {
    const session = new RecordedSession();
    const ctx = () => session.context({ sessionId: "turnover-session", channelKind: "subagent", parent: true });
    let serialized: Record<string, unknown> = {};
    const step = async (work: (hook: Hook) => Promise<void>) => {
      const context = await deserializeContext(structuredClone(serialized));
      const hook = await freshHook();
      await contextStorage.run(context, () => work(hook));
      serialized = serializeContext(context);
    };
    await step(async () => { reviewRouteState.update(() => lane); });
    await step(async (hook) => {
      await record(hook, session, ctx, "model.requested", { runId: "run_0", owner: { turnId: "turn_0" } }, { turnId: "turn_0", runId: "run_0" });
      await record(hook, session, ctx, "model.started", { runId: "run_0", modelId: "openai/gpt-6.2-sol", attempt: 0 }, { turnId: "turn_0", runId: "run_0" });
    });
    // The route changes after the run started; the run keeps the route it served.
    await step(async () => { reviewRouteState.update(() => ({ role: "scout", attempt: 0 })); });
    await step(async (hook) => {
      await record(hook, session, ctx, "model.settled", { runId: "run_0", outcome: "completed", finishReason: "stop" }, { turnId: "turn_0", runId: "run_0" });
      await record(hook, session, ctx, "usage.recorded", {
        owner: { runId: "run_0" }, kind: "model", usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }, { turnId: "turn_0" });
    });
    await step(async (hook) => {
      await record(hook, session, ctx, "turn.settled", { turnId: "turn_0", outcome: "cancelled" }, { turnId: "turn_0" });
    });
    expect(logged.filter((record) => record.event === "known-good-review.model.completed")).toEqual([
      expect.objectContaining({ requestedModel: "openai/gpt-6.2-sol", reviewAxis: "engineering-quality", attempt: 1 }),
    ]);
  } finally {
    restore();
  }
});

test("a failed model run is logged with its error code", async () => {
  const { logged, restore } = captureLogs();
  try {
    const session = new RecordedSession();
    const ctx = () => session.context({ sessionId: "failed-run", channelKind: "subagent", parent: true });
    await contextStorage.run(new ContextContainer(), async () => {
      reviewRouteState.update(() => lane);
      const scope = { turnId: "turn_0", runId: "run_0" };
      await record(telemetry, session, ctx, "model.started", { runId: "run_0", modelId: "openai/gpt-6.2-sol", attempt: 0 }, scope);
      await record(telemetry, session, ctx, "model.settled", {
        runId: "run_0", outcome: "failed", error: { code: "MODEL_CALL_FAILED", message: "fixture" },
      }, scope);
    });
    expect(logged.find((record) => record.event === "known-good-review.model.failed")).toMatchObject({
      runId: "run_0", requestedModel: "openai/gpt-6.2-sol", reviewAxis: "engineering-quality", code: "MODEL_CALL_FAILED",
    });
  } finally {
    restore();
  }
});

test("an over-budget review cancels the prompt as it opens and publishes the budget check", async () => {
  const session = new RecordedSession();
  const reasons: (string | undefined)[] = [];
  const checks: { readonly method: string; readonly body: Record<string, unknown> }[] = [];
  const octokit = new Octokit({ request: { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const respond = (body: unknown) => Object.defineProperty(Response.json(body), "url", { value: url.href });
    if (url.pathname.endsWith("/check-runs") && (init?.method ?? "GET") === "GET") return respond({ total_count: 0, check_runs: [] });
    if (url.pathname.endsWith("/check-runs")) {
      checks.push({ method: init?.method ?? "GET", body: JSON.parse(String(init?.body)) });
      return respond({ id: 1, html_url: "https://github.com/acme/widget/runs/1" });
    }
    // The failure envelope needs review state this test does not provide.
    return respond({ message: "Not Found" });
  } } });
  const adapter = spyOn(chatAdapter, "githubAdapter").mockReturnValue(
    { octokit } as unknown as ReturnType<typeof chatAdapter.githubAdapter>,
  );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const hook = (await import(`../agent/hooks/telemetry.ts?${"budget"}`)).default as Hook;
  try {
    const ctx = () => session.context({
      sessionId: "budget-session", channelKind: "channel:github", cancel: (reason) => { reasons.push(reason); },
      attributes: {
        repository: "acme/widget", installation_id: "1", pull_request_number: "7",
        [reviewContextAttributes.plan]: JSON.stringify({
          kind: "full", reason: "initial", delaySeconds: 0, activeAxes: ["deduplication"], selectedFindingIds: [], baselineHead: null,
        }),
        [reviewContextAttributes.reviewFiles]: "[]",
        [reviewContextAttributes.baseSha]: "a".repeat(40), [reviewContextAttributes.headSha]: "b".repeat(40),
        [reviewContextAttributes.repositoryId]: "R_widget", [reviewContextAttributes.repositoryCreatedAt]: "0",
        [reviewContextAttributes.patchFingerprint]: "c".repeat(64),
      },
    });
    await contextStorage.run(new ContextContainer(), async () => {
      await record(hook, session, ctx, "turn.started", { turnId: "turn_0", cause: {}, follows: null }, { turnId: "turn_0" });
      await record(hook, session, ctx, "usage.recorded", {
        owner: { runId: "run_0" }, kind: "model",
        usage: { inputTokens: 1_000, outputTokens: 600_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }, { turnId: "turn_0" });
      const prompt = {
        kind: "budget", prompt: "Continue?", options: [{ id: "approve", label: "Continue" }, { id: "deny", label: "Stop" }],
      };
      // A prompt a child relayed is left to the child.
      await record(hook, session, ctx, "interaction.opened", {
        interactionId: "relayed", subject: { turnId: "turn_0" }, request: prompt,
        origin: { sessionId: "child", interactionId: "child-budget" },
      }, { turnId: "turn_0" });
      expect(reasons).toEqual([]);
      await record(hook, session, ctx, "interaction.opened", {
        interactionId: "budget-1", subject: { turnId: "turn_0" }, request: prompt,
      }, { turnId: "turn_0" });
      expect(reasons).toEqual(["The review execution budget is exhausted."]);
      await record(hook, session, ctx, "turn.settled", { turnId: "turn_0", outcome: "cancelled" }, { turnId: "turn_0" });
    });
    const aggregate = checks.find((check) => check.body.name === "slop-sheriff");
    expect(aggregate?.body).toMatchObject({ status: "completed", conclusion: "action_required" });
    const summary = String((aggregate?.body.output as { summary?: string } | undefined)?.summary);
    expect(summary).toContain("Budget axis: **output**");
    expect(summary).toContain("Measured usage: **600,000 tokens**");
    expect(summary).toContain("Configured cap: **512,000 tokens**");
  } finally {
    adapter.mockRestore();
    errors.mockRestore();
  }
});

test("a paused review whose budget prompt went unanswered is cancelled, and a relayed one is left to the child", async () => {
  // Eve does not rerun hooks for an event saved before an interruption, so the
  // prompt can open without this hook seeing it; the pause still stops it.
  const session = new RecordedSession();
  const reasons: (string | undefined)[] = [];
  const hook = (await import(`../agent/hooks/telemetry.ts?${"paused"}`)).default as Hook;
  const ctx = () => session.context({
    sessionId: "paused-session", channelKind: "channel:github", cancel: (reason) => { reasons.push(reason); },
  });
  // Eve's own names: a relayed prompt keeps the child's.
  const own = createSessionLimitContinuationRequest({ sessionId: "paused-session", turnSequence: 0, windowIndex: 0 });
  const relayed = createSessionLimitContinuationRequest({ sessionId: "child-session", turnSequence: 0, windowIndex: 0 });
  await contextStorage.run(new ContextContainer(), async () => {
    await record(hook, session, ctx, "turn.started", { turnId: "turn_0", cause: {}, follows: null }, { turnId: "turn_0" });
    session.record("interaction.opened", {
      interactionId: relayed.interactionId, subject: { callId: "call_0" }, request: relayed.request,
      origin: { sessionId: "child-session", interactionId: relayed.interactionId },
    }, { turnId: "turn_0" });
    await record(hook, session, ctx, "turn.paused", { turnId: "turn_0", awaiting: [{ interactionId: relayed.interactionId }] }, { turnId: "turn_0" });
    expect(reasons).toEqual([]);
    expect(ownBudgetPrompt(session.view, "paused-session")).toBe(false);
    session.record("interaction.opened", {
      interactionId: own.interactionId, subject: { turnId: "turn_0" }, request: own.request,
    }, { turnId: "turn_0" });
    expect(ownBudgetPrompt(session.view, "paused-session")).toBe(true);
    await record(hook, session, ctx, "turn.paused", { turnId: "turn_0", awaiting: [{ interactionId: own.interactionId }] }, { turnId: "turn_0" });
    expect(reasons).toEqual(["The review execution budget is exhausted."]);
  });
});

test("names a resolved fallback's served model in both the routing and the completed record under one generation id", async () => {
  // One call the Gateway served from its fallback, as captured on 30 Nov 2026,
  // and the generation lookup naming the same served model.
  const generationId = recorded.primaryUnavailable.generationId;
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
    if (String(input).includes("/generation")) {
      // Answer only a lookup of this call's generation.
      if (new URL(String(input)).searchParams.get("id") !== generationId) return Response.json({}, { status: 404 });
      return Response.json({ data: {
        id: generationId, total_cost: 0.0001, upstream_inference_cost: 0.0001, usage: 0.0001,
        created_at: "2026-11-30T12:00:00.000Z", model: "anthropic/claude-haiku-5.5", is_byok: false,
        provider_name: "anthropic", streamed: true, finish_reason: "stop", latency: 100, generation_time: 400,
        native_tokens_prompt: 10, native_tokens_completion: 2, native_tokens_reasoning: 0,
        native_tokens_cached: 0, native_tokens_cache_creation: 0, billable_web_search_calls: 0,
      } });
    }
    return new Response([
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "OK" }, { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 2, text: 2 } },
        providerMetadata: { gateway: recorded.primaryUnavailable } },
    ].map(part => `data: ${JSON.stringify(part)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }, { preconnect: () => {} }));
  const { logged, restore } = captureLogs();
  const key = process.env.AI_GATEWAY_API_KEY;
  process.env.AI_GATEWAY_API_KEY = "fixture-key";
  try {
    const session = new RecordedSession();
    const ctx = () => session.context({ sessionId: "routing-session", channelKind: "subagent", parent: true });
    await contextStorage.run(new ContextContainer(), async () => {
      reviewRouteState.update(() => lane);
      // The routing middleware logs the call as it streams through the Gateway.
      const result = streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol"), prompt: "Reply." });
      expect(await result.text).toBe("OK");
      await modelRun(telemetry, session, ctx, "turn_0", "run_0", {
        modelId: "openai/gpt-6.2-sol",
        generationId: String((await result.providerMetadata)?.gateway?.generationId),
        usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      await record(telemetry, session, ctx, "turn.settled", { turnId: "turn_0", outcome: "cancelled" }, { turnId: "turn_0" });
    });
    const routing = logged.find((event) => event.event === "known-good-review.model.routing");
    const completed = logged.find((event) => event.event === "known-good-review.model.completed");
    expect(routing).toMatchObject({ generationId, requestedModel: "openai/gpt-6.2-sol", servedModel: "anthropic/claude-haiku-5.5", fallbackUsed: true });
    expect(completed).toMatchObject({ generationId, requestedModel: "openai/gpt-6.2-sol", actualModel: "anthropic/claude-haiku-5.5", fallbackUsed: true });
  } finally {
    fetcher.mockRestore();
    restore();
    if (key === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = key;
  }
});
