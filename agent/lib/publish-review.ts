import type { Octokit } from "@octokit/rest";
import type { ReviewConfig } from "../../src/config/review-config";
import {
  pendingReviewPublication,
  publishReview,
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

export async function publishPendingReview(input: {
  readonly config: ReviewConfig;
  readonly context: TrustedGitHubContext;
  readonly octokit: Octokit;
  readonly staged?: ReportAssemblyState;
  /**
   * The staged report a publication-only retry admitted. Publication stops
   * if the stored report or the aggregate check's owner changed since.
   */
  readonly admitted?: { readonly stagedAt: string; readonly attempt?: string | undefined };
}) {
  const stored = input.staged
    ? null
    : await pendingReviewPublication({
        context: input.context,
        octokit: input.octokit,
      });
  if (input.admitted) {
    if (!stored || stored.stagedAt !== input.admitted.stagedAt || stored.attempt !== input.admitted.attempt) {
      throw new Error("The staged report changed after the retry admitted it");
    }
    if (input.admitted.attempt !== undefined &&
      await reviewCheckOwner(input.octokit, input.context) !== input.admitted.attempt) {
      throw new Error("Another review attempt took over the checks after the retry admitted its report");
    }
  }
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
