import type { Octokit } from "@octokit/rest";
import { reviewAppId } from "./app-identity";
import { isReviewBotComment } from "./comment-identity";
import { parsePullRequestFiles } from "./inbound";
import type { ReviewConfig } from "../config/review-config";
import {
  decodeReviewState,
  prepareReviewStateComments,
  reviewStateCommentLimit,
  isReviewStateComment,
  type ReviewState,
} from "./review-state";
import type { TrustedGitHubContext } from "./trusted-context";
import {
  reviewReportSchema,
  type ReviewFinding,
  type ReviewReport,
} from "../review/findings";
import { effectivePatchFileFingerprints } from "../review/effective-patch";
import {
  findingBody,
  publishedFindings,
  reviewFindingCountSummary,
} from "./review-presentation";
import { reviewAxes, type ReviewAxis } from "../review/axes";
import { findingIdentity } from "../review/finding-identity";
import type { ReviewFailureEnvelope } from "../review/recovery";
import {
  reportAssemblyIdentitySchema,
  ReviewReportValidationError,
  type ReportAssemblyIdentity,
} from "../review/report-assembly";

export { findingBody } from "./review-presentation";

function validateFindingPresentation(report: ReviewReport): void {
  const oversized = report.findings.findIndex((finding) =>
    Buffer.byteLength(findingBody(finding, "file"), "utf8") > reviewStateCommentLimit);
  if (oversized >= 0) {
    throw new ReviewReportValidationError(
      [{ code: "too_big", path: ["findings", oversized] }],
      "An inline finding exceeds GitHub comment storage; shorten its text before retrying",
    );
  }
}

export const checkName = "slop-sheriff";
export const legacyCheckName = "known-good-review";
export const reviewCheckNames = [checkName, legacyCheckName] as const;
export function axisCheckName(axis: ReviewAxis): string {
  return `${checkName} / ${axis}`;
}

export type ActiveReviewIdentity =
  | { readonly kind: "delta" }
  | { readonly kind: "full"; readonly reason: "initial" | "manual" };

export function activeReviewExternalId(
  context: Pick<TrustedGitHubContext, "baseSha" | "headSha" | "pullRequest">,
  review: ActiveReviewIdentity,
): string {
  return [
    legacyCheckName,
    context.pullRequest,
    context.baseSha,
    context.headSha,
    review.kind,
    review.kind === "full" ? review.reason : "none",
  ].join(":");
}

export function parseActiveReviewExternalId(
  externalId: string | null | undefined,
  expected: Pick<
    TrustedGitHubContext,
    "baseSha" | "headSha" | "pullRequest"
  >,
): ActiveReviewIdentity | null {
  if (!externalId) return null;
  const [name, pullRequest, baseSha, headSha, kind, reason, extra] =
    externalId.split(":");
  if (
    extra !== undefined ||
    !reviewCheckNames.some((candidate) => candidate === name) ||
    pullRequest !== String(expected.pullRequest) ||
    baseSha !== expected.baseSha ||
    headSha !== expected.headSha
  ) {
    return null;
  }
  if (kind === "delta" && reason === "none") return { kind };
  if (kind === "full" && (reason === "initial" || reason === "manual")) {
    return { kind, reason };
  }
  return null;
}

const addReviewThreadMutation = `
  mutation KnownGoodReviewAddReviewThread(
    $input: AddPullRequestReviewThreadInput!
  ) {
    addPullRequestReviewThread(input: $input) {
      thread {
        id
      }
    }
  }
`;

const reviewThreadsQuery = `
  query KnownGoodReviewThreads(
    $owner: String!
    $repo: String!
    $number: Int!
    $after: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $after) {
          nodes {
            id
            isResolved
            comments(first: 100) {
              nodes {
                databaseId
                body
              }
            }
          }
          pageInfo {
            endCursor
            hasNextPage
          }
        }
      }
    }
  }
`;

const resolveReviewThreadMutation = `
  mutation KnownGoodReviewResolveThread($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

type OctokitClient = Octokit;

function resolutionReplyBody(
  id: string,
  headSha: string,
  reason: "fixed" | "moved" | "not-published",
): string {
  const message = reason === "fixed"
    ? "✅ Fixed in the current review."
    : reason === "moved"
      ? "↪️ This finding moved to a new inline location in the current review."
      : "✅ This finding is no longer published by the current review profile.";
  return [
    `<!-- known-good-review:resolution:${id}:${headSha}:${reason} -->`,
    message,
  ].join("\n");
}

function retiredTimelineFindingBody(id: string): string {
  return [
    `<!-- known-good-review:retired-finding:${id} -->`,
    "### ↪️ Finding moved inline",
    "",
    "The finding is now available as an inline review thread on the changed file.",
  ].join("\n");
}

function inactiveTimelineFindingBody(id: string): string {
  return [
    `<!-- known-good-review:retired-finding:${id} -->`,
    "### ✅ No longer active",
    "",
    "The current Slop Sheriff result no longer reports this finding.",
  ].join("\n");
}

interface FindingMarker {
  readonly id: string;
  readonly identity: string | null;
}

function findingMarker(body: string | null | undefined): FindingMarker | null {
  const current = body?.match(
    /<!-- known-good-review:finding:v2:([a-f0-9]{64}):(CR-[1-9]\d*) -->/,
  );
  if (current?.[1] && current[2]) {
    return { identity: current[1], id: current[2] };
  }
  const legacy = body?.match(
    /<!-- known-good-review:finding:(CR-[1-9]\d*) -->/,
  );
  return legacy?.[1] ? { identity: null, id: legacy[1] } : null;
}

function timelineMarkerId(body: string | null | undefined): string | null {
  return body?.match(
    /<!-- known-good-review:(?:finding|retired-finding):(CR-[1-9]\d*) -->/,
  )?.[1] ?? null;
}

function hasBlockingFinding(report: ReviewReport): boolean {
  return report.findings.some(
    (finding) =>
      finding.status !== "fixed" &&
      (finding.severity === "BLOCKING" || finding.severity === "IMPORTANT"),
  );
}

function conclusionFor(
  report: ReviewReport,
  config: Pick<ReviewConfig, "blocking">,
): "failure" | "neutral" | "success" {
  if (config.blocking && hasBlockingFinding(report)) return "failure";
  if (report.findings.some((finding) => finding.status !== "fixed")) return "neutral";
  return "success";
}

function checkSummary(
  report: ReviewReport,
  config: Pick<ReviewConfig, "blocking" | "profile"> & Partial<Pick<ReviewConfig, "personality">>,
): string {
  const published = publishedFindings(report, config.profile);
  const active = report.findings.filter((finding) => finding.status !== "fixed");
  return [
    `Policy result: **${config.blocking && hasBlockingFinding(report) ? "CHANGES REQUESTED" : "REVIEW COMPLETE"}**`,
    "",
    reviewFindingCountSummary(report, config.profile),
    `Published inline: **${published.length} of ${active.length} active findings**`,
    "",
    `Reviewed ${report.scope.base}…${report.scope.head} with ${report.coverage.activeAxes.join(", ")}.`,
    ...report.limitations.length > 0
      ? ["", "Limitations:", ...report.limitations.map((item) => `- ${item}`)]
      : [],
  ].join("\n");
}

type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

const submissionRecheckDelayMs = 250;

/** The review state GitHub shows once each submission event took effect. */
const submittedReviewState = {
  APPROVE: "APPROVED",
  COMMENT: "COMMENTED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
} as const satisfies Record<ReviewEvent, string>;

/**
 * Whether a review GitHub reported a failure for was submitted anyway, with
 * the decision that was requested. Any other state, such as a dismissed
 * review or a comment where blocking mode asked for a decision, is not.
 */
async function reviewWasSubmitted(
  octokit: OctokitClient,
  context: Pick<TrustedGitHubContext, "owner" | "pullRequest" | "repo">,
  reviewId: number,
  event: ReviewEvent,
): Promise<boolean> {
  // Read twice, the second time after a short pause: the same API that just
  // answered with an error may also lag or fail once on the read after it.
  for (let read = 1; read <= 2; read += 1) {
    if (read > 1) await new Promise((resolve) => setTimeout(resolve, submissionRecheckDelayMs));
    try {
      const review = await octokit.rest.pulls.getReview({
        owner: context.owner,
        repo: context.repo,
        pull_number: context.pullRequest,
        review_id: reviewId,
      });
      if (review.data.state === submittedReviewState[event]) return true;
    } catch (error) {
      console.warn(JSON.stringify({
        event: "known-good-review.publication.submission_check_failed",
        read,
        error: error instanceof Error ? error.name : "unknown",
      }));
    }
  }
  return false;
}

type CheckTarget = Pick<TrustedGitHubContext, "headSha" | "owner" | "pullRequest" | "repo">;

/**
 * The pull request a review check run belongs to. Every external id this app
 * writes, current and legacy, names it as its second `:`-separated field.
 */
export function checkRunPullRequest(externalId: string | null | undefined): number | null {
  const field = externalId?.split(":")[1];
  return field !== undefined && /^[1-9]\d*$/.test(field) ? Number(field) : null;
}

/**
 * This pull request's review check runs with this name on its head, newest
 * first. Check runs live on a commit, and pull requests can share a head
 * commit, so a run is only this pull request's when its external id names it.
 * `filter=all` also lists completed runs that a newer completion on the same
 * commit, such as another pull request's, would otherwise hide. Another App
 * can publish a run with the same name, so only this App's runs count.
 */
export async function reviewCheckRuns(
  octokit: OctokitClient,
  context: CheckTarget,
  name = checkName,
) {
  const names = [...new Set([name, name.replace(/^slop-sheriff(?= \/|$)/, legacyCheckName)])];
  const appId = await reviewAppId();
  const listed = await Promise.all(names.map((check_name) =>
    octokit.paginate(octokit.rest.checks.listForRef, {
      owner: context.owner,
      repo: context.repo,
      ref: context.headSha,
      check_name,
      filter: "all",
      per_page: 100,
    })));
  return listed.flat()
    .filter((check) =>
      (appId === null || check.app?.id === appId) && names.includes(check.name) &&
      checkRunPullRequest(check.external_id) === context.pullRequest)
    .sort((left, right) => right.id - left.id);
}

/** The attempt whose owner marker the pull request's newest aggregate check carries. */
export async function reviewCheckOwner(
  octokit: OctokitClient,
  context: CheckTarget,
): Promise<string | null> {
  return reviewAttemptOf((await latestCheck(octokit, context))?.output?.text);
}

/** The newest of this pull request's review check runs with this name. */
async function latestCheck(
  octokit: OctokitClient,
  context: CheckTarget,
  name = checkName,
) {
  return (await reviewCheckRuns(octokit, context, name))[0];
}

async function upsertCheck(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  report: ReviewReport,
  config: Pick<ReviewConfig, "blocking" | "profile"> & Partial<Pick<ReviewConfig, "personality">>,
  forcedConclusion?: "action_required",
  /** The aggregate run a caller already selected for this write, if any. */
  selected?: Awaited<ReturnType<typeof latestCheck>> | null,
) {
  const existing = selected === undefined ? await latestCheck(octokit, context) : selected ?? undefined;
  const common = {
    owner: context.owner,
    repo: context.repo,
    name: checkName,
    status: "completed" as const,
    conclusion: forcedConclusion ?? conclusionFor(report, config),
    completed_at: new Date().toISOString(),
    output: {
      title: forcedConclusion === "action_required"
        ? "Slop Sheriff: review incomplete"
        : config.blocking && hasBlockingFinding(report)
        ? "Slop Sheriff: changes requested"
        : "Slop Sheriff: review complete",
      summary: (forcedConclusion === "action_required"
        ? [
          "Policy result: **REVIEW INCOMPLETE**",
          "",
          "No review verdict was published.",
          "",
          ...report.limitations,
        ].join("\n")
        : checkSummary(report, config)).slice(0, 65_535),
    },
  };
  if (existing) {
    return (
      await octokit.rest.checks.update({
        ...common,
        check_run_id: existing.id,
      })
    ).data;
  }
  return (
    await octokit.rest.checks.create({
      ...common,
      head_sha: context.headSha,
      external_id: `${checkName}:${context.pullRequest}:${context.headSha}`,
    })
  ).data;
}

const reviewAttemptPattern = /<!-- slop-sheriff:review-attempt:([^ ]+) -->/;

/** The review attempt that owns a running aggregate check, from its output. */
export function reviewAttemptOf(text: string | null | undefined): string | null {
  return text?.match(reviewAttemptPattern)?.[1] ?? null;
}

function reviewAttemptMarker(attempt: string): string {
  return `<!-- slop-sheriff:review-attempt:${attempt.replace(/\s+/g, "")} -->`;
}

export async function publishInProgressCheck(input: {
  readonly context: Omit<TrustedGitHubContext, "patchFingerprint">;
  readonly octokit: OctokitClient;
  readonly review: ActiveReviewIdentity;
  /**
   * The accepted dispatch (its GitHub delivery id). A replacement review on
   * the same head reuses the running check runs and takes them over.
   */
  readonly attempt?: string | null;
  readonly activeAxes?: readonly ReviewAxis[];
  readonly skippedAxes?: readonly ReviewAxis[];
}): Promise<string> {
  const existing = await latestCheck(input.octokit, input.context);
  const common = {
    owner: input.context.owner,
    repo: input.context.repo,
    name: checkName,
    external_id: activeReviewExternalId(input.context, input.review),
    status: "in_progress" as const,
    started_at: new Date().toISOString(),
    output: {
      title: "Slop Sheriff: review in progress",
      summary: `A ${input.review.kind} review was accepted and is currently running.`,
      ...input.attempt ? { text: reviewAttemptMarker(input.attempt) } : {},
    },
  };
  const check = existing && existing.status !== "completed"
    ? (
        await input.octokit.rest.checks.update({
          ...common,
          check_run_id: existing.id,
        })
      ).data
    : (
        await input.octokit.rest.checks.create({
          ...common,
          head_sha: input.context.headSha,
        })
      ).data;
  await Promise.all([
    ...(input.activeAxes ?? []).map((axis) =>
      upsertAxisCheck({
        axis,
        conclusion: null,
        context: input.context,
        octokit: input.octokit,
        summary: "This review axis is running.",
      }),
    ),
    ...(input.skippedAxes ?? []).map((axis) =>
      upsertAxisCheck({
        axis,
        conclusion: "skipped",
        context: input.context,
        octokit: input.octokit,
        summary: "This conditional review axis does not apply to the current change.",
      }),
    ),
  ]);
  return (
    check.html_url ??
    `https://github.com/${input.context.repository}/pull/${input.context.pullRequest}/checks`
  );
}

async function upsertAxisCheck(input: {
  readonly axis: ReviewAxis;
  readonly conclusion: "action_required" | "skipped" | "success" | null;
  readonly context: Omit<TrustedGitHubContext, "patchFingerprint">;
  readonly octokit: OctokitClient;
  /**
   * Publication replaces an axis check that was concluded as incomplete:
   * the published report is what the axis completed.
   */
  readonly replaceIncomplete?: boolean;
  readonly summary: string;
}): Promise<void> {
  const name = axisCheckName(input.axis);
  const existing = await latestCheck(input.octokit, input.context, name);
  const completed = input.conclusion !== null;
  const incomplete = input.replaceIncomplete === true && existing?.conclusion === "action_required";
  // An axis the report covers replaces its own incomplete check. An axis it
  // skips was never this attempt's to run, so the incomplete check is an
  // earlier comparison's: it stays, and the skip gets a check of its own.
  const replace = incomplete && input.conclusion !== "skipped";
  const fresh = incomplete && input.conclusion === "skipped";
  if (existing?.status === "completed" && completed && !replace && !fresh) {
    return;
  }
  const common = {
    owner: input.context.owner,
    repo: input.context.repo,
    name,
    status: completed ? ("completed" as const) : ("in_progress" as const),
    ...(completed
      ? {
          conclusion: input.conclusion,
          completed_at: new Date().toISOString(),
        }
      : { started_at: new Date().toISOString() }),
    output: {
      title: `${input.axis}: ${completed ? input.conclusion?.replaceAll("_", " ") : "in progress"}`,
      summary: input.summary,
    },
  };
  if (existing && !fresh && (existing.status !== "completed" || replace)) {
    await input.octokit.rest.checks.update({
      ...common,
      check_run_id: existing.id,
    });
    return;
  }
  await input.octokit.rest.checks.create({
    ...common,
    head_sha: input.context.headSha,
    external_id: `${name}:${input.context.pullRequest}:${input.context.headSha}`,
  });
}

export async function publishAxisCheckpoint(input: {
  readonly axis: ReviewAxis;
  readonly context: Omit<TrustedGitHubContext, "patchFingerprint">;
  readonly octokit: OctokitClient;
  readonly status: "complete" | "in-progress";
}): Promise<void> {
  await upsertAxisCheck({
    axis: input.axis,
    conclusion: input.status === "complete" ? "success" : null,
    context: input.context,
    octokit: input.octokit,
    summary:
      input.status === "complete"
        ? "This review axis completed its evidence coverage. Findings are summarized by the aggregate review."
        : "This review axis saved progress and is continuing in a fresh context.",
  });
}

async function completeAxisChecks(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  report: ReviewReport,
): Promise<void> {
  const active = new Set(report.coverage.activeAxes);
  await Promise.all(
    reviewAxes.map((axis) =>
      upsertAxisCheck({
        axis,
        conclusion: active.has(axis) ? "success" : "skipped",
        context,
        octokit,
        replaceIncomplete: true,
        summary: active.has(axis)
          ? "This review axis completed its evidence coverage. Findings are summarized by the aggregate review."
          : "This conditional review axis did not run for the current change.",
      }),
    ),
  );
}

interface PullRequestFileForComment {
  readonly filename: string;
  readonly patch?: string;
  readonly status: string;
}

export type ReviewCommentLocation =
  | { readonly subjectType: "file" }
  | {
      readonly line: number;
      readonly side: "LEFT" | "RIGHT";
      readonly subjectType: "line";
    };

function commentableLines(patch: string): {
  readonly left: ReadonlySet<number>;
  readonly right: ReadonlySet<number>;
} {
  const left = new Set<number>();
  const right = new Set<number>();
  let oldLine: number | null = null;
  let newLine: number | null = null;
  for (const patchLine of patch.split("\n")) {
    const header = patchLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header?.[1] && header[2]) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (oldLine === null || newLine === null || patchLine.startsWith("\\")) {
      continue;
    }
    if (patchLine.startsWith("+")) {
      right.add(newLine);
      newLine += 1;
      continue;
    }
    if (patchLine.startsWith("-")) {
      left.add(oldLine);
      oldLine += 1;
      continue;
    }
    left.add(oldLine);
    right.add(newLine);
    oldLine += 1;
    newLine += 1;
  }
  return { left, right };
}

export function reviewCommentLocation(
  finding: ReviewFinding,
  files: readonly PullRequestFileForComment[],
): ReviewCommentLocation {
  const file = files.find(
    (candidate) => candidate.filename === finding.location.path,
  );
  if (!file?.patch) return { subjectType: "file" };
  const lines = commentableLines(file.patch);
  if (file.status === "removed" && lines.left.has(finding.location.line)) {
    return {
      line: finding.location.line,
      side: "LEFT",
      subjectType: "line",
    };
  }
  if (lines.right.has(finding.location.line)) {
    return {
      line: finding.location.line,
      side: "RIGHT",
      subjectType: "line",
    };
  }
  return { subjectType: "file" };
}

function sameCommentLocation(
  existing: {
    readonly line?: number | null;
    readonly path: string;
    readonly side?: string | null;
    readonly subject_type?: string | null;
  },
  finding: ReviewFinding,
  location: ReviewCommentLocation,
): boolean {
  if (existing.path !== finding.location.path) return false;
  if (location.subjectType === "file") return existing.subject_type === "file";
  return existing.line === location.line && existing.side === location.side;
}

interface NewReviewThread {
  readonly body: string;
  readonly finding: ReviewFinding;
  readonly location: ReviewCommentLocation;
}

async function deleteViewerPendingReviews(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
): Promise<void> {
  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullRequest,
    per_page: 100,
  });
  for (const review of reviews) {
    if (review.state !== "PENDING") continue;
    await octokit.rest.pulls.deletePendingReview({
      owner: context.owner,
      repo: context.repo,
      pull_number: context.pullRequest,
      review_id: review.id,
    });
  }
}

async function createReviewThreads(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  threads: readonly NewReviewThread[],
  report: ReviewReport,
  config: Pick<ReviewConfig, "blocking" | "profile"> & Partial<Pick<ReviewConfig, "personality">>,
): Promise<void> {
  if (threads.length === 0 && !config.blocking) return;
  await deleteViewerPendingReviews(octokit, context);
  const created = await octokit.rest.pulls.createReview({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullRequest,
    commit_id: context.headSha,
  });
  const pullRequestReviewId = created.data.node_id;
  if (!pullRequestReviewId) {
    throw new Error("GitHub did not return the pending review identity");
  }
  const requestedEvent: ReviewEvent = config.blocking
    ? hasBlockingFinding(report)
      ? "REQUEST_CHANGES"
      : "APPROVE"
    : "COMMENT";
  try {
    for (const thread of threads) {
      await octokit.graphql(addReviewThreadMutation, {
        input: {
          body: thread.body,
          path: thread.finding.location.path,
          pullRequestReviewId,
          subjectType:
            thread.location.subjectType === "line" ? "LINE" : "FILE",
          ...(thread.location.subjectType === "line"
            ? {
                line: thread.location.line,
                side: thread.location.side,
              }
            : {}),
        },
      });
    }
    const event = requestedEvent;
    await octokit.rest.pulls.submitReview({
      owner: context.owner,
      repo: context.repo,
      pull_number: context.pullRequest,
      review_id: created.data.id,
      event,
      ...(event === "APPROVE"
        ? {}
        : { body: checkSummary(report, config).slice(0, 65_535) }),
    });
  } catch (error) {
    // GitHub can answer a submission with an error after it took effect (an
    // HTTP 500 on 28 Nov 2026 left a submitted review behind). A review that
    // is no longer pending was published, so publication carries on.
    if (await reviewWasSubmitted(octokit, context, created.data.id, requestedEvent)) {
      console.warn(JSON.stringify({
        event: "known-good-review.publication.submission_recovered",
        error: error instanceof Error ? error.name : "unknown",
        state: submittedReviewState[requestedEvent],
      }));
      return;
    }
    try {
      await octokit.rest.pulls.deletePendingReview({
        owner: context.owner,
        repo: context.repo,
        pull_number: context.pullRequest,
        review_id: created.data.id,
      });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "GitHub review publication and pending-review cleanup both failed",
      );
    }
    throw error;
  }
}

interface ReviewThreadIdentity {
  readonly commentIds: readonly number[];
  readonly id: string;
  readonly isResolved: boolean;
}

async function reviewThreadIdentities(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
): Promise<ReviewThreadIdentity[]> {
  const threads: ReviewThreadIdentity[] = [];
  let after: string | null = null;
  for (;;) {
    const response: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: Array<{
              id: string;
              isResolved: boolean;
              comments: { nodes: Array<{ databaseId: number | null; body: string }> };
            }>;
            pageInfo: { endCursor: string | null; hasNextPage: boolean };
          };
        };
      };
    } = await octokit.graphql(reviewThreadsQuery, {
      owner: context.owner,
      repo: context.repo,
      number: context.pullRequest,
      after,
    });
    const connection: {
      nodes: Array<{
        id: string;
        isResolved: boolean;
        comments: { nodes: Array<{ databaseId: number | null; body: string }> };
      }>;
      pageInfo: { endCursor: string | null; hasNextPage: boolean };
    } = response.repository.pullRequest.reviewThreads;
    threads.push(
      ...connection.nodes.map((thread) => ({
        id: thread.id,
        isResolved: thread.isResolved,
        commentIds: thread.comments.nodes.flatMap((comment) =>
          comment.databaseId === null ? [] : [comment.databaseId],
        ),
      })),
    );
    if (!connection.pageInfo.hasNextPage) return threads;
    after = connection.pageInfo.endCursor;
    if (!after) throw new Error("GitHub review-thread pagination lost its cursor");
  }
}

async function replyAndResolveFinding(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  comments: readonly { readonly body?: string | null; readonly id: number; readonly in_reply_to_id?: number | null }[],
  roots: readonly { readonly body?: string | null; readonly id: number }[],
  id: string,
  reason: "fixed" | "moved" | "not-published",
  threads: readonly ReviewThreadIdentity[],
): Promise<void> {
  const body = resolutionReplyBody(id, context.headSha, reason);
  const rootIds = new Set(roots.map((root) => root.id));
  const alreadyReplied = comments.some(
    (comment) =>
      comment.in_reply_to_id !== null &&
      comment.in_reply_to_id !== undefined &&
      rootIds.has(comment.in_reply_to_id) &&
      comment.body?.includes(`known-good-review:resolution:${id}:${context.headSha}:${reason}`),
  );
  const target = reason === "fixed" ? roots[0] : roots.at(-1);
  if (target && !alreadyReplied) {
    await octokit.rest.pulls.createReplyForReviewComment({
      owner: context.owner,
      repo: context.repo,
      pull_number: context.pullRequest,
      comment_id: target.id,
      body,
    });
  }
  for (const thread of threads) {
    if (
      thread.isResolved ||
      !thread.commentIds.some((commentId) => rootIds.has(commentId))
    ) {
      continue;
    }
    await octokit.graphql(resolveReviewThreadMutation, { threadId: thread.id });
  }
}

async function reconcileFindingComments(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  report: ReviewReport,
  config: Pick<ReviewConfig, "blocking" | "profile"> & Partial<Pick<ReviewConfig, "personality">>,
  files: readonly PullRequestFileForComment[],
): Promise<() => Promise<void>> {
  const comments = (await octokit.paginate(octokit.rest.pulls.listReviewComments, {
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullRequest,
    per_page: 100,
  })).filter(isReviewBotComment);
  const rootsByIdentity = new Map<string, typeof comments>();
  const markerByIdentity = new Map<string, FindingMarker>();
  for (const comment of comments) {
    if (comment.in_reply_to_id !== null && comment.in_reply_to_id !== undefined) continue;
    const marker = findingMarker(comment.body);
    if (!marker) continue;
    const identity = marker.identity ?? `legacy:${marker.id}`;
    rootsByIdentity.set(identity, [
      ...(rootsByIdentity.get(identity) ?? []),
      comment,
    ]);
    markerByIdentity.set(identity, marker);
  }
  const existing = new Map(
    [...rootsByIdentity].flatMap(([identity, roots]) => {
      const newest = roots.at(-1);
      return newest ? [[identity, newest] as const] : [];
    }),
  );
  const findings = publishedFindings(report, config.profile);
  const active = new Set(findings.map(findingIdentity));
  const newThreads: NewReviewThread[] = [];
  const commentUpdates: Array<{ readonly body: string; readonly id: number }> = [];
  const resolutions: Array<{
    readonly id: string;
    readonly identity: string;
    readonly reason: "fixed" | "moved" | "not-published";
  }> = [];

  for (const finding of findings) {
    const identity = findingIdentity(finding);
    const location = reviewCommentLocation(finding, files);
    const body = findingBody(finding, location.subjectType, config.personality);
    const prior = existing.get(identity);
    if (prior && sameCommentLocation(prior, finding, location)) {
      if (prior.body !== body) {
        commentUpdates.push({ body, id: prior.id });
      }
    } else {
      if (prior) {
        resolutions.push({ id: finding.id, identity, reason: "moved" });
      }
      newThreads.push({ body, finding, location });
    }
  }

  await createReviewThreads(octokit, context, newThreads, report, config);

  const canonicalByIdentity = new Map(
    report.findings.map((finding) => [findingIdentity(finding), finding] as const),
  );
  for (const identity of existing.keys()) {
    if (!active.has(identity)) {
      const finding = canonicalByIdentity.get(identity);
      resolutions.push({
        id: finding?.id ?? markerByIdentity.get(identity)?.id ?? "CR-1",
        identity,
        reason: finding?.status === "fixed" ? "fixed" : "not-published",
      });
    }
  }

  return async () => {
    for (const update of commentUpdates) {
      await octokit.rest.pulls.updateReviewComment({
        owner: context.owner,
        repo: context.repo,
        comment_id: update.id,
        body: update.body,
      });
    }
    const threads = resolutions.length > 0
      ? await reviewThreadIdentities(octokit, context)
      : [];
    for (const resolution of resolutions) {
      await replyAndResolveFinding(
        octokit,
        context,
        comments,
        rootsByIdentity.get(resolution.identity) ?? [],
        resolution.id,
        resolution.reason,
        threads,
      );
    }
  };
}

/** Runs a GitHub write once more when its first attempt is rejected. */
async function withOneRetry<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch {
    return await write();
  }
}

/** A check this process could not conclude, with a safe description of why. */
export interface UnconcludedCheck {
  readonly check: string;
  readonly error: string;
  readonly status: number | null;
}

function unconcludedCheck(check: string, error: unknown): UnconcludedCheck {
  const status = typeof error === "object" && error !== null && "status" in error &&
    typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
  return { check, error: error instanceof Error ? error.name : "unknown", status };
}

async function failRunningAxisChecks(
  octokit: OctokitClient,
  context: CheckTarget,
  message: string,
): Promise<number> {
  const result = await concludeRunningAxisChecks(octokit, context, message);
  if (result.failed.length > 0) {
    throw new AggregateError(result.failed, "Some review axis checks could not be concluded");
  }
  return result.concluded;
}

async function concludeRunningAxisChecks(
  octokit: OctokitClient,
  context: CheckTarget,
  message: string,
): Promise<{ readonly concluded: number; readonly failed: readonly UnconcludedCheck[] }> {
  // Attempt every axis even when one update fails, then report the failures.
  const settled = await Promise.allSettled(
    reviewAxes.map(async (axis) => {
      const existing = await latestCheck(octokit, context, axisCheckName(axis));
      if (!existing || existing.status === "completed") return false;
      await withOneRetry(() => octokit.rest.checks.update({
        owner: context.owner,
        repo: context.repo,
        check_run_id: existing.id,
        name: axisCheckName(axis),
        status: "completed",
        conclusion: "action_required",
        completed_at: new Date().toISOString(),
        output: {
          title: `${axis}: incomplete`,
          summary: message,
        },
      }));
      return true;
    }),
  );
  return {
    concluded: settled.filter((result) => result.status === "fulfilled" && result.value).length,
    failed: settled.flatMap((result, index) =>
      result.status === "rejected" ? [unconcludedCheck(axisCheckName(reviewAxes[index]!), result.reason)] : []),
  };
}

async function retireTimelineFindingComments(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
  findings: readonly ReviewFinding[],
): Promise<void> {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullRequest,
    per_page: 100,
  });
  const active = new Set(findings.map((finding) => finding.id));
  for (const comment of comments) {
    if (!isReviewBotComment(comment)) continue;
    const id = timelineMarkerId(comment.body);
    if (!id) continue;
    const body = active.has(id)
      ? retiredTimelineFindingBody(id)
      : inactiveTimelineFindingBody(id);
    if (comment.body !== body) {
      await octokit.rest.issues.updateComment({
        owner: context.owner,
        repo: context.repo,
        comment_id: comment.id,
        body,
      });
    }
  }
}

export async function writeReviewState(
  octokit: OctokitClient,
  context: Pick<TrustedGitHubContext, "owner" | "repo" | "pullRequest">,
  state: ReviewState,
): Promise<void> {
  if (state.pullRequest !== context.pullRequest) throw new Error("Review state belongs to another pull request");
  const { body, parts } = prepareReviewStateComments(state);
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullRequest,
    per_page: 100,
  });
  const existing = comments.find((comment) =>
    isReviewBotComment(comment) && isReviewStateComment(comment.body ?? ""),
  );
  const storedParts = new Set(comments.filter(isReviewBotComment).map((comment) => comment.body));
  for (const part of parts) {
    if (storedParts.has(part)) continue;
    await octokit.rest.issues.createComment({
      owner: context.owner, repo: context.repo, issue_number: context.pullRequest, body: part,
    });
  }
  if (existing) {
    await octokit.rest.issues.updateComment({
      owner: context.owner,
      repo: context.repo,
      comment_id: existing.id,
      body,
    });
    return;
  }
  await octokit.rest.issues.createComment({
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullRequest,
    body,
  });
}

export async function readLatestReviewState(
  octokit: OctokitClient,
  context: Pick<TrustedGitHubContext, "owner" | "repo" | "pullRequest">,
): Promise<ReviewState | null> {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullRequest,
    per_page: 100,
  });
  const trustedComments = comments.filter(isReviewBotComment);
  const bodies = trustedComments.map((comment) => comment.body ?? "");
  return (
    trustedComments
      .filter((comment) => isReviewStateComment(comment.body ?? ""))
      .map((comment) => decodeReviewState(comment.body ?? "", bodies))
      .filter(
        (state): state is ReviewState =>
          state !== null && state.pullRequest === context.pullRequest,
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ??
    null
  );
}

export async function markInitialReviewRunning(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
): Promise<void> {
  const state = await readLatestReviewState(octokit, context);
  if (!state) throw new Error("Initial review state is missing");
  if (state.initialFullStatus !== "debouncing" || state.baseline || state.pendingPublication) return;
  await writeReviewState(octokit, context, {
    ...state,
    initialFullStatus: "running",
    updatedAt: new Date().toISOString(),
  });
}

/** What the pull request says about a review attempt that stopped for good. */
export interface FailedReviewSettlement {
  /** The pull request moved to another head after the attempt was accepted. */
  readonly headMoved: boolean;
  /** The pull request is a draft, so no review can run on it now. */
  readonly draft: boolean;
  /**
   * The review state holds a published verdict for the attempt's head on the
   * pull request's current base, so it covers the diff the attempt reviewed.
   */
  readonly verdictOnHead: boolean;
  /** The initial review was recorded as failed. */
  readonly markedFailed: boolean;
  /**
   * A validated report for the attempt's head on the pull request's current
   * base is staged and unpublished, so the publication-only retry can
   * publish it without rerunning the review.
   */
  readonly stagedReport: boolean;
}

/**
 * Settles the review state after a review attempt stopped for good without a
 * turn failure. When `owned` (the attempt still held its checks) and the pull
 * request is still on `headSha`, it records the initial full review as failed,
 * as the turn-failure path does through writeReviewFailureState, creating the
 * state when the pull request has none yet. A later push then plans a lost
 * baseline and waits for an authorized manual rerun instead of starting
 * another automatic full review. A baseline, a pending publication, a moved
 * head or a state past its initial review is left alone.
 */
export async function settleFailedInitialReview(
  octokit: OctokitClient,
  context: Pick<TrustedGitHubContext, "headSha" | "owner" | "repo" | "pullRequest">,
  owned: boolean,
  /** The attempt's own aggregate check, which dates and names its plan and attempt. */
  aggregate: StoppedAggregate | null = null,
): Promise<FailedReviewSettlement> {
  const pullRequest = await octokit.rest.pulls.get({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullRequest,
  });
  const draft = pullRequest.data.draft === true;
  if (pullRequest.data.head.sha !== context.headSha) {
    return { headMoved: true, draft, verdictOnHead: false, markedFailed: false, stagedReport: false };
  }
  const state = await readLatestReviewState(octokit, context);
  const verdictOnHead = publishedForComparison(state, context.headSha, pullRequest.data.base.sha);
  const pending = state?.pendingPublication;
  const staged = pending?.identity;
  const kind = parseActiveReviewExternalId(aggregate?.externalId, {
    baseSha: pullRequest.data.base.sha, headSha: context.headSha, pullRequest: context.pullRequest,
  })?.kind;
  const failure = state?.failure;
  // The retry itself checks the whole identity, the effective patch included.
  // It publishes under no envelope, or under a publication-stage envelope for
  // this same review; an envelope from another stage or review refuses it.
  // A closed pull request refuses publication, so it is never offered.
  const stagedReport = pending !== undefined && staged !== undefined &&
    pullRequest.data.state === "open" && !verdictOnHead &&
    staged.pullRequest === context.pullRequest && staged.headSha === context.headSha &&
    staged.baseSha === pullRequest.data.base.sha &&
    kind !== undefined && aggregate?.startedAt !== null && aggregate?.startedAt !== undefined &&
    stagedByAttempt(pending, { kind, acceptedAt: aggregate.startedAt, attempt: aggregate.attempt }) &&
    (failure === undefined || (
      failure.failedStage === "publication" && failure.retryEligible &&
      failure.headSha === context.headSha && failure.baseSha === pullRequest.data.base.sha &&
      failure.patchFingerprint === staged.patchFingerprint && failure.planKind === staged.planKind
    ));
  const unchanged = { headMoved: false, draft, verdictOnHead, markedFailed: false, stagedReport };
  if (!owned || state?.baseline || state?.pendingPublication) return unchanged;
  if (state && state.initialFullStatus !== "debouncing" && state.initialFullStatus !== "running") {
    return unchanged;
  }
  // A state comment that exists but does not decode (a missing part, say) is
  // not an absent state: leave it for recovery rather than overwrite it.
  if (!state && await hasReviewStateComment(octokit, context)) return unchanged;
  await writeReviewState(octokit, context, {
    ...(state ?? {
      schemaVersion: 2 as const,
      app: legacyCheckName,
      pullRequest: context.pullRequest,
      baseline: null,
    }),
    initialFullStatus: "failed",
    updatedAt: new Date().toISOString(),
  });
  return { ...unchanged, markedFailed: true };
}

async function hasReviewStateComment(
  octokit: OctokitClient,
  context: Pick<TrustedGitHubContext, "owner" | "repo" | "pullRequest">,
): Promise<boolean> {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: context.owner,
    repo: context.repo,
    issue_number: context.pullRequest,
    per_page: 100,
  });
  return comments.some((comment) => isReviewBotComment(comment) && isReviewStateComment(comment.body ?? ""));
}

export function validateReportPublicationIdentity(
  context: TrustedGitHubContext,
  identity: ReportAssemblyIdentity,
): ReportAssemblyIdentity {
  const parsed = reportAssemblyIdentitySchema.parse(identity);
  if (
    !context.patchFingerprint ||
    parsed.repositoryId !== context.repositoryId ||
    parsed.pullRequest !== context.pullRequest ||
    parsed.baseSha !== context.baseSha ||
    parsed.headSha !== context.headSha ||
    parsed.patchFingerprint !== context.patchFingerprint
  ) {
    throw new Error(
      "Pending review publication does not match the trusted review",
    );
  }
  return parsed;
}

/**
 * A review attempt that stopped without publishing: its plan kind and when it
 * was accepted, from the pull request's newest aggregate check (its
 * `started_at`, which dispatch sets when it accepts or takes over the runs).
 */
export interface StoppedAttempt {
  readonly kind: ActiveReviewIdentity["kind"];
  readonly acceptedAt: string;
  /** The attempt the check's owner marker names, when it has one. */
  readonly attempt: string | null;
}

/** An attempt's own aggregate check, as the failure handler concluded it. */
export interface StoppedAggregate {
  readonly externalId: string | null;
  readonly startedAt: string | null;
  readonly attempt: string | null;
}

/**
 * Whether the review state holds a published verdict for this exact
 * comparison. A verdict for the same head against another base does not
 * count: retargeting a pull request keeps its head.
 */
export function publishedForComparison(
  state: Pick<ReviewState, "baseline"> | null | undefined,
  headSha: string,
  baseSha: string,
): boolean {
  return state?.baseline?.head === headSha && state.baseline.report.scope.base === baseSha;
}

/**
 * Whether the staged report is the stopped attempt's own: staged by that
 * attempt, for the same plan kind, after the attempt was accepted. A report
 * an earlier attempt staged, even after a later attempt took over its checks,
 * fails this; so does one staged before attempts were recorded.
 */
function stagedByAttempt(
  pending: NonNullable<ReviewState["pendingPublication"]>,
  attempt: StoppedAttempt,
): boolean {
  const stagedAt = Date.parse(pending.stagedAt);
  const acceptedAt = Date.parse(attempt.acceptedAt);
  return attempt.attempt !== null && pending.attempt === attempt.attempt &&
    pending.identity.planKind === attempt.kind &&
    Number.isFinite(stagedAt) && Number.isFinite(acceptedAt) && stagedAt > acceptedAt;
}

/**
 * The staged report the publication-only retry may publish.
 *
 * After a failure at the publication stage, it is the staged report, which
 * must match the trusted review or this throws. After a review attempt that
 * stopped with no failure envelope (Eve emitted `session.failed` alone), it is
 * a staged report for exactly this review, and only once the pull request's
 * newest aggregate check was concluded as incomplete (`stopped` is the attempt
 * that check names): a running review, or one completing its own publication,
 * publishes it itself. The report must be that attempt's own (see
 * stagedByAttempt); one staged for another head, patch or attempt is not
 * offered. A failure at any other stage resumes nothing here.
 */
export function pendingPublicationRetry(
  state: ReviewState,
  context: TrustedGitHubContext,
  stopped: StoppedAttempt | null,
): NonNullable<ReviewState["pendingPublication"]> | null {
  const pending = state.pendingPublication;
  if (!pending) return null;
  if (state.failure) {
    if (state.failure.failedStage !== "publication") return null;
    validateReportPublicationIdentity(context, pending.identity);
    return pending;
  }
  if (stopped === null || publishedForComparison(state, context.headSha, context.baseSha)) return null;
  if (!stagedByAttempt(pending, stopped)) return null;
  try {
    validateReportPublicationIdentity(context, pending.identity);
  } catch {
    return null;
  }
  return pending;
}

export async function stageReviewPublication(input: {
  readonly context: TrustedGitHubContext;
  readonly identity: ReportAssemblyIdentity;
  readonly octokit: OctokitClient;
  readonly report: ReviewReport;
  /** The review attempt staging it (its GitHub delivery id), when known. */
  readonly attempt?: string | null;
}): Promise<ReviewState> {
  const identity = validateReportPublicationIdentity(
    input.context,
    input.identity,
  );
  const report = reviewReportSchema.parse(input.report);
  validateFindingPresentation(report);
  if (
    report.scope.base !== identity.baseSha ||
    report.scope.head !== identity.headSha
  ) {
    throw new Error("Pending review report does not match its trusted identity");
  }
  const current = await readLatestReviewState(input.octokit, input.context);
  const next: ReviewState = {
    ...(current ?? {
      schemaVersion: 2 as const,
      app: legacyCheckName,
      pullRequest: input.context.pullRequest,
      initialFullStatus: "running" as const,
      baseline: null,
    }),
    pendingPublication: {
      identity,
      report,
      stagedAt: new Date().toISOString(),
      ...input.attempt ? { attempt: input.attempt } : {},
    },
    updatedAt: new Date().toISOString(),
  };
  await writeReviewState(input.octokit, input.context, next);
  return next;
}

export async function pendingReviewPublication(input: {
  readonly context: TrustedGitHubContext;
  readonly octokit: OctokitClient;
}): Promise<NonNullable<ReviewState["pendingPublication"]>> {
  const state = await readLatestReviewState(input.octokit, input.context);
  if (!state?.pendingPublication) {
    throw new Error("No validated review report is pending publication");
  }
  validateReportPublicationIdentity(
    input.context,
    state.pendingPublication.identity,
  );
  return state.pendingPublication;
}

export async function writeReviewFailureState(input: {
  readonly context: TrustedGitHubContext;
  readonly failure: ReviewFailureEnvelope;
  readonly octokit: OctokitClient;
}): Promise<void> {
  if (
    !input.context.patchFingerprint ||
    input.failure.baseSha !== input.context.baseSha ||
    input.failure.headSha !== input.context.headSha ||
    input.failure.patchFingerprint !== input.context.patchFingerprint
  ) {
    throw new Error("Review failure state does not match the trusted review");
  }
  const pullRequest = await input.octokit.rest.pulls.get({
    owner: input.context.owner,
    repo: input.context.repo,
    pull_number: input.context.pullRequest,
  });
  if (
    pullRequest.data.base.sha !== input.context.baseSha ||
    pullRequest.data.head.sha !== input.context.headSha
  ) {
    throw new Error("Review failure state no longer targets the current head");
  }
  const current = await readLatestReviewState(input.octokit, input.context);
  if (current?.baseline?.head === input.context.headSha && !current.failure) {
    return;
  }
  await writeReviewState(input.octokit, input.context, {
    ...(current ?? {
      schemaVersion: 2 as const,
      app: legacyCheckName,
      pullRequest: input.context.pullRequest,
      initialFullStatus: "failed" as const,
      baseline: null,
    }),
    ...(!current?.baseline && input.failure.planKind === "full"
      ? { initialFullStatus: "failed" as const }
      : {}),
    failure: input.failure,
    updatedAt: new Date().toISOString(),
  });
}

async function verifyPublicationHead(
  octokit: OctokitClient,
  context: TrustedGitHubContext,
): Promise<void> {
  const { data: current } = await octokit.rest.pulls.get({
    owner: context.owner,
    repo: context.repo,
    pull_number: context.pullRequest,
  });
  if (
    current.state !== "open" || current.draft ||
    current.base.sha !== context.baseSha || current.head.sha !== context.headSha
  ) {
    throw new Error("Publication no longer matches the reviewable pull request");
  }
}

export async function publishReview(input: {
  readonly config?: Pick<ReviewConfig, "blocking" | "profile"> & Partial<Pick<ReviewConfig, "personality">>;
  readonly context: TrustedGitHubContext;
  readonly octokit: OctokitClient;
  readonly reconcileFindings?: boolean;
  readonly report: ReviewReport;
}): Promise<{ readonly checkUrl: string; readonly findingCount: number }> {
  validateFindingPresentation(input.report);
  if (
    input.report.scope.head !== input.context.headSha ||
    input.report.scope.base !== input.context.baseSha
  ) {
    throw new Error(
      "Refusing to publish report outside the trusted base and head",
    );
  }
  if (!input.context.patchFingerprint) {
    throw new Error("Trusted review context is missing patch identity");
  }
  await verifyPublicationHead(input.octokit, input.context);
  const config = input.config ?? { blocking: false, profile: "balanced" as const };
  const changed = await input.octokit.paginate(
    input.octokit.rest.pulls.listFiles,
    {
      owner: input.context.owner,
      repo: input.context.repo,
      pull_number: input.context.pullRequest,
      per_page: 100,
    },
  );
  for (const file of changed) {
    if (!file.sha) {
      throw new Error(
        `GitHub did not return content identity for ${file.filename}; refusing to advance the review baseline`,
      );
    }
  }
  const patchFiles = parsePullRequestFiles(changed);
  // File pagination is not tied to a commit in GitHub's API. Confirm that
  // it still describes this review before publishing any visible result.
  await verifyPublicationHead(input.octokit, input.context);
  let cleanupFindingComments: (() => Promise<void>) | null = null;
  if (input.reconcileFindings ?? true) {
    cleanupFindingComments = await reconcileFindingComments(
      input.octokit,
      input.context,
      input.report,
      config,
      changed,
    );
  } else if (config.blocking) {
    await createReviewThreads(
      input.octokit,
      input.context,
      [],
      input.report,
      config,
    );
  }
  await completeAxisChecks(input.octokit, input.context, input.report);
  const check = await upsertCheck(
    input.octokit,
    input.context,
    input.report,
    config,
  );
  const checkUrl =
    check.html_url ??
    `https://github.com/${input.context.repository}/pull/${input.context.pullRequest}/checks`;
  await verifyPublicationHead(input.octokit, input.context);
  await writeReviewState(input.octokit, input.context, {
    schemaVersion: 2,
    app: legacyCheckName,
    pullRequest: input.context.pullRequest,
    initialFullStatus: "completed",
    publication: config,
    baseline: {
      head: input.context.headSha,
      patchFingerprint: input.context.patchFingerprint,
      findingsArtifactUrl: checkUrl,
      files: effectivePatchFileFingerprints(patchFiles),
      report: input.report,
    },
    updatedAt: new Date().toISOString(),
  });
  if (cleanupFindingComments) {
    const cleanupResults = await Promise.allSettled([
      cleanupFindingComments(),
      retireTimelineFindingComments(
        input.octokit,
        input.context,
        publishedFindings(input.report, config.profile),
      ),
    ]);
    for (const result of cleanupResults) {
      if (result.status === "rejected") {
        console.warn(
          JSON.stringify({
            event: "known-good-review.publication.cleanup_failed",
            error:
              result.reason instanceof Error ? result.reason.name : "unknown",
          }),
        );
      }
    }
  }
  return {
    checkUrl,
    findingCount: publishedFindings(input.report, config.profile).length,
  };
}

export async function publishFailClosedCheck(input: {
  readonly context: Omit<TrustedGitHubContext, "patchFingerprint">;
  readonly message: string;
  readonly octokit: OctokitClient;
}): Promise<string> {
  await failRunningAxisChecks(input.octokit, input.context, input.message);
  const existing = await latestCheck(input.octokit, input.context);
  if (existing?.conclusion === "action_required") {
    return (
      existing.html_url ??
      `https://github.com/${input.context.repository}/pull/${input.context.pullRequest}/checks`
    );
  }
  const report: ReviewReport = {
    schemaVersion: 2,
    kind: "code-review",
    generatedAt: new Date().toISOString(),
    verdict: "REQUEST_CHANGES",
    scope: {
      claim: "Review configuration and lifecycle admission",
      base: input.context.baseSha,
      head: input.context.headSha,
      dirtyState: "not inspected",
    },
    coverage: {
      activeAxes: [],
      skippedAxes: [],
      staticOnly: [],
      unreached: ["Review did not start because admission failed closed."],
    },
    churn: { window: "not inspected", symbolCoverage: [], fileFallbacks: [] },
    probes: [],
    findings: [],
    verifiedClaims: [],
    limitations: [input.message],
  };
  // Write the run the early return above was decided on.
  const check = await upsertCheck(
    input.octokit,
    input.context,
    report,
    { blocking: true, profile: "balanced" },
    "action_required",
    existing ?? null,
  );
  return (
    check.html_url ??
    `https://github.com/${input.context.repository}/pull/${input.context.pullRequest}/checks`
  );
}

/**
 * Concludes the review checks still running on one head after the review
 * attempt that owns them stopped for good, so no check waits forever. The
 * running aggregate check names its owning attempt; when another attempt has
 * taken the runs over, nothing is touched. Checks that already completed keep
 * their result: a published review is never overwritten.
 */
export async function concludeRunningChecks(input: {
  readonly attempt: string | null;
  readonly context: CheckTarget;
  readonly message: string;
  readonly octokit: OctokitClient;
}): Promise<{
  /**
   * Who holds the review checks on this head: this attempt, no review at all,
   * another attempt still running, or a review that published its verdict.
   */
  readonly holder: "this-attempt" | "none" | "other-attempt" | "published";
  readonly concluded: number;
  readonly failed: readonly UnconcludedCheck[];
  /** This attempt's aggregate check, when it holds the checks. */
  readonly aggregate?: StoppedAggregate;
}> {
  const owner = await latestCheck(input.octokit, input.context);
  if (owner === undefined) return { holder: "none", concluded: 0, failed: [] };
  // The attempt still owns the runs while its aggregate is running, and after
  // it concluded the aggregate as incomplete itself (the marker is kept), so a
  // second pass can still reach an axis whose first update was rejected.
  const incomplete = owner.status !== "completed" || owner.conclusion === "action_required";
  if (!incomplete) {
    // Publication writes the checks before the review state. When this
    // attempt's verdict check landed but its state did not, the staged report
    // is still this attempt's and no baseline covers it: reopen the aggregate
    // as incomplete under this attempt, so the publication-only retry can
    // finish the write.
    if (input.attempt === null || !await stoppedMidPublication(input.octokit, input.context, input.attempt, owner)) {
      return { holder: "published", concluded: 0, failed: [] };
    }
    const reopened = await concludeRunningAggregateCheck({
      ...input,
      existing: owner,
      message: "Publication stopped after the verdict check and before the review state was saved.",
    }).catch((error: unknown) => unconcludedCheck(owner.name, error));
    return {
      holder: "this-attempt",
      concluded: reopened === true ? 1 : 0,
      failed: typeof reopened === "object" ? [reopened] : [],
      aggregate: { externalId: owner.external_id ?? null, startedAt: owner.started_at ?? null, attempt: input.attempt },
    };
  }
  if (reviewAttemptOf(owner.output?.text) !== input.attempt) {
    // An attempt that ended incomplete itself leaves nothing running to defer to.
    return { holder: owner.status === "completed" ? "none" : "other-attempt", concluded: 0, failed: [] };
  }
  const [axes, aggregate] = await Promise.all([
    concludeRunningAxisChecks(input.octokit, input.context, input.message),
    owner.status === "completed"
      ? Promise.resolve<UnconcludedCheck | boolean>(false)
      : concludeRunningAggregateCheck({ ...input, existing: owner })
        .catch((error: unknown) => unconcludedCheck(owner.name, error)),
  ]);
  return {
    holder: "this-attempt",
    concluded: axes.concluded + (aggregate === true ? 1 : 0),
    failed: [...axes.failed, ...typeof aggregate === "object" ? [aggregate] : []],
    aggregate: { externalId: owner.external_id ?? null, startedAt: owner.started_at ?? null, attempt: input.attempt },
  };
}

/**
 * Whether this attempt stopped between publishing its verdict check and saving
 * the review state: the state still holds the report it staged for this head,
 * no baseline covers that comparison, and the newest aggregate is that
 * comparison's, not a newer one's after a retarget.
 */
async function stoppedMidPublication(
  octokit: OctokitClient,
  context: CheckTarget,
  attempt: string,
  owner: { readonly external_id?: string | null },
): Promise<boolean> {
  const state = await readLatestReviewState(octokit, context);
  const pending = state?.pendingPublication;
  return pending !== undefined && pending.attempt === attempt && pending.identity.headSha === context.headSha &&
    !publishedForComparison(state, context.headSha, pending.identity.baseSha) &&
    parseActiveReviewExternalId(owner.external_id, {
      baseSha: pending.identity.baseSha, headSha: context.headSha, pullRequest: context.pullRequest,
    }) !== null;
}

/**
 * After a publication-only retry fails, keeps the staged report retryable:
 * when this attempt's own aggregate was left completed (its verdict, or its
 * incomplete result) and the report is still staged with no baseline, the
 * aggregate reads as incomplete under this attempt again. A running aggregate,
 * another attempt's, or another comparison's is left alone.
 */
export async function reopenStagedAttempt(input: {
  readonly attempt: string;
  readonly context: CheckTarget;
  readonly message: string;
  readonly octokit: OctokitClient;
}): Promise<boolean> {
  const owner = await latestCheck(input.octokit, input.context);
  if (owner === undefined || owner.status !== "completed") return false;
  const marker = reviewAttemptOf(owner.output?.text);
  if (marker !== null && marker !== input.attempt) return false;
  if (!await stoppedMidPublication(input.octokit, input.context, input.attempt, owner)) return false;
  await concludeRunningAggregateCheck({ ...input, existing: owner });
  return true;
}

async function concludeRunningAggregateCheck(input: {
  readonly attempt: string | null;
  readonly context: CheckTarget;
  readonly existing: { readonly id: number; readonly name: string };
  readonly message: string;
  readonly octokit: OctokitClient;
}): Promise<boolean> {
  const { existing } = input;
  await withOneRetry(() => input.octokit.rest.checks.update({
    owner: input.context.owner,
    repo: input.context.repo,
    check_run_id: existing.id,
    name: existing.name,
    status: "completed",
    conclusion: "action_required",
    completed_at: new Date().toISOString(),
    output: {
      title: "Slop Sheriff: review incomplete",
      summary: [
        "Policy result: **REVIEW INCOMPLETE**",
        "",
        "No review verdict was published.",
        "",
        input.message,
      ].join("\n").slice(0, 65_535),
      ...input.attempt === null ? {} : { text: reviewAttemptMarker(input.attempt) },
    },
  }));
  return true;
}

export async function publishBudgetExhaustedCheck(input: {
  readonly context: Omit<TrustedGitHubContext, "patchFingerprint">;
  readonly budgetAxis: "input" | "output";
  readonly reviewAxis: string;
  readonly usedTokens: number;
  readonly limit: number;
  readonly octokit: OctokitClient;
}): Promise<string> {
  await failRunningAxisChecks(
    input.octokit,
    input.context,
    `This review axis did not complete because the ${input.budgetAxis} token budget was exhausted.`,
  );
  const existing = await latestCheck(input.octokit, input.context);
  const common = {
    owner: input.context.owner,
    repo: input.context.repo,
    name: checkName,
    status: "completed" as const,
    conclusion: "action_required" as const,
    completed_at: new Date().toISOString(),
    output: {
      title: "Slop Sheriff: review incomplete",
      summary: [
        "The review stopped without publishing a verdict because its review execution budget was exhausted.",
        "",
        `Review axis: **${input.reviewAxis}**`,
        `Budget axis: **${input.budgetAxis}**`,
        `Measured usage: **${input.usedTokens.toLocaleString()} tokens**`,
        `Configured cap: **${input.limit.toLocaleString()} tokens**`,
        "",
        "No partial findings were published. Rerun manually only after changing the model, scope, or configured budget.",
      ].join("\n"),
    },
  };
  const check = existing
    ? (
        await input.octokit.rest.checks.update({
          ...common,
          check_run_id: existing.id,
        })
      ).data
    : (
        await input.octokit.rest.checks.create({
          ...common,
          head_sha: input.context.headSha,
          external_id: `${checkName}:${input.context.pullRequest}:${input.context.headSha}`,
        })
      ).data;
  return (
    check.html_url ??
    `https://github.com/${input.context.repository}/pull/${input.context.pullRequest}/checks`
  );
}
