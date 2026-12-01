import { defineState } from "eve/context";
import { runs } from "eve/events";
import type { DynamicModelContext } from "eve";
import type { ApprovalContext } from "eve/tools/approval";
import { reviewContextAttributes } from "../../src/github/trusted-context";
import type { ReviewRoute } from "../../src/models/routing";
import {
  closedReviewWindow,
  reviewWindowDenial,
  type ClosedReviewWindow,
} from "../../src/review/probe-window";

/**
 * The review window as of the session's latest model call. The dynamic model
 * writes it before each call, and the approval policy reads it for the calls
 * that model response requests.
 */
export const reviewWindowState = defineState<ClosedReviewWindow | null>(
  "known-good-review.review-window",
  () => null,
);

function reviewKind(raw: string | readonly string[] | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return (JSON.parse(raw) as { kind?: string }).kind;
  } catch {
    return undefined;
  }
}

/** Records whether a review window is closed for the coming model call. */
export function recordReviewWindow(ctx: DynamicModelContext, route: ReviewRoute): void {
  const stepIndex = ctx.turn ? runs(ctx.view, { turnId: ctx.turn.id }).length : 0;
  const window = closedReviewWindow({
    channelKind: ctx.channel.kind,
    reviewKind: reviewKind(ctx.session.auth.current?.attributes[reviewContextAttributes.plan]),
    childRole: ctx.channel.kind === "subagent" ? route.role : undefined,
    stepIndex,
  });
  reviewWindowState.update(() => window);
}

/**
 * The agent-wide approval policy: once a review window closes, calls that
 * would inspect more material are denied with the action the role must take.
 * Every other call keeps its own tool's decision.
 */
export function reviewWindowApproval(ctx: Pick<ApprovalContext, "toolName">) {
  return reviewWindowDenial(reviewWindowState.get(), ctx.toolName) ?? undefined;
}
