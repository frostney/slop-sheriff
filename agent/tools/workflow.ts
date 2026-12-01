import { defineWorkflowTool, toolOutput, type WorkflowToolContext } from "eve/tools";
import { createHook, FatalError, getWorkflowMetadata } from "eve/workflow";
import { orchestrateReview, reviewWorkflowInputSchema, type ReviewOrchestrationPlan } from "../../src/review/orchestration";
import { reviewOrchestrationPlan, verifyReviewLaneReceipt } from "../lib/review-workflow";
import type { ReviewAxis } from "../../src/review/axes";

export default defineWorkflowTool({
  description: "Run the application-owned lane and scout protocol for the trusted prepared review. Starts active axes concurrently, continues explicit checkpointed incomplete lanes, and enforces sixteen dispatches. Coordinator only. Actual terminal checkpoint validation and recovery remain required after completion.",
  inputSchema: reviewWorkflowInputSchema,
  async execute({ context }, ctx) {
    "use workflow";
    if (ctx.session.parent) throw new FatalError("Only the review coordinator can orchestrate lanes");
    using lock = createHook({ token: `known-good-review:orchestration:${ctx.session.id}` });
    if (await lock.getConflict()) throw new FatalError("Another workflow owns this review orchestration");
    const plan = await readPlan(ctx, context);
    const runId = getWorkflowMetadata().workflowRunId;
    if (typeof runId !== "string") throw new FatalError("Workflow run identity is unavailable");
    return await orchestrateReview({
      plan, invocationPrefix: runId,
      call: async (dispatch) => {
        // Each dispatch opens its own root-copy session; the key stays the
        // application's identity for the lane's attested checkpoint.
        const response = await ctx.agent("agent").send(dispatch.message, {
          outputSchema: dispatch.outputSchema,
          signal: ctx.abortSignal,
        });
        const result = await response.result();
        if (result.status !== "completed") {
          throw new Error(`Review child ${dispatch.key} ${result.status}${result.error ? `: ${result.error.message}` : ""}`);
        }
        return result.data;
      },
      verifyLane: (raw, axis, attempt) => verifyLane(ctx, plan, raw, axis, attempt),
    });
  },
  toModelOutput: toolOutput.json,
});

async function readPlan(ctx: WorkflowToolContext, context: string) {
  "use step";
  return reviewOrchestrationPlan(ctx, context);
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
