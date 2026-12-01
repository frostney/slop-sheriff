import type { WorkflowToolContext } from "eve/tools";
import type { ReviewChildDispatch } from "../../src/review/orchestration";

// Runs inside the workflow body, so this module imports no Node.js APIs.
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
    outputSchema: dispatch.outputSchema,
    signal: ctx.abortSignal,
  });
  const result = await response.result();
  if (result.status !== "completed") {
    throw new Error(`Review child ${dispatch.key} ${result.status}${result.error ? `: ${result.error.message}` : ""}`);
  }
  return result.data;
}
