import { expect, test } from "bun:test";
import { fixtureAppId } from "./preload";
import { Octokit } from "@octokit/rest";
import { publishPendingReview, StaleRetryError } from "../agent/lib/publish-review";
import { parseReviewConfig } from "../src/config/review-config";
import { reviewBotLogin } from "../src/github/comment-identity";
import { requestsManualFullReview, reviewControlResponse } from "../src/github/manual-full";
import {
  axisCheckName,
  checkName,
  pendingPublicationRetry,
  publishFailClosedCheck,
  reopenStagedAttempt,
  publishInProgressCheck,
  readLatestReviewState,
  reviewAttemptOf,
  stageReviewPublication,
  writeReviewFailureState,
  type StoppedAttempt,
} from "../src/github/publication";
import { encodeReviewState, type ReviewState } from "../src/github/review-state";
import { concludeFailedSession, failedSessionReason, type FailedSessionEvent } from "../src/github/session-failure";
import type { TrustedGitHubContext } from "../src/github/trusted-context";
import { reviewAxes } from "../src/review/axes";
import type { ReviewReport } from "../src/review/findings";
import type { ReportAssemblyIdentity } from "../src/review/report-assembly";

const base = "b".repeat(40);
const head = "c".repeat(40);

// A durable step that exhausts its retries after the report was staged ends
// the session through `session.failed` alone, with no failure envelope.
const failure: FailedSessionEvent = {
  code: "FatalError",
  details: { errorId: "e-59", name: "FatalError" },
  message: 'Step "turnStep" failed after 3 retries',
  sessionId: "wrun_staged",
};

interface Run {
  readonly id: number;
  readonly name: string;
  readonly started_at: string | null;
  readonly head_sha: string;
  readonly external_id: string;
  status: string;
  conclusion: string | null;
  output: { readonly title?: string; readonly summary?: string; readonly text?: string };
}

const botUser = { id: 123, login: reviewBotLogin, type: "Bot" };

function fakeGitHub(options: { readonly rejectAggregateUpdate?: boolean; prState?: "open" | "closed" } = {}) {
  /** Set to make GitHub reject updates of the review state comment. */
  const control = {
    rejectStateWrites: false,
    /** Replaces the state comment's body when it is read for the given time. */
    swapStateOnRead: null as { readonly read: number; readonly body: string } | null,
    stateReads: 0,
    /** Set to make GitHub reject the next read of the state comments. */
    rejectNextStateRead: false,
  };
  const runs: Run[] = [];
  const comments: { id: number; body: string }[] = [];
  const writes: string[] = [];
  let nextId = 1;
  const octokit = new Octokit({
    request: {
      fetch: async (resource: Request | string | URL, init?: RequestInit) => {
        const url = new URL(String(resource));
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
        if (method !== "GET") writes.push(`${method} ${url.pathname}`);
        if (method === "GET" && url.pathname === "/repos/acme/widget/pulls/7") {
          return Response.json({ number: 7, state: options.prState ?? "open", draft: false, head: { sha: head }, base: { sha: base } });
        }
        if (method === "GET" && /^\/repos\/acme\/widget\/pulls\/7\/(files|comments)$/.test(url.pathname)) {
          return Response.json([]);
        }
        if (url.pathname === "/repos/acme/widget/issues/7/comments") {
          if (method === "GET") {
            if (control.rejectNextStateRead) {
              control.rejectNextStateRead = false;
              return Response.json({ message: "Server Error" }, { status: 502 });
            }
            const swap = control.swapStateOnRead;
            if (swap && ++control.stateReads === swap.read) {
              const state = comments.find((comment) => comment.id === 900);
              if (state) state.body = swap.body;
            }
            return Response.json(comments.map((comment) => ({ ...comment, user: botUser })));
          }
          const created = { id: nextId++, body: String(body.body) };
          comments.push(created);
          return Response.json({ ...created, user: botUser });
        }
        const edited = url.pathname.match(/^\/repos\/acme\/widget\/issues\/comments\/(\d+)$/);
        if (method === "PATCH" && edited) {
          const comment = comments.find((candidate) => candidate.id === Number(edited[1]));
          if (!comment) return Response.json({ message: "Not Found" }, { status: 404 });
          if (control.rejectStateWrites && comment.id === 900) {
            return Response.json({ message: "Server Error" }, { status: 500 });
          }
          comment.body = String(body.body);
          return Response.json({ ...comment, user: botUser });
        }
        const listed = url.pathname.match(/^\/repos\/acme\/widget\/commits\/([^/]+)\/check-runs$/);
        if (method === "GET" && listed) {
          const named = runs.filter((run) =>
            run.head_sha === listed[1] && run.name === url.searchParams.get("check_name"));
          // Octokit's paginator reads the response URL.
          return Object.defineProperty(Response.json({ total_count: named.length, check_runs: named.map((run) => ({ app: { id: fixtureAppId }, ...run })) }), "url", { value: url.href });
        }
        if (method === "POST" && url.pathname === "/repos/acme/widget/check-runs") {
          const run: Run = {
            id: nextId++,
            name: String(body.name),
            head_sha: String(body.head_sha),
            external_id: String(body.external_id),
            started_at: (body.started_at as string | undefined) ?? null,
            status: String(body.status),
            conclusion: (body.conclusion as string | undefined) ?? null,
            output: (body.output ?? {}) as Run["output"],
          };
          runs.push(run);
          return Response.json({ ...run, html_url: `https://github.com/acme/widget/runs/${run.id}` });
        }
        const update = url.pathname.match(/^\/repos\/acme\/widget\/check-runs\/(\d+)$/);
        if (method === "PATCH" && update) {
          const run = runs.find((candidate) => candidate.id === Number(update[1]));
          if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
          if (options.rejectAggregateUpdate && run.name === checkName) {
            return Response.json({ message: "Validation Failed" }, { status: 422 });
          }
          run.status = String(body.status ?? run.status);
          run.conclusion = (body.conclusion as string | undefined) ?? null;
          if (body.output) run.output = body.output as Run["output"];
          return Response.json({ ...run, html_url: `https://github.com/acme/widget/runs/${run.id}` });
        }
        throw new Error(`Unexpected GitHub request ${method} ${url.pathname}`);
      },
    },
  });
  return { comments, control, octokit, runs, writes };
}

/** The attempt the newest aggregate check names, as the continue route reads it. */
function stoppedAttempt(runs: readonly Run[]): StoppedAttempt {
  const aggregate = runs.filter((run) => run.name === checkName).sort((left, right) => right.id - left.id)[0];
  return { kind: "full", acceptedAt: aggregate?.started_at ?? "", attempt: reviewAttemptOf(aggregate?.output.text) };
}

const context: TrustedGitHubContext = {
  baseSha: base,
  headSha: head,
  installationId: 1,
  owner: "acme",
  patchFingerprint: "a".repeat(64),
  pullRequest: 7,
  repo: "widget",
  repository: "acme/widget",
  repositoryCreatedAt: 0,
  repositoryId: "R_widget",
};

const identity: ReportAssemblyIdentity = {
  executionRevision: "review-report-v2",
  repositoryId: "R_widget",
  pullRequest: 7,
  baseSha: base,
  headSha: head,
  patchFingerprint: "a".repeat(64),
  planKind: "full",
  baselineHead: null,
  reviewPaths: [],
  activeAxes: [...reviewAxes],
  selectedFindingIds: [],
};

// An envelope a turn failure wrote for this review (its stage is set per test).
const identityEnvelope = {
  schemaVersion: 1, executionRevision: "review-recovery-v1",
  baseSha: base, headSha: head, patchFingerprint: "a".repeat(64), planKind: "full",
  activeAxes: [...reviewAxes], selectedFindingIds: [], completedAxes: [],
  errorClass: "MODEL_CALL_FAILED", retryEligible: true,
  run: { sessionId: "session-1", turnId: "turn-1" },
};

const report = {
  schemaVersion: 2, kind: "code-review", generatedAt: "2026-12-01T10:00:00.000Z", verdict: "APPROVE",
  scope: { claim: "Fixture", base, head, dirtyState: "clean" },
  coverage: { activeAxes: [...reviewAxes], skippedAxes: [], staticOnly: [], unreached: [] },
  churn: { window: "90 days", symbolCoverage: [], fileFallbacks: [] },
  probes: [], findings: [], verifiedClaims: [], limitations: [],
} as ReviewReport;

test("a report staged before a session-only failure is offered to, and published by, the publication-only retry", async () => {
  const { comments, octokit, runs, writes } = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes,
    attempt: "delivery-1",
    context,
    octokit,
    review: { kind: "full", reason: "initial" },
  });
  comments.push({
    id: 900,
    body: encodeReviewState({
      schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
      baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
    } as ReviewState),
  });
  // A real attempt stages its report long after dispatch accepted it.
  await Bun.sleep(5);
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit, report });

  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => octokit,
    postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-1" },
  });
  // The comment offers the publication-only retry, not another full review.
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain("`@slop-sheriff continue`");
  expect(posted).toEqual([failedSessionReason(failure, "publish-staged")]);
  expect(reviewControlResponse("@slop-sheriff continue")).toBe("approve");
  expect(requestsManualFullReview(posted[0] ?? "")).toBe(false);
  expect(runs.every((run) => run.status === "completed" && run.conclusion === "action_required")).toBe(true);
  const failed = await readLatestReviewState(octokit, context);
  expect(failed).toMatchObject({ initialFullStatus: "running", pendingPublication: { identity } });
  expect(failed?.failure).toBeUndefined();

  // The retry takes the staged report only once the attempt stopped (its
  // aggregate check reads as incomplete), and only for the exact review.
  const stopped = stoppedAttempt(runs);
  expect(pendingPublicationRetry(failed!, context, null)).toBeNull();
  expect(pendingPublicationRetry(failed!, { ...context, patchFingerprint: "d".repeat(64) }, stopped)).toBeNull();
  expect(pendingPublicationRetry(failed!, context, { ...stopped, kind: "delta" })).toBeNull();
  expect(pendingPublicationRetry(failed!, context, stopped)?.report).toEqual(report);

  const before = writes.length;
  await publishPendingReview({ config: parseReviewConfig(""), context, octokit });
  // Publication only: checks and the state comment, no new check runs.
  expect(writes.slice(before).every((write) =>
    /^PATCH \/repos\/acme\/widget\/(check-runs|issues\/comments)\/\d+$/.test(write))).toBe(true);
  const aggregate = runs.find((run) => run.name === checkName);
  expect(aggregate).toMatchObject({ status: "completed", conclusion: "success" });
  // The axes the published report covers no longer read as incomplete.
  for (const axis of reviewAxes) {
    expect(runs.find((run) => run.name === axisCheckName(axis))).toMatchObject({ conclusion: "success" });
  }
  const published = await readLatestReviewState(octokit, context);
  expect(published).toMatchObject({ initialFullStatus: "completed", baseline: { head } });
  expect(published?.pendingPublication).toBeUndefined();
  expect(pendingPublicationRetry(published!, context, stopped)).toBeNull();
});

async function stageThenFail(
  github: ReturnType<typeof fakeGitHub>,
  state: Partial<ReviewState> = {},
): Promise<string[]> {
  await publishInProgressCheck({
    activeAxes: reviewAxes,
    attempt: "delivery-1",
    context,
    octokit: github.octokit,
    review: { kind: "full", reason: "initial" },
  });
  github.comments.push({
    id: 900,
    body: encodeReviewState({
      schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
      baseline: null, updatedAt: "2026-12-01T10:00:00.000Z", ...state,
    } as ReviewState),
  });
  await Bun.sleep(5);
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit: github.octokit, report });
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => github.octokit,
    postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-1" },
  });
  return posted;
}

test("a staged report is not offered when an earlier failure at another stage keeps the retry from publishing it", async () => {
  // A turn failed at the axes stage and wrote its envelope; `continue` resumed
  // the axes, the resumed turn staged its report, then the session failed alone.
  const github = fakeGitHub();
  const posted = await stageThenFail(github, {
    failure: {
      ...identityEnvelope,
      failedStage: "axes",
    },
  } as Partial<ReviewState>);
  const state = await readLatestReviewState(github.octokit, context);
  expect(state?.failure?.failedStage).toBe("axes");
  expect(pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))).toBeNull();
  // So the comment asks for a full review instead of offering `continue`.
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
});

test("a staged report is not offered while the attempt's aggregate check could not be concluded", async () => {
  // The aggregate stays running, so the retry would leave `continue` to a session that is gone.
  const github = fakeGitHub({ rejectAggregateUpdate: true });
  const posted = await stageThenFail(github);
  expect(github.runs.find((run) => run.name === checkName)?.status).toBe("in_progress");
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
});

test("a report an earlier attempt staged is not offered or published after a later attempt stops", async () => {
  // Attempt 1 staged its report and stopped; a maintainer then asked for a
  // manual full review instead, which took new checks and stopped in its axes
  // before it staged anything.
  const github = fakeGitHub();
  expect(await stageThenFail(github)).toEqual([failedSessionReason(failure, "publish-staged")]);
  await Bun.sleep(5);
  await publishInProgressCheck({
    activeAxes: reviewAxes,
    attempt: "delivery-2",
    context,
    octokit: github.octokit,
    review: { kind: "full", reason: "manual" },
  });
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => github.octokit,
    postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-2" },
  });
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
  const state = await readLatestReviewState(github.octokit, context);
  expect(state?.pendingPublication).toBeDefined();
  expect(pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))).toBeNull();
});

test("a stale publication-stage envelope from another head does not make the staged report's offer", async () => {
  // A publication failure on an earlier head left its envelope; this attempt
  // staged its own report and then stopped. The route would refuse the envelope.
  const github = fakeGitHub();
  const posted = await stageThenFail(github, {
    failure: { ...identityEnvelope, headSha: "d".repeat(40), failedStage: "publication" },
  } as Partial<ReviewState>);
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
});

test("a report the superseded attempt stages after a same-plan replacement took over is not the replacement's", async () => {
  // Attempt 1 is still assembling when attempt 2, the same plan on the same
  // comparison, takes over its checks. Attempt 1 then stages; attempt 2 stops
  // before staging anything.
  const github = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-1", context, octokit: github.octokit,
    review: { kind: "full", reason: "initial" },
  });
  await Bun.sleep(5);
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-2", context, octokit: github.octokit,
    review: { kind: "full", reason: "manual" },
  });
  await Bun.sleep(5);
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit: github.octokit, report });
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => github.octokit,
    postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-2" },
  });
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
  const state = await readLatestReviewState(github.octokit, context);
  expect(state?.pendingPublication?.attempt).toBe("delivery-1");
  expect(stoppedAttempt(github.runs).attempt).toBe("delivery-2");
  expect(pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))).toBeNull();
});

test("a verdict for the same head against an earlier base does not strand the current comparison's staged report", async () => {
  // The pull request was retargeted without a new commit: its baseline
  // covers the old base, and the full review of the new base staged, then stopped.
  const github = fakeGitHub();
  const oldBase = "e".repeat(40);
  const posted = await stageThenFail(github, {
    baseline: {
      head, patchFingerprint: "f".repeat(64), findingsArtifactUrl: "https://github.com/acme/widget/pull/7#old",
      files: {}, report: { ...report, scope: { ...report.scope, base: oldBase } },
    },
  } as Partial<ReviewState>);
  expect(posted).toEqual([failedSessionReason(failure, "publish-staged")]);
  const state = await readLatestReviewState(github.octokit, context);
  expect(pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))?.report).toEqual(report);
});

test("a closed pull request is not offered the publication-only retry", async () => {
  const github = fakeGitHub({ prState: "closed" });
  const posted = await stageThenFail(github);
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(posted[0]).not.toContain("continue");
});

test("publication stops if the staged report or the checks' owner changed after the retry admitted it", async () => {
  const github = fakeGitHub();
  await stageThenFail(github);
  const admittedState = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(admittedState!, context, stoppedAttempt(github.runs));
  expect(admitted).not.toBeNull();
  const config = parseReviewConfig("");
  const admittedRecord = { pending: admitted!, failure: admittedState!.failure ?? null };

  // A failure envelope recorded after admission makes it stale too.
  const envelope = github.comments.find((comment) => comment.id === 900)!;
  const original = envelope.body;
  envelope.body = encodeReviewState({
    ...admittedState!, failure: { ...identityEnvelope, failedStage: "axes" },
  } as ReviewState);
  await expect(publishPendingReview({ config, context, octokit: github.octokit, admitted: admittedRecord }))
    .rejects.toBeInstanceOf(StaleRetryError);
  envelope.body = original;

  // Another attempt took over the checks after admission.
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-2", context, octokit: github.octokit,
    review: { kind: "full", reason: "manual" },
  });
  const before = github.writes.length;
  await expect(publishPendingReview({ config, context, octokit: github.octokit, admitted: admittedRecord }))
    .rejects.toThrow("took over the checks");
  await expect(publishPendingReview({ config, context, octokit: github.octokit, admitted: admittedRecord }))
    .rejects.toBeInstanceOf(StaleRetryError);
  // A replacement report staged since then is not the admitted one either.
  await Bun.sleep(5);
  await stageReviewPublication({ attempt: "delivery-2", context, identity, octokit: github.octokit, report });
  const afterStage = github.writes.length;
  await expect(publishPendingReview({ config, context, octokit: github.octokit, admitted: admittedRecord }))
    .rejects.toThrow("staged report or its failure changed");
  // Neither refusal wrote anything.
  expect(github.writes.slice(before, afterStage).every((write) => write.includes("/issues/"))).toBe(true);
  expect(github.writes.length).toBe(afterStage);
});

test("an attempt that stopped after its verdict check but before its state is offered the retry that finishes it", async () => {
  const github = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-1", context, octokit: github.octokit,
    review: { kind: "full", reason: "initial" },
  });
  github.comments.push({ id: 900, body: encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
  } as ReviewState) });
  await Bun.sleep(5);
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit: github.octokit, report });
  // Publication updates the checks, then GitHub rejects the state write.
  github.control.rejectStateWrites = true;
  await expect(publishPendingReview({ config: parseReviewConfig(""), context, octokit: github.octokit })).rejects.toThrow();
  github.control.rejectStateWrites = false;
  expect(github.runs.find((run) => run.name === checkName)).toMatchObject({ status: "completed", conclusion: "success" });

  // The session then ends as failed: the aggregate is reopened as incomplete
  // under this attempt, and the comment offers to finish the publication.
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => github.octokit,
    postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-1" },
  });
  expect(posted).toEqual([failedSessionReason(failure, "publish-staged")]);
  const aggregate = github.runs.find((run) => run.name === checkName);
  expect(aggregate).toMatchObject({ status: "completed", conclusion: "action_required" });
  expect(reviewAttemptOf(aggregate?.output.text)).toBe("delivery-1");
  const state = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(state!, context, stoppedAttempt(github.runs));
  expect(admitted?.report).toEqual(report);
  await publishPendingReview({
    config: parseReviewConfig(""), context, octokit: github.octokit,
    admitted: { pending: admitted!, failure: null },
  });
  const finished = await readLatestReviewState(github.octokit, context);
  expect(finished).toMatchObject({ baseline: { head, report } });
  expect(finished?.pendingPublication).toBeUndefined();
  expect(github.runs.find((run) => run.name === checkName)).toMatchObject({ status: "completed", conclusion: "success" });

  // Another attempt's half-published report is not this attempt's to reopen.
  const other = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-1", context, octokit: other.octokit,
    review: { kind: "full", reason: "initial" },
  });
  other.comments.push({ id: 900, body: encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
  } as ReviewState) });
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit: other.octokit, report });
  other.control.rejectStateWrites = true;
  await expect(publishPendingReview({ config: parseReviewConfig(""), context, octokit: other.octokit })).rejects.toThrow();
  other.control.rejectStateWrites = false;
  const otherPosted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => other.octokit,
    postComment: async (body) => { otherPosted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-2" },
  });
  expect(otherPosted).toEqual([failedSessionReason(failure, "verdict-published")]);
  expect(other.runs.find((run) => run.name === checkName)).toMatchObject({ conclusion: "success" });
});

test("a published retry reports each axis by its own coverage, and leaves an earlier comparison's incomplete axis alone", async () => {
  // A report that skips one axis; every axis was left incomplete by an attempt that ran them all.
  const skipped = reviewAxes[reviewAxes.length - 1]!;
  const active = reviewAxes.filter((axis) => axis !== skipped);
  const github = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-1", context, octokit: github.octokit,
    review: { kind: "full", reason: "initial" },
  });
  github.comments.push({ id: 900, body: encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
  } as ReviewState) });
  await Bun.sleep(5);
  const partial = {
    ...report, verdict: "REQUEST_CHANGES",
    coverage: { ...report.coverage, activeAxes: active, skippedAxes: [{ name: skipped, reason: "Does not apply to this change." }] },
  } as ReviewReport;
  await stageReviewPublication({
    attempt: "delivery-1", context, identity: { ...identity, activeAxes: active }, octokit: github.octokit, report: partial,
  });
  await concludeFailedSession({
    event: failure, octokitFor: () => github.octokit, postComment: async () => {},
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-1" },
  });
  const incompleteSkip = github.runs.find((run) => run.name === axisCheckName(skipped));
  expect(incompleteSkip).toMatchObject({ conclusion: "action_required" });
  const state = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(state!, context, stoppedAttempt(github.runs));
  await publishPendingReview({
    config: parseReviewConfig(""), context, octokit: github.octokit,
    admitted: { pending: admitted!, failure: null },
  });
  for (const axis of active) {
    expect([axis, github.runs.find((run) => run.name === axisCheckName(axis))?.conclusion]).toEqual([axis, "success"]);
  }
  // The skipped axis was not this report's to run: its earlier incomplete
  // check stays, and the skip has a check of its own, newest first.
  const skipRuns = github.runs.filter((run) => run.name === axisCheckName(skipped)).sort((a, b) => b.id - a.id);
  expect(skipRuns.map((run) => run.conclusion)).toEqual(["skipped", "action_required"]);
});

test("a retry publishes the record it checked, and a same-stage envelope that changed stops it", async () => {
  const config = parseReviewConfig("");
  // A publication-stage failure the retry admits.
  const github = fakeGitHub();
  const publicationFailure = { ...identityEnvelope, failedStage: "publication" };
  await stageThenFail(github, { failure: publicationFailure } as Partial<ReviewState>);
  const admittedState = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(admittedState!, context, stoppedAttempt(github.runs));
  expect(admitted).not.toBeNull();

  // The envelope is replaced by a retry-ineligible one at the same stage.
  const comment = github.comments.find((candidate) => candidate.id === 900)!;
  const original = comment.body;
  comment.body = encodeReviewState({
    ...admittedState!, failure: { ...publicationFailure, retryEligible: false },
  } as ReviewState);
  const before = github.writes.length;
  await expect(publishPendingReview({
    config, context, octokit: github.octokit, admitted: { pending: admitted!, failure: admittedState!.failure ?? null },
  })).rejects.toBeInstanceOf(StaleRetryError);
  expect(github.writes.length).toBe(before);
  comment.body = original;

  // A replacement report that appears after the check is not what is published.
  const replacement = { ...report, scope: { ...report.scope, claim: "Replacement" } } as ReviewReport;
  github.control.stateReads = 0;
  github.control.swapStateOnRead = {
    read: 2,
    body: encodeReviewState({
      ...admittedState!, pendingPublication: { ...admitted!, report: replacement, stagedAt: new Date().toISOString() },
    } as ReviewState),
  };
  await publishPendingReview({
    config, context, octokit: github.octokit, admitted: { pending: admitted!, failure: admittedState!.failure ?? null },
  });
  expect((await readLatestReviewState(github.octokit, context))?.baseline?.report.scope.claim).toBe("Fixture");
});

test("a failed retry keeps its own staged report retryable, and never reopens another comparison's verdict", async () => {
  const config = parseReviewConfig("");
  const message = "Publication retry failed.";
  const github = fakeGitHub();
  await stageThenFail(github);
  const state = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))!;
  // The retry's own state write fails after its verdict check landed.
  github.control.rejectStateWrites = true;
  await expect(publishPendingReview({
    config, context, octokit: github.octokit, admitted: { pending: admitted, failure: null },
  })).rejects.toThrow();
  github.control.rejectStateWrites = false;
  expect(await reopenStagedAttempt({ attempt: "delivery-1", context, message, octokit: github.octokit })).toBe(true);
  const aggregate = github.runs.find((run) => run.name === checkName);
  expect(aggregate).toMatchObject({ conclusion: "action_required" });
  expect(reviewAttemptOf(aggregate?.output.text)).toBe("delivery-1");
  const again = await readLatestReviewState(github.octokit, context);
  expect(pendingPublicationRetry(again!, context, stoppedAttempt(github.runs))?.report).toEqual(report);

  // After a retarget, the newest aggregate is the newer comparison's verdict:
  // neither a late failure callback nor a failed retry reopens it.
  const retargeted = fakeGitHub();
  await stageThenFail(retargeted);
  retargeted.runs.push({
    id: 999, name: checkName, head_sha: head, started_at: "2026-12-01T12:00:00.000Z",
    external_id: `known-good-review:7:${"e".repeat(40)}:${head}:full:initial`,
    status: "completed", conclusion: "success", output: { title: "Slop Sheriff: review complete" },
  });
  expect(await reopenStagedAttempt({ attempt: "delivery-1", context, message, octokit: retargeted.octokit })).toBe(false);
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure, octokitFor: () => retargeted.octokit, postComment: async (body) => { posted.push(body); },
    target: { headSha: head, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-1" },
  });
  expect(retargeted.runs.find((run) => run.id === 999)).toMatchObject({ conclusion: "success" });
  expect(posted[0]).not.toContain("continue");
});

test("a retry that cannot recheck its admitted report writes nothing", async () => {
  const github = fakeGitHub();
  await stageThenFail(github);
  const state = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(state!, context, stoppedAttempt(github.runs))!;
  const before = github.writes.length;
  github.control.rejectNextStateRead = true;
  await expect(publishPendingReview({
    config: parseReviewConfig(""), context, octokit: github.octokit, admitted: { pending: admitted, failure: null },
  })).rejects.toBeInstanceOf(StaleRetryError);
  expect(github.writes.length).toBe(before);
});

test("an ordinary publication-stage turn failure still lets continue publish the attempt's staged report", async () => {
  // The turn failed while publishing: telemetry records the publication
  // envelope, then the generic writer concludes the aggregate, with no owner marker.
  const github = fakeGitHub();
  await publishInProgressCheck({
    activeAxes: reviewAxes, attempt: "delivery-1", context, octokit: github.octokit,
    review: { kind: "full", reason: "initial" },
  });
  github.comments.push({ id: 900, body: encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
  } as ReviewState) });
  await stageReviewPublication({ attempt: "delivery-1", context, identity, octokit: github.octokit, report });
  await writeReviewFailureState({
    context, octokit: github.octokit,
    failure: { ...identityEnvelope, failedStage: "publication" } as Parameters<typeof writeReviewFailureState>[0]["failure"],
  });
  await publishFailClosedCheck({ context, message: "Publication failed.", octokit: github.octokit });
  expect(reviewAttemptOf(github.runs.find((run) => run.name === checkName)?.output.text)).toBeNull();

  const state = await readLatestReviewState(github.octokit, context);
  const admitted = pendingPublicationRetry(state!, context, null);
  expect(admitted?.attempt).toBe("delivery-1");
  await publishPendingReview({
    config: parseReviewConfig(""), context, octokit: github.octokit,
    admitted: { pending: admitted!, failure: state!.failure ?? null },
  });
  expect(await readLatestReviewState(github.octokit, context)).toMatchObject({ baseline: { head, report } });
});
