import type { WorkflowToolContext } from "eve/tools";
import { createHook, FatalError } from "eve/workflow";
import type { ReviewChildDispatch } from "../../src/review/orchestration";

// Runs inside the workflow body, so this module imports no Node.js APIs.

/**
 * Claims the session's review orchestration for this workflow run: only the
 * coordinator may run it, and only one run at a time. Dispose of the returned
 * lock when the run ends (`using`).
 */
export async function claimReviewOrchestration(
  ctx: Pick<WorkflowToolContext, "session">,
): Promise<Disposable> {
  if (ctx.session.parent) throw new FatalError("Only the review coordinator can orchestrate lanes");
  const lock = createHook({ token: `known-good-review:orchestration:${ctx.session.id}` });
  if (await lock.getConflict()) {
    lock.dispose();
    throw new FatalError("Another workflow owns this review orchestration");
  }
  // The hook itself is awaitable, so an async function must not return it.
  return { [Symbol.dispose]: () => lock.dispose() };
}
/**
 * Opens one child for a review dispatch and returns its structured result. Each
 * call opens a fresh root-copy session; Eve names the workflow call as its
 * parent, which is the invocation a lane attests to.
 */
export async function dispatchReviewChild(
  ctx: Pick<WorkflowToolContext, "agent" | "abortSignal">,
  dispatch: ReviewChildDispatch,
): Promise<unknown> {
  const response = await ctx.agent("agent").send(dispatch.message, {
    // A warm child returns nothing, so it has no schema to satisfy.
    ...(dispatch.outputSchema ? { outputSchema: dispatch.outputSchema } : {}),
    signal: ctx.abortSignal,
  });
  const result = await response.result();
  if (result.status !== "completed") {
    throw new Error(`Review ${dispatch.label} ${result.status}${result.error ? `: ${result.error.message}` : ""}`);
  }
  return result.data;
}
