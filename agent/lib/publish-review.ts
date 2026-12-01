import type { Octokit } from "@octokit/rest";
import type { ReviewConfig } from "../../src/config/review-config";
import {
  pendingReviewPublication,
  publishReview,
  readLatestReviewState,
  reviewCheckOwner,
  validateReportPublicationIdentity,
} from "../../src/github/publication";
import type { ReviewState } from "../../src/github/review-state";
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
   * The staged record a publication-only retry admitted, and the failure
   * envelope recorded then. Publication reads the state once more and stops,
   * writing nothing, unless both are unchanged and the aggregate check still
   * names the admitted attempt; it then publishes that same record.
   */
  readonly admitted?: {
    readonly pending: NonNullable<ReviewState["pendingPublication"]>;
    readonly failure: ReviewState["failure"] | null;
  };
}) {
  let pending: NonNullable<ReviewState["pendingPublication"]> | ReportAssemblyState;
  if (input.admitted) {
    // A report retried with no failure envelope is bound to the stopped
    // attempt that owns the aggregate. Under a publication-stage envelope, the
    // envelope is what admits it, and the turn-failure writer leaves the
    // aggregate without an owner marker, as before attempts were recorded.
    const attempt = input.admitted.failure === null ? input.admitted.pending.attempt : undefined;
    let state: ReviewState | null;
    let owner: string | null = null;
    try {
      state = await readLatestReviewState(input.octokit, input.context);
      if (attempt !== undefined) owner = await reviewCheckOwner(input.octokit, input.context);
    } catch (error) {
      // Without the recheck the retry cannot tell whose checks they are.
      throw new StaleRetryError("The retry could not recheck its admitted report", { cause: error });
    }
    if (JSON.stringify(state?.pendingPublication ?? null) !== JSON.stringify(input.admitted.pending) ||
      JSON.stringify(state?.failure ?? null) !== JSON.stringify(input.admitted.failure)) {
      throw new StaleRetryError("The staged report or its failure changed after the retry admitted it");
    }
    if (attempt !== undefined && owner !== attempt) {
      throw new StaleRetryError("Another review attempt took over the checks after the retry admitted its report");
    }
    pending = input.admitted.pending;
  } else {
    pending = input.staged
      ? reportAssemblyStateSchema.parse(input.staged)
      : await pendingReviewPublication({
          context: input.context,
          octokit: input.octokit,
        });
  }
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
