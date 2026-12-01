import { expect, spyOn, test } from "bun:test";
import { fixtureAppId } from "./preload";
import { Octokit } from "@octokit/rest";
import {
  axisCheckName,
  checkName,
  publishInProgressCheck,
  reviewAttemptOf,
} from "../src/github/publication";
import type { TrustedGitHubContext } from "../src/github/trusted-context";
import { reviewBotLogin } from "../src/github/comment-identity";
import { planDispatch } from "../src/github/inbound";
import { requestsManualFullReview } from "../src/github/manual-full";
import { decodeReviewState, encodeReviewState, type ReviewState } from "../src/github/review-state";
import { reviewAxes } from "../src/review/axes";
import {
  concludeFailedSession,
  failedSessionEvent,
  failedSessionReason,
  type FailedSessionEvent,
} from "../src/github/session-failure";

// Recorded from the production session that failed on 25 Nov 2026 (wrun_41M8…),
// on Eve 0.52.5: the turn step exhausted its retries, so Eve emitted only
// `session.failed`. Eve 1.6 records the same failure as a failed
// `session.ended`, which failedSessionEvent reads into this shape.
const recordedFailure: FailedSessionEvent = {
  code: "FatalError",
  details: {
    errorId: "a24f285c-d3d0-40e6-8c10-f9ea00484130",
    name: "FatalError",
  },
  message:
    'Step "step//eve@0.52.5//turnStep" failed after 3 retries: Sandbox template "eve-sbx-tpl-vercel-af283af97566a823-80d8d1b1cfde9167a997" is not provisioned',
  sessionId: "wrun_41M89CSZX40GS9RY1ZW693RGPT",
};

interface CheckRun {
  readonly id: number;
  readonly headSha?: string;
  readonly name: string;
  /** Names the pull request the run belongs to; defaults to PR 7's. */
  readonly external_id?: string;
  status: string;
  conclusion: string | null;
  output?: { readonly title?: string; readonly summary?: string; readonly text?: string } | undefined;
  /** The App that published the run; defaults to this deployment's. */
  readonly app?: { readonly id: number };
}

const botUser = { id: 123, login: reviewBotLogin, type: "Bot" };

function fakeGitHub(
  runs: CheckRun[],
  options: {
    readonly rejectUpdate?: number;
    rejections?: number;
    /** The pull request's current head; the review state comments live on PR 7. */
    readonly pullHead?: string;
    readonly draft?: boolean;
    readonly stateComments?: { id: number; body: string }[];
  } = {},
) {
  const updates: { id: number; body: Record<string, unknown> }[] = [];
  const comments = options.stateComments ?? [];
  const octokit = new Octokit({
    request: {
      fetch: async (resource: Request | string | URL, init?: RequestInit) => {
        const url = new URL(String(resource));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/repos/acme/widget/pulls/7") {
          return Response.json({
            number: 7, draft: options.draft ?? false, head: { sha: options.pullHead ?? "head" }, base: { sha: "base" },
          });
        }
        if (url.pathname === "/repos/acme/widget/issues/7/comments") {
          if (method === "GET") return Response.json(comments.map((comment) => ({ ...comment, user: botUser })));
          const body = String((JSON.parse(String(init?.body)) as { body: string }).body);
          const created = { id: 1000 + comments.length, body };
          comments.push(created);
          return Response.json({ ...created, user: botUser });
        }
        const edited = url.pathname.match(/^\/repos\/acme\/widget\/issues\/comments\/(\d+)$/);
        if (method === "PATCH" && edited) {
          const comment = comments.find((candidate) => candidate.id === Number(edited[1]));
          if (!comment) return Response.json({ message: "Not Found" }, { status: 404 });
          comment.body = String((JSON.parse(String(init?.body)) as { body: string }).body);
          return Response.json({ ...comment, user: botUser });
        }
        const listed = url.pathname.match(/^\/repos\/acme\/widget\/commits\/([^/]+)\/check-runs$/);
        if (method === "GET" && listed) {
          const name = url.searchParams.get("check_name");
          const matching = runs.filter((run) =>
            run.name === name && (run.headSha ?? "head") === listed[1])
            .map((run) => ({ external_id: `${run.name}:7:${run.headSha ?? "head"}`, ...run }));
          return Object.defineProperty(Response.json({ total_count: matching.length, check_runs: matching.map((run) => ({ app: { id: fixtureAppId }, ...run })) }), "url", { value: url.href });
        }
        const update = url.pathname.match(/^\/repos\/acme\/widget\/check-runs\/(\d+)$/);
        if (method === "PATCH" && update) {
          const id = Number(update[1]);
          if (id === options.rejectUpdate && (options.rejections ?? Infinity) > 0) {
            if (options.rejections !== undefined) options.rejections -= 1;
            return Response.json({ message: "Validation Failed" }, { status: 422 });
          }
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          updates.push({ id, body });
          const run = runs.find((candidate) => candidate.id === id);
          if (run) {
            run.status = String(body.status);
            run.conclusion = (body.conclusion as string | undefined) ?? null;
            if (body.output) run.output = body.output as CheckRun["output"];
          }
          return Response.json({ id, html_url: `https://github.com/acme/widget/runs/${id}` });
        }
        throw new Error(`Unexpected GitHub request ${method} ${url.pathname}`);
      },
    },
  });
  return { octokit, updates };
}

const target = {
  headSha: "head",
  installationId: 1,
  owner: "acme",
  pullRequest: 7 as number | null,
  repo: "widget",
  reviewAttempt: "delivery-1",
};

const fixtureReport = {
  schemaVersion: 2, kind: "code-review", generatedAt: "2026-11-25T10:00:00.000Z", verdict: "APPROVE",
  scope: { claim: "Fixture", base: "base", head: "head", dirtyState: "clean" },
  coverage: { activeAxes: ["deduplication"], skippedAxes: [], staticOnly: [], unreached: [] },
  churn: { window: "90 days", symbolCoverage: [], fileFallbacks: [] },
  probes: [], findings: [], verifiedClaims: [], limitations: [],
} as const;

function stateComment(state: Partial<ReviewState>): { id: number; body: string } {
  return {
    id: 500,
    body: encodeReviewState({
      schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
      baseline: null, updatedAt: "2026-11-25T10:00:00.000Z", ...state,
    } as ReviewState),
  };
}

const attemptText = (attempt: string) => `<!-- slop-sheriff:review-attempt:${attempt} -->`;

function runningReviewChecks(
  headSha = "head",
  firstId = 1,
  attempt: string | null = "delivery-1",
): CheckRun[] {
  return [
    {
      id: firstId,
      headSha,
      name: checkName,
      status: "in_progress",
      conclusion: null,
      ...attempt === null ? {} : { output: { text: attemptText(attempt) } },
    },
    ...reviewAxes.map((axis, index) => ({
      id: firstId + 10 + index,
      headSha,
      name: axisCheckName(axis),
      status: "in_progress",
      conclusion: null,
    })),
  ];
}

test("a session that fails after its step retries concludes every check it left running", async () => {
  const runs = runningReviewChecks();
  const { octokit, updates } = fakeGitHub(runs);
  const comments: string[] = [];

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });

  expect(runs.map((run) => [run.name, run.status, run.conclusion])).toEqual(
    runs.map((run) => [run.name, "completed", "action_required"]),
  );
  expect(updates).toHaveLength(1 + reviewAxes.length);
  const aggregate = updates.find((update) => update.id === 1)?.body as {
    output: { title: string; summary: string };
  };
  expect(aggregate.output.title).toBe("Slop Sheriff: review incomplete");
  expect(aggregate.output.summary).toContain("REVIEW INCOMPLETE");
  expect(aggregate.output.summary).toContain("Error id: a24f285c-d3d0-40e6-8c10-f9ea00484130");
  expect(aggregate.output.summary).toContain("FatalError");
  expect(comments).toEqual([failedSessionReason(recordedFailure)]);
});

test("a failed review concludes its own head's checks, not a newer review's on the advanced head", async () => {
  // The pull request moved from head-a to head-b and a newer review created
  // its checks on head-b before the old session's failure event arrived.
  const old = runningReviewChecks("head-a", 100);
  const newer = runningReviewChecks("head-b", 200, "delivery-2");
  const { octokit } = fakeGitHub([...old, ...newer]);

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target: { ...target, headSha: "head-a" },
  });

  expect(old.every((run) => run.status === "completed" && run.conclusion === "action_required"))
    .toBe(true);
  expect(newer.every((run) => run.status === "in_progress")).toBe(true);
});

test("one rejected check update does not leave the other checks running, and the log names it", async () => {
  const runs = runningReviewChecks();
  const { octokit } = fakeGitHub(runs, { rejectUpdate: 11 });
  const comments: string[] = [];
  const logged: unknown[] = [];
  const info = spyOn(console, "info").mockImplementation((line: unknown) => { logged.push(JSON.parse(String(line))); });

  try {
    await concludeFailedSession({
      event: recordedFailure,
      octokitFor: () => octokit,
      postComment: async (body) => { comments.push(body); },
      target,
    });
  } finally {
    info.mockRestore();
  }

  expect(runs.filter((run) => run.status !== "completed").map((run) => run.id)).toEqual([11]);
  expect(runs[0]).toMatchObject({ status: "completed", conclusion: "action_required" });
  expect(comments).toHaveLength(1);
  // The log counts the checks that did conclude and names the one that did not.
  expect(logged).toContainEqual(expect.objectContaining({
    event: "known-good-review.session_failure.concluded",
    concludedChecks: runs.length - 1,
    unconcludedChecks: [{ check: runs.find((run) => run.id === 11)?.name, error: "HttpError", status: 422 }],
  }));
});

test("a replacement review on the same head keeps the runs it took over from the failed attempt", async () => {
  // The old attempt's checks are running when an authorized manual full review
  // is accepted for the same commit and takes the runs over, and only then
  // does the old session's failure event arrive.
  const runs = runningReviewChecks("head", 1, "delivery-1");
  const { octokit } = fakeGitHub(runs);
  const context: TrustedGitHubContext = {
    baseSha: "base",
    headSha: "head",
    installationId: 1,
    owner: "acme",
    pullRequest: 7,
    repo: "widget",
    repository: "acme/widget",
    repositoryCreatedAt: 0,
    repositoryId: "R_widget",
  };
  await publishInProgressCheck({
    activeAxes: reviewAxes,
    attempt: "delivery-2",
    context,
    octokit,
    review: { kind: "full", reason: "manual" },
  });
  expect(reviewAttemptOf(runs[0]?.output?.text)).toBe("delivery-2");

  const lateComments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { lateComments.push(body); },
    target: { ...target, reviewAttempt: "delivery-1" },
  });
  expect(runs.every((run) => run.status === "in_progress")).toBe(true);
  // The late comment does not ask for a rerun while the replacement runs.
  expect(lateComments).toEqual([failedSessionReason(recordedFailure, "other-attempt-running")]);
  expect(requestsManualFullReview(lateComments[0] ?? "")).toBe(false);

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target: { ...target, reviewAttempt: "delivery-2" },
  });
  expect(runs.every((run) => run.status === "completed" && run.conclusion === "action_required"))
    .toBe(true);
});

test("a session and checks from before attempts were recorded still conclude", async () => {
  const runs = runningReviewChecks("head", 1, null);
  const { octokit } = fakeGitHub(runs);
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target: { ...target, reviewAttempt: null },
  });
  expect(runs.every((run) => run.status === "completed")).toBe(true);
});

test("a transiently rejected check update is retried in the same pass", async () => {
  const runs = runningReviewChecks();
  const { octokit } = fakeGitHub(runs, { rejectUpdate: 11, rejections: 1 });

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });

  expect(runs.every((run) => run.status === "completed" && run.conclusion === "action_required"))
    .toBe(true);
});

test("a second pass by the same attempt reaches an axis whose updates were all rejected", async () => {
  const runs = runningReviewChecks();
  const options: { readonly rejectUpdate: number; rejections: number } = { rejectUpdate: 11, rejections: 2 };
  const { octokit, updates } = fakeGitHub(runs, options);
  const fail = () => concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });

  await fail();
  expect(runs.filter((run) => run.status !== "completed").map((run) => run.id)).toEqual([11]);
  expect(reviewAttemptOf(runs[0]?.output?.text)).toBe("delivery-1");
  const aggregateUpdates = updates.filter((update) => update.id === 1).length;

  await fail();
  expect(runs.every((run) => run.status === "completed")).toBe(true);
  expect(updates.filter((update) => update.id === 1)).toHaveLength(aggregateUpdates);
});

test("a failed session never overwrites checks that already completed", async () => {
  const runs: CheckRun[] = [
    { id: 1, name: checkName, status: "in_progress", conclusion: null, output: { text: attemptText("delivery-1") } },
    { id: 2, name: axisCheckName("deduplication"), status: "completed", conclusion: "success" },
    { id: 3, name: axisCheckName("engineering-quality"), status: "in_progress", conclusion: null },
  ];
  const { octokit, updates } = fakeGitHub(runs);

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });

  expect(updates.map((update) => update.id).sort()).toEqual([1, 3]);
  expect(runs[1]).toMatchObject({ status: "completed", conclusion: "success" });
});

test("a published review is left as it is", async () => {
  const runs: CheckRun[] = [
    { id: 1, name: checkName, status: "completed", conclusion: "success", output: { text: attemptText("delivery-1") } },
    { id: 2, name: axisCheckName("deduplication"), status: "completed", conclusion: "success" },
  ];
  const { octokit, updates } = fakeGitHub(runs);
  const comments: string[] = [];

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });

  expect(updates).toEqual([]);
  expect(comments).toEqual([failedSessionReason(recordedFailure, "verdict-published")]);
  expect(comments[0]).toContain("already published");
  expect(requestsManualFullReview(comments[0] ?? "")).toBe(false);
});

test("another App's newer run with the same name and pull request is never taken for this review's", async () => {
  // Another App installed on the repository publishes a completed
  // `slop-sheriff` run on the same head, newer than this review's own.
  const runs: CheckRun[] = [
    ...runningReviewChecks(),
    {
      id: 900, name: checkName, status: "completed", conclusion: "success",
      output: { text: attemptText("delivery-other") }, app: { id: 99 },
    },
  ];
  const { octokit, updates } = fakeGitHub(runs);
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });
  // This review's own checks are concluded and the comment offers a rerun,
  // instead of pointing at a verdict that is not this App's.
  expect(updates.map((update) => update.id).sort((a, b) => a - b))
    .toEqual(runs.filter((run) => run.app === undefined).map((run) => run.id));
  expect(runs.find((run) => run.id === 900)).toMatchObject({ status: "completed", conclusion: "success" });
  expect(comments).toEqual([failedSessionReason(recordedFailure)]);
});

test("a first review that fails with no review state yet is recorded as failed", async () => {
  // An authorized manual full review accepted before the pull request had any state.
  const stateComments: { id: number; body: string }[] = [];
  const { octokit } = fakeGitHub(runningReviewChecks(), { stateComments });
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });
  expect(stateComments).toHaveLength(1);
  const recorded = decodeReviewState(stateComments[0]!.body);
  expect(recorded).toMatchObject({ pullRequest: 7, initialFullStatus: "failed", baseline: null });
  // No failure envelope, so nothing offers continuation; the comment asks for a full rerun.
  expect(recorded?.failure).toBeUndefined();
  expect(comments).toEqual([failedSessionReason(recordedFailure)]);
  expect(requestsManualFullReview(comments[0] ?? "")).toBe(true);
  expect(planDispatch({ action: "synchronize", draft: false, head: "next", state: { kind: "valid", state: recorded! } }))
    .toMatchObject({ plan: { kind: "fail-closed", reason: "lost-baseline" } });
});

test("a late failure on a head the pull request has left names that commit and offers no rerun", async () => {
  const old = runningReviewChecks("0123456789abcdef0123", 100);
  const newer = runningReviewChecks("newer", 200, "delivery-2");
  const { octokit } = fakeGitHub([...old, ...newer], { pullHead: "newer", stateComments: [] });
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target: { ...target, headSha: "0123456789abcdef0123" },
  });
  expect(newer.every((run) => run.status === "in_progress")).toBe(true);
  // The old checks are concluded with the diagnosis only, no rerun command.
  expect(old.every((run) => run.status === "completed")).toBe(true);
  for (const run of old) {
    expect(run.output?.summary ?? "").toContain("Error id: a24f285c-d3d0-40e6-8c10-f9ea00484130");
    expect(requestsManualFullReview(run.output?.summary ?? "")).toBe(false);
  }
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain("`0123456789ab`");
  expect(comments[0]).toContain("moved to a newer commit");
  expect(requestsManualFullReview(comments[0] ?? "")).toBe(false);
});

test("a verdict published against another base does not stand in for the current diff", async () => {
  // Same head, but the pull request was retargeted to a new base after the verdict.
  const stateComments = [stateComment({ initialFullStatus: "completed", baseline: {
    head: "head", patchFingerprint: "a".repeat(64), files: {},
    findingsArtifactUrl: "https://github.com/acme/widget/runs/1",
    report: { ...fixtureReport, scope: { ...fixtureReport.scope, base: "old-base" } },
  } } as unknown as Partial<ReviewState>)];
  const { octokit } = fakeGitHub(runningReviewChecks(), { stateComments });
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });
  expect(comments).toEqual([failedSessionReason(recordedFailure)]);
});

test("a failure on a draft pull request does not offer a rerun the draft would cancel", async () => {
  const runs = runningReviewChecks();
  const { octokit } = fakeGitHub(runs, { draft: true, stateComments: [stateComment({ initialFullStatus: "running" })] });
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });
  expect(runs.every((run) => run.status === "completed")).toBe(true);
  expect(comments[0]).toContain("is a draft");
  expect(requestsManualFullReview(comments[0] ?? "")).toBe(false);
});

test("an existing review state that does not decode is left for recovery, not overwritten", async () => {
  // A recognized state comment whose payload cannot be read, as when one of its parts is missing.
  const unreadable = { id: 500, body: "## ⏳ Slop Sheriff: in progress\n\n<!-- known-good-review:state\nnot-a-state\n-->" };
  const stateComments = [{ ...unreadable }];
  const { octokit } = fakeGitHub(runningReviewChecks(), { stateComments });
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });
  expect(stateComments).toEqual([unreadable]);
});

test("a failed rerun on a head with a published verdict points to that verdict instead of another rerun", async () => {
  // A review published its verdict for this head, then an authorized manual
  // rerun of the same head took new checks and failed.
  const stateComments = [stateComment({ initialFullStatus: "completed", baseline: {
    head: "head", patchFingerprint: "a".repeat(64), files: {},
    findingsArtifactUrl: "https://github.com/acme/widget/runs/1", report: fixtureReport,
  } } as unknown as Partial<ReviewState>)];
  const before = stateComments[0]!.body;
  const runs = runningReviewChecks();
  const { octokit } = fakeGitHub(runs, { stateComments });
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async (body) => { comments.push(body); },
    target,
  });
  expect(runs.every((run) => run.status === "completed" && run.conclusion === "action_required")).toBe(true);
  expect(stateComments[0]!.body).toBe(before);
  expect(comments[0]).toContain("already published");
  expect(requestsManualFullReview(comments[0] ?? "")).toBe(false);
});

test("a failed initial review is recorded as failed, so a later push waits for a manual rerun", async () => {
  const runs = runningReviewChecks();
  const stateComments = [stateComment({ initialFullStatus: "running" })];
  const { octokit } = fakeGitHub(runs, { stateComments });
  const push = (state: ReviewState | null) => planDispatch({
    action: "synchronize", draft: false, head: "next",
    state: state === null ? { kind: "absent" } : { kind: "valid", state },
  });
  // Before: the review still reads as running, so a push would start another automatic full review.
  expect(push(decodeReviewState(stateComments[0]!.body))).toMatchObject({ plan: { kind: "full", reason: "initial" } });

  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });

  const recorded = decodeReviewState(stateComments[0]!.body);
  expect(recorded).toMatchObject({ initialFullStatus: "failed", baseline: null });
  expect(push(recorded)).toMatchObject({ plan: { kind: "fail-closed", reason: "lost-baseline" } });
});


test("a failed initial review that was still debouncing on its head is recorded as failed too", async () => {
  const stateComments = [stateComment({ initialFullStatus: "debouncing" })];
  const { octokit } = fakeGitHub(runningReviewChecks(), { stateComments });
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => octokit,
    postComment: async () => {},
    target,
  });
  expect(decodeReviewState(stateComments[0]!.body)).toMatchObject({ initialFullStatus: "failed" });
});

test("the review state is left alone when another attempt holds the checks, the head moved, a baseline exists or a publication is pending", async () => {
  const baseline = {
    head: "older", patchFingerprint: "a".repeat(64), files: {},
    findingsArtifactUrl: "https://github.com/acme/widget/runs/1",
    report: { ...fixtureReport, scope: { ...fixtureReport.scope, head: "older" } },
  };
  const pendingPublication = {
    identity: {
      baseSha: "a".repeat(40), headSha: "b".repeat(40), patchFingerprint: "c".repeat(64),
      executionRevision: "review-report-v2", planKind: "full", repositoryId: "R_widget", pullRequest: 7,
      baselineHead: null, reviewPaths: [], activeAxes: ["deduplication"], selectedFindingIds: [],
    },
    report: { ...fixtureReport, scope: { ...fixtureReport.scope, base: "a".repeat(40), head: "b".repeat(40) } },
    stagedAt: "2026-11-25T10:00:00.000Z",
  };
  const stagedHead = "b".repeat(40);
  for (const [name, runs, options, state, headSha] of [
    ["another attempt", runningReviewChecks("head", 1, "delivery-2"), {}, { initialFullStatus: "running" }, "head"],
    ["moved head", runningReviewChecks(), { pullHead: "newer" }, { initialFullStatus: "running" }, "head"],
    ["baseline", runningReviewChecks(), {}, { initialFullStatus: "completed", baseline }, "head"],
    ["debouncing with a moved head", runningReviewChecks(), { pullHead: "newer" }, { initialFullStatus: "debouncing" }, "head"],
    // A report staged for the failed attempt's own head and base.
    ["pending publication", runningReviewChecks(stagedHead), { pullHead: stagedHead },
      { initialFullStatus: "running", pendingPublication }, stagedHead],
  ] as const) {
    const stateComments = [stateComment(state as Partial<ReviewState>)];
    const before = structuredClone(stateComments);
    const { octokit } = fakeGitHub(runs, { ...options, stateComments });
    await concludeFailedSession({
      event: recordedFailure,
      octokitFor: () => octokit,
      postComment: async () => {},
      target: { ...target, headSha },
    });
    // No state comment was edited or appended.
    expect([name, stateComments]).toEqual([name, before]);
  }
});

test("the failure comment is still posted when the checks cannot be reached", async () => {
  const comments: string[] = [];
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => { throw new Error("Connect token rejected"); },
    postComment: async (body) => { comments.push(body); },
    target,
  });
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => { throw new Error("unreachable"); },
    postComment: async (body) => { comments.push(body); },
    target: { ...target, headSha: null },
  });
  expect(comments).toHaveLength(2);
  // With no checks to read, each comment still names the error and a rerun command the parser accepts.
  for (const comment of comments) {
    expect(comment).toContain("Error id: a24f285c-d3d0-40e6-8c10-f9ea00484130");
    expect(requestsManualFullReview(comment)).toBe(true);
  }
});

test("the recorded reason bounds the message as Eve's own comment did", () => {
  const reason = failedSessionReason(recordedFailure);
  const shown = reason.match(/\(FatalError: (.*)\)\./)?.[1] ?? "";
  expect(shown.length).toBeLessThanOrEqual(160);
  expect(reason).toContain("`@slop-sheriff full review`");
  expect(failedSessionReason({ code: "WORKFLOW_FAILED", message: "", sessionId: "s" }))
    .toContain("(WORKFLOW_FAILED).");
});

test("every field of the reason is bounded, so the comment and summaries always fit", () => {
  const huge = "x".repeat(70_000);
  for (const event of [
    { code: huge, message: huge, sessionId: "s" },
    { code: "C", details: { errorId: huge, name: huge }, message: huge, sessionId: "s" },
  ]) {
    expect(failedSessionReason(event).length).toBeLessThan(600);
  }
  // Each field keeps to its own limit: class 64, message 160, error id 80 characters.
  const reason = failedSessionReason({
    code: "C", details: { errorId: "i".repeat(500), name: "n".repeat(500) }, message: "m".repeat(500), sessionId: "s",
  });
  const fields = reason.match(/\((n+…?): (m+…?)\)\.\nError id: (i+…?)\n/);
  expect(fields).not.toBeNull();
  const [, name = "", message = "", id = ""] = fields ?? [];
  expect([name.length, message.length, id.length]).toEqual([64, 160, 80]);
});

test("the message excerpt never splits a character at its bound", () => {
  const reason = failedSessionReason({
    code: "FatalError",
    message: `${"a".repeat(158)}👩‍👩‍👧 then more`,
    sessionId: "s",
  });
  expect(reason).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(reason).toContain(`${"a".repeat(158)}…`);
  // With room for the first person of the family but not the whole grapheme,
  // the excerpt still goes straight to the ellipsis.
  const roomForOne = failedSessionReason({ code: "FatalError", message: `${"a".repeat(157)}👩‍👩‍👧 then more`, sessionId: "s" });
  expect(roomForOne).toContain(`${"a".repeat(157)}…)`);
});

test("a failed session.ended reads as the failure the handler concludes, and a normal end as none", () => {
  expect(failedSessionEvent({
    outcome: "failed",
    error: { code: "FatalError", id: "a24f285c-d3d0-40e6-8c10-f9ea00484130", message: recordedFailure.message },
  }, recordedFailure.sessionId)).toEqual({ ...recordedFailure, details: { errorId: "a24f285c-d3d0-40e6-8c10-f9ea00484130" } });
  expect(failedSessionEvent({ outcome: "completed" }, "s")).toBeNull();
  // A failure with no error still concludes, under a generic code.
  expect(failedSessionEvent({ outcome: "failed" }, "s")).toEqual({
    code: "SESSION_FAILED", details: {}, message: "", sessionId: "s",
  });
});

test("a failed session with no pull request concludes nothing it cannot tell apart, and still posts its comment", async () => {
  // Without the pull request, the head's runs could be another pull request's.
  const runs = runningReviewChecks();
  const { octokit, updates } = fakeGitHub(runs);
  const comments: string[] = [];
  let clients = 0;
  await concludeFailedSession({
    event: recordedFailure,
    octokitFor: () => { clients += 1; return octokit; },
    postComment: async (body) => { comments.push(body); },
    target: { ...target, pullRequest: null },
  });
  // The handler stops before it reads any check, so no run can be mistaken for its own.
  expect(clients).toBe(0);
  expect(updates).toEqual([]);
  expect(runs.every((run) => run.status === "in_progress")).toBe(true);
  expect(comments).toEqual([failedSessionReason(recordedFailure)]);
});
