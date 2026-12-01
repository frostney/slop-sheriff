import type { Octokit } from "@octokit/rest";
import type { ReviewConfig } from "../../src/config/review-config";
import {
  pendingReviewPublication,
  publishReview,
  readLatestReviewState,
  reviewCheckOwner,
  validateReportPublicationIdentity,
} from "../../src/github/publication";
import type { TrustedGitHubContext } from "../../src/github/trusted-context";
import {
  reportAssemblyStateSchema,
  type ReportAssemblyState,
} from "../../src/review/report-assembly";
import {
  enqueueReviewMemory,
  normalizedReviewMemory,
} from "../../src/memory/client";

/** A retry whose admitted report is no longer the one to publish; nothing was written. */
export class StaleRetryError extends Error {
  override readonly name = "StaleRetryError";
}

export async function publishPendingReview(input: {
  readonly config: ReviewConfig;
  readonly context: TrustedGitHubContext;
  readonly octokit: Octokit;
  readonly staged?: ReportAssemblyState;
  /**
   * The staged report a publication-only retry admitted, with the failure
   * stage recorded then. Publication stops, writing nothing, if the stored
   * report, the failure envelope or the aggregate check's owner changed since.
   */
  readonly admitted?: {
    readonly stagedAt: string;
    readonly attempt?: string | undefined;
    readonly failedStage: string | null;
  };
}) {
  if (input.admitted) {
    const state = await readLatestReviewState(input.octokit, input.context);
    const current = state?.pendingPublication;
    if (!current || current.stagedAt !== input.admitted.stagedAt || current.attempt !== input.admitted.attempt ||
      (state?.failure?.failedStage ?? null) !== input.admitted.failedStage) {
      throw new StaleRetryError("The staged report or its failure changed after the retry admitted it");
    }
    if (input.admitted.attempt !== undefined &&
      await reviewCheckOwner(input.octokit, input.context) !== input.admitted.attempt) {
      throw new StaleRetryError("Another review attempt took over the checks after the retry admitted its report");
    }
  }
  const stored = input.staged
    ? null
    : await pendingReviewPublication({
        context: input.context,
        octokit: input.octokit,
      });
  const pending = stored ?? reportAssemblyStateSchema.parse(input.staged);
  validateReportPublicationIdentity(input.context, pending.identity);
  if (!pending.report) {
    throw new Error("No validated review report is pending publication");
  }
  const publication = await publishReview({
    config: input.config,
    context: input.context,
    octokit: input.octokit,
    report: pending.report,
  });
  const memory = await enqueueReviewMemory(
    normalizedReviewMemory({
      config: input.config,
      context: input.context,
      report: pending.report,
      reviewKind: pending.identity.planKind,
    }),
  );
  return { ...publication, memory };
}
