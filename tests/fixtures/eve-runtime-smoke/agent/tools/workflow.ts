import { defineWorkflowTool, toolOutput, type WorkflowToolContext } from "eve/tools";
import { createHook, FatalError, getWorkflowMetadata } from "eve/workflow";
import { orchestrateReview, reviewWorkflowInputSchema, type ReviewOrchestrationPlan } from "../../../../../src/review/orchestration";
import { verifyReviewLaneReceipt } from "../../../../../agent/lib/review-workflow";
import type { ReviewAxis } from "../../../../../src/review/axes";
import { activeAxes, identity } from "../lib/orchestration";

export default defineWorkflowTool({
  description: "Exercise the production authored review protocol with synthetic authority.",
  inputSchema: reviewWorkflowInputSchema,
  async execute({ context }, ctx) {
    "use workflow";
    if (ctx.session.parent) throw new FatalError("Only the review coordinator can orchestrate lanes");
    using lock = createHook({ token: `known-good-review:orchestration:${ctx.session.id}` });
    if (await lock.getConflict()) throw new FatalError("Another workflow owns this review orchestration");
    const plan = await fixturePlan(ctx, context);
    const runId = getWorkflowMetadata().workflowRunId;
    if (typeof runId !== "string") throw new FatalError("Missing workflow run identity");
    return await orchestrateReview({ plan, invocationPrefix: runId,
      call: async (dispatch) => {
        const response = await ctx.agent("agent").send(dispatch.message, {
          outputSchema: dispatch.outputSchema,
          signal: ctx.abortSignal,
        });
        const result = await response.result();
        if (result.status !== "completed") throw new Error(`Review child ${dispatch.key} ${result.status}`);
        return result.data;
      },
      verifyLane: (raw, axis, attempt) => verifyLane(ctx, plan, raw, axis, attempt),
    });
  },
  toModelOutput: toolOutput.json,
});
async function fixturePlan(ctx: WorkflowToolContext, context: string): Promise<ReviewOrchestrationPlan> {
  "use step";
  return { ...identity, rootSessionId: ctx.session.id, activeAxes, commonPrefix: `KGR-EVAL-AUTHORED-CHILD ${context}` };
}
// Every child this call opens names the call as its parent, so the call id is
// the invocation the lane attests to; axis and attempt tell dispatches apart.
async function verifyLane(ctx: WorkflowToolContext, plan: ReviewOrchestrationPlan, raw: unknown, axis: ReviewAxis, attempt: number) {
  "use step";
  return verifyReviewLaneReceipt({ raw, axis, attempt, invocationId: ctx.callId, plan, secret: "1".repeat(64) });
}
