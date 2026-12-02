import { defineWorkflowTool, toolOutput, type WorkflowToolContext } from "eve/tools";
import { FatalError } from "eve/workflow";
import { orchestrateReview, reviewWorkflowInputSchema, type ReviewOrchestrationPlan } from "../../src/review/orchestration";
import { claimReviewOrchestration, dispatchReviewChild } from "../lib/review-dispatch";
import { laneCheckpointState, reviewOrchestrationPlan, specialistFirstAttemptContext, verifyReviewLaneReceipt } from "../lib/review-workflow";
import type { ReviewAxis } from "../../src/review/axes";
import type { LaneCheckpointState } from "../../src/review/policy";

export default defineWorkflowTool({
  description: "Run the application-owned lane and scout protocol for the trusted prepared review. Warms the shared lane prefix once per distinct lane model (best effort), then starts active axes concurrently, continues explicit checkpointed incomplete lanes, and enforces sixteen dispatches. Coordinator only. Actual terminal checkpoint validation and recovery remain required after completion.",
  inputSchema: reviewWorkflowInputSchema,
  async execute({ context }, ctx) {
    "use workflow";
    using _lock = await claimReviewOrchestration(ctx);
    const plan = await readPlan(ctx, context);
    return await orchestrateReview({
      plan,
      call: (dispatch) => dispatchReviewChild(ctx, dispatch),
      verifyLane: (raw, axis, attempt) => verifyLane(ctx, plan, raw, axis, attempt),
      checkpointState: (axis) => checkpointState(ctx, axis),
      firstAttemptContext: (axis) => firstAttemptContext(ctx, axis),
    });
  },
  toModelOutput: toolOutput.json,
});

async function readPlan(ctx: WorkflowToolContext, context: string) {
  "use step";
  return reviewOrchestrationPlan(ctx, context);
}

// A lane reads its checkpoint only when one exists, so the workflow looks first.
async function checkpointState(ctx: WorkflowToolContext, axis: ReviewAxis): Promise<LaneCheckpointState> {
  "use step";
  return laneCheckpointState(ctx, axis);
}

// A specialist lane's first attempt gets the obligations of the entries its bundle delivers.
async function firstAttemptContext(ctx: WorkflowToolContext, axis: ReviewAxis): Promise<string> {
  "use step";
  return specialistFirstAttemptContext(ctx, axis);
}

// Every child this call opens names the call as its parent, so the call id is
// the invocation the lane attests to; axis and attempt tell dispatches apart.
async function verifyLane(ctx: WorkflowToolContext, plan: ReviewOrchestrationPlan, raw: unknown, axis: ReviewAxis, attempt: number) {
  "use step";
  try {
    return verifyReviewLaneReceipt({ raw, axis, attempt, invocationId: ctx.callId, plan, secret: process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY });
  } catch (error) {
    throw new FatalError(error instanceof Error ? error.message : "Invalid review lane receipt");
  }
}
