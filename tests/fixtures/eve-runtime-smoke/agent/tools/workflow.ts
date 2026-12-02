import { defineWorkflowTool, toolOutput, type WorkflowToolContext } from "eve/tools";
import { orchestrateReview, reviewWorkflowInputSchema, type ReviewOrchestrationPlan } from "../../../../../src/review/orchestration";
import { claimReviewOrchestration, dispatchReviewChild } from "../../../../../agent/lib/review-dispatch";
import { verifyReviewLaneReceipt } from "../../../../../agent/lib/review-workflow";
import type { ReviewAxis } from "../../../../../src/review/axes";
import { activeAxes, evidenceSandbox, identity } from "../lib/orchestration";
import { readLaneCheckpoint } from "../../../../../src/review/lane-checkpoint";
import type { LaneCheckpointState } from "../../../../../src/review/policy";

export default defineWorkflowTool({
  description: "Exercise the production authored review protocol with synthetic authority.",
  inputSchema: reviewWorkflowInputSchema,
  async execute({ context }, ctx) {
    "use workflow";
    using _lock = await claimReviewOrchestration(ctx);
    const plan = await fixturePlan(ctx, context);
    return await orchestrateReview({ plan,
      call: (dispatch) => dispatchReviewChild(ctx, dispatch),
      verifyLane: (raw, axis, attempt) => verifyLane(ctx, plan, raw, axis, attempt),
      checkpointState: (axis) => checkpointState(ctx, axis),
    });
  },
  toModelOutput: toolOutput.json,
});
async function fixturePlan(ctx: WorkflowToolContext, context: string): Promise<ReviewOrchestrationPlan> {
  "use step";
  return { ...identity, rootSessionId: ctx.session.id, activeAxes, warmGroups: [[...activeAxes]], commonPrefix: `KGR-EVAL-AUTHORED-CHILD ${context}` };
}
async function checkpointState(ctx: WorkflowToolContext, axis: ReviewAxis): Promise<LaneCheckpointState> {
  "use step";
  return (await readLaneCheckpoint(await evidenceSandbox(ctx), identity, axis))?.status ?? "none";
}
// Every child this call opens names the call as its parent, so the call id is
// the invocation the lane attests to; axis and attempt tell dispatches apart.
async function verifyLane(ctx: WorkflowToolContext, plan: ReviewOrchestrationPlan, raw: unknown, axis: ReviewAxis, attempt: number) {
  "use step";
  return verifyReviewLaneReceipt({ raw, axis, attempt, invocationId: ctx.callId, plan, secret: "1".repeat(64) });
}
