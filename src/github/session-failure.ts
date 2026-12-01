import type { Octokit } from "@octokit/rest";
import { boundedText } from "./deterministic-presentation";
import {
  concludeRunningChecks,
  reviewCheckNames,
  settleFailedInitialReview,
  type UnconcludedCheck,
} from "./publication";

/** What failed in a session, from Eve's `session.ended` event (see failedSessionEvent). */
export interface FailedSessionEvent {
  readonly code: string;
  readonly details?: unknown;
  readonly message: string;
  readonly sessionId: string;
}

/**
 * The failure a `session.ended` event records, in the shape the handler and
 * its recorded production replay use, or `null` when the session ended
 * without failing.
 */
export function failedSessionEvent(
  data: {
    readonly outcome: string;
    readonly error?: { readonly code: string; readonly message: string; readonly id?: string };
  },
  sessionId: string,
): FailedSessionEvent | null {
  if (data.outcome !== "failed") return null;
  const error = data.error ?? { code: "SESSION_FAILED", message: "" };
  return {
    code: error.code,
    // Eve records the error class as its code; the comment names it from there.
    details: error.id === undefined ? {} : { errorId: error.id },
    message: error.message,
    sessionId,
  };
}

/** The persisted GitHub channel state of the failed session. */
export interface FailedSessionTarget {
  readonly headSha: string | null;
  readonly installationId: number | null;
  readonly owner: string;
  /**
   * The pull request the session reviews, when its state names one. Without
   * it no check can be told apart from another pull request's on the head.
   */
  readonly pullRequest: number | null;
  readonly repo: string;
  /** The review attempt the session runs (see withAcceptedReviewState). */
  readonly reviewAttempt: string | null;
}

function detailString(details: unknown, key: "errorId" | "name"): string | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const value = (details as Readonly<Record<string, unknown>>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * What the failure comment says to do next: rerun the review, publish the
 * report it already staged, or nothing, because another attempt is already
 * running, a verdict was published, the head moved or the pull request is a
 * draft.
 */
export type FailedSessionNextStep =
  | "rerun"
  | "publish-staged"
  | "other-attempt-running"
  | "verdict-published"
  | "head-moved"
  | "draft";

const nextStepText: Readonly<Record<FailedSessionNextStep, (headSha: string | null) => string>> = {
  "rerun": () => "A collaborator with write access can comment `@slop-sheriff full review` to run the review again.",
  "publish-staged": () =>
    "This attempt validated and staged its report for this commit before it stopped, but did not publish it. A collaborator with write access can comment `@slop-sheriff continue` to publish it without running the review again.",
  "other-attempt-running": () => "Another review attempt is already running on this commit, so no rerun is needed.",
  "verdict-published": () => "A review verdict is already published on this commit, so no rerun is needed.",
  "draft": () => "The pull request is a draft, so no review can run until it is marked ready for review.",
  "head-moved": (headSha) =>
    `This attempt reviewed commit ${headSha === null ? "an earlier commit" : `\`${headSha.slice(0, 12)}\``}, and the pull request has since moved to a newer commit, so there is nothing to rerun for it.`,
};

/**
 * The reason recorded on the concluded checks and the failure comment. It
 * shows no more of the error than Eve's own failure comment did: the error
 * class, at most 160 characters of its message, and its error id. Every field
 * is bounded, so the reason always fits a check summary and a comment.
 */
export function failedSessionReason(
  event: FailedSessionEvent,
  next: FailedSessionNextStep = "rerun",
  headSha: string | null = null,
): string {
  return [failedSessionDiagnosis(event), "", nextStepText[next](headSha)].join("\n");
}

/**
 * What stopped, without advice: the concluded checks carry only this, since
 * whether a rerun is wanted is settled after they are written.
 */
export function failedSessionDiagnosis(event: FailedSessionEvent): string {
  const name = boundedText(detailString(event.details, "name") ?? event.code, 64);
  const message = boundedText(event.message, 160);
  const id = detailString(event.details, "errorId");
  return [
    `A review attempt stopped before it could publish a verdict (${name}${message ? `: ${message}` : ""}).`,
    ...id ? [`Error id: ${boundedText(id, 80)}`] : [],
  ].join("\n");
}

/**
 * When a durable step exhausts its retries, Eve ends the session as failed
 * without a failed turn, so the telemetry hook that concludes checks when a
 * turn fails never runs. This channel handler closes the gap: it tries to
 * conclude every review check the session's attempt still owns on its head,
 * records a failed initial review as the turn-failure path does, logs any
 * update GitHub rejects, and then posts the failure comment either way.
 */
export async function concludeFailedSession(input: {
  readonly event: FailedSessionEvent;
  readonly octokitFor: (installationId: number) => Octokit;
  readonly postComment: (body: string) => Promise<unknown>;
  readonly target: FailedSessionTarget;
}): Promise<void> {
  const reason = failedSessionReason(input.event);
  let next: FailedSessionNextStep = "rerun";
  let concluded = 0;
  let failed: readonly UnconcludedCheck[] = [];
  let initialReviewFailed = false;
  try {
    if (input.target.installationId === null) {
      throw new Error("The failed session has no GitHub installation");
    }
    // A review session's state holds the head its checks were created on and
    // the attempt that owns them (see withAcceptedReviewState). Another
    // session's head may differ, so the pull request's current head is never
    // used in its place, and runs another attempt took over are left alone.
    const headSha = input.target.headSha;
    if (headSha === null) throw new Error("The failed session has no accepted head");
    // Pull requests can share a head commit; the checks are this pull request's
    // only when their external id names it (see reviewCheckRuns).
    const pullRequest = input.target.pullRequest;
    if (pullRequest === null) throw new Error("The failed session has no pull request");
    const octokit = input.octokitFor(input.target.installationId);
    const context = { headSha, owner: input.target.owner, pullRequest, repo: input.target.repo };
    const result = await concludeRunningChecks({
      attempt: input.target.reviewAttempt,
      context,
      message: failedSessionDiagnosis(input.event),
      octokit,
    });
    ({ concluded, failed } = result);
    if (result.holder === "other-attempt") next = "other-attempt-running";
    if (result.holder === "published") next = "verdict-published";
    // Only the attempt that held the checks may record its initial review as
    // failed; a replacement attempt keeps the review state it wrote.
    const settled = await settleFailedInitialReview(octokit, context, result.holder === "this-attempt", result.aggregate ?? null);
    initialReviewFailed = settled.markedFailed;
    if (settled.headMoved) next = "head-moved";
    else if (next === "rerun" && settled.verdictOnHead) next = "verdict-published";
    else if (next === "rerun" && settled.draft) next = "draft";
    // The retry publishes only once this attempt's aggregate check reads as
    // incomplete, so it is offered only when that check was concluded.
    else if (next === "rerun" && settled.stagedReport && result.holder === "this-attempt" &&
      !failed.some((check) => reviewCheckNames.some((name) => name === check.check))) {
      next = "publish-staged";
    }
  } catch (error) {
    console.error(JSON.stringify({
      event: "known-good-review.session_failure.checks_failed",
      sessionId: input.event.sessionId,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    }));
  }
  console.info(JSON.stringify({
    event: "known-good-review.session_failure.concluded",
    sessionId: input.event.sessionId,
    code: input.event.code,
    concludedChecks: concluded,
    unconcludedChecks: failed,
    initialReviewFailed,
  }));
  await input.postComment(next === "rerun" ? reason : failedSessionReason(input.event, next, input.target.headSha));
}
