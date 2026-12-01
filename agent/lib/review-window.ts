import { defineState } from "eve/context";
import { turnModelCalls } from "./model-runs";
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

/**
 * Records whether a review window is closed for the coming model call. A test
 * agent can stand in for a GitHub coordinator's review with `as`.
 */
export function recordReviewWindow(
  ctx: DynamicModelContext,
  route: ReviewRoute,
  as?: { readonly channelKind: string; readonly reviewKind: string },
): void {
  const stepIndex = ctx.turn ? turnModelCalls(ctx.view, ctx.turn.id).length : 0;
  const channelKind = as?.channelKind ?? ctx.channel.kind;
  const window = closedReviewWindow({
    channelKind,
    reviewKind: as?.reviewKind ?? reviewKind(ctx.session.auth.current?.attributes[reviewContextAttributes.plan]),
    childRole: channelKind === "subagent" ? route.role : undefined,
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
