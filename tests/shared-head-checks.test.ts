import { expect, test } from "bun:test";
import { fixtureAppId } from "./preload";
import { Octokit } from "@octokit/rest";
import { reviewBotLogin } from "../src/github/comment-identity";
import {
  axisCheckName,
  checkName,
  publishFailClosedCheck,
  publishInProgressCheck,
  publishReview,
  reviewAttemptOf,
} from "../src/github/publication";
import { decodeReviewState, encodeReviewState, type ReviewState } from "../src/github/review-state";
import { concludeFailedSession, failedSessionReason, type FailedSessionEvent } from "../src/github/session-failure";
import type { TrustedGitHubContext } from "../src/github/trusted-context";
import { reviewAxes } from "../src/review/axes";
import type { ReviewReport } from "../src/review/findings";

// Two open pull requests propose the same branch against two bases, so they
// share one head commit and every check run on it.
const shared = "5".repeat(40);
const bases: Readonly<Record<number, string>> = { 7: "7".repeat(40), 8: "8".repeat(40) };

interface Run {
  readonly id: number;
  name: string;
  readonly head_sha: string;
  external_id: string;
  status: string;
  conclusion: string | null;
  /** Order of the run's latest completion, which `filter=latest` sorts by. */
  completedAt: number | null;
  output: { readonly title?: string; readonly summary?: string; readonly text?: string };
}

const failure: FailedSessionEvent = {
  code: "FatalError",
  details: { errorId: "e-7", name: "FatalError" },
  message: 'Step "turnStep" failed after 3 retries',
  sessionId: "wrun_pr7",
};

function fakeGitHub() {
  const runs: Run[] = [];
  const comments = new Map<number, { id: number; body: string }[]>([[7, []], [8, []]]);
  let nextId = 1;
  let completions = 0;
  let laterPages = 0;
  const octokit = new Octokit({
    request: {
      fetch: async (resource: Request | string | URL, init?: RequestInit) => {
        const url = new URL(String(resource));
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
        const pull = url.pathname.match(/^\/repos\/acme\/widget\/pulls\/(\d+)(\/files)?$/);
        if (method === "GET" && pull) {
          if (pull[2]) return Response.json([]);
          const number = Number(pull[1]);
          return Response.json({
            number, state: "open", draft: false, head: { sha: shared }, base: { sha: bases[number] },
          });
        }
        const thread = url.pathname.match(/^\/repos\/acme\/widget\/issues\/(\d+)\/comments$/);
        if (thread) {
          const list = comments.get(Number(thread[1]))!;
          if (method === "GET") return Response.json(list.map((comment) => ({ ...comment, user: botUser })));
          const created = { id: nextId++, body: String(body.body) };
          list.push(created);
          return Response.json({ ...created, user: botUser });
        }
        const edited = url.pathname.match(/^\/repos\/acme\/widget\/issues\/comments\/(\d+)$/);
        if (method === "PATCH" && edited) {
          const comment = [...comments.values()].flat().find((candidate) => candidate.id === Number(edited[1]));
          if (!comment) return Response.json({ message: "Not Found" }, { status: 404 });
          comment.body = String(body.body);
          return Response.json({ ...comment, user: botUser });
        }
        const listed = url.pathname.match(/^\/repos\/acme\/widget\/commits\/([^/]+)\/check-runs$/);
        if (method === "GET" && listed) {
          const named = runs.filter((run) =>
            run.head_sha === listed[1] && run.name === url.searchParams.get("check_name"));
          // GitHub's default `filter=latest` keeps every unfinished run but only
          // the most recently completed one of each name.
          const newest = Math.max(...named.map((run) => run.completedAt ?? -1));
          const visible = (url.searchParams.get("filter") === "all"
            ? named
            : named.filter((run) => run.completedAt === null || run.completedAt === newest))
            .sort((left, right) => right.id - left.id);
          // One run per page, newest first, so PR 8's newer run comes first and
          // PR 7's own run is only reachable by following GitHub's `next` link.
          const page = Number(url.searchParams.get("page") ?? "1");
          if (page > 1) laterPages += 1;
          const next = new URL(url.href);
          next.searchParams.set("page", String(page + 1));
          return Object.defineProperty(Response.json(
            { total_count: visible.length, check_runs: visible.slice(page - 1, page).map((run) => ({ app: { id: fixtureAppId }, ...run })) },
            page < visible.length ? { headers: { link: `<${next.href}>; rel="next"` } } : {},
          ), "url", { value: url.href });
        }
        if (method === "POST" && url.pathname === "/repos/acme/widget/check-runs") {
          const run: Run = {
            id: nextId++,
            name: String(body.name),
            head_sha: String(body.head_sha),
            external_id: String(body.external_id),
            status: String(body.status),
            conclusion: (body.conclusion as string | undefined) ?? null,
            completedAt: body.status === "completed" ? ++completions : null,
            output: (body.output ?? {}) as Run["output"],
          };
          runs.push(run);
          return Response.json({ ...run, html_url: `https://github.com/acme/widget/runs/${run.id}` });
        }
        const update = url.pathname.match(/^\/repos\/acme\/widget\/check-runs\/(\d+)$/);
        if (method === "PATCH" && update) {
          const run = runs.find((candidate) => candidate.id === Number(update[1]));
          if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
          // GitHub applies a name or external id an update sends.
          if (typeof body.name === "string") run.name = body.name;
          if (typeof body.external_id === "string") run.external_id = body.external_id;
          run.status = String(body.status ?? run.status);
          run.conclusion = (body.conclusion as string | undefined) ?? null;
          if (run.status === "completed") run.completedAt = ++completions;
          if (body.output) run.output = body.output as Run["output"];
          return Response.json({ ...run, html_url: `https://github.com/acme/widget/runs/${run.id}` });
        }
        throw new Error(`Unexpected GitHub request ${method} ${url.pathname}`);
      },
    },
  });
  return { comments, octokit, runs, laterPages: () => laterPages };
}

const botUser = { id: 123, login: reviewBotLogin, type: "Bot" };

function context(pullRequest: 7 | 8): TrustedGitHubContext {
  return {
    baseSha: bases[pullRequest]!,
    headSha: shared,
    installationId: 1,
    owner: "acme",
    patchFingerprint: "a".repeat(64),
    pullRequest,
    repo: "widget",
    repository: "acme/widget",
    repositoryCreatedAt: 0,
    repositoryId: "R_widget",
  };
}

function runningState(pullRequest: 7 | 8): string {
  return encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-12-01T10:00:00.000Z",
  } as ReviewState);
}

function report(pullRequest: 7 | 8): ReviewReport {
  return {
    schemaVersion: 2, kind: "code-review", generatedAt: "2026-12-01T10:00:00.000Z", verdict: "APPROVE",
    scope: { claim: "Fixture", base: bases[pullRequest]!, head: shared, dirtyState: "clean" },
    coverage: { activeAxes: [...reviewAxes], skippedAxes: [], staticOnly: [], unreached: [] },
    churn: { window: "90 days", symbolCoverage: [], fileFallbacks: [] },
    probes: [], findings: [], verifiedClaims: [], limitations: [],
  } as ReviewReport;
}

test("pull requests that share a head commit each keep their own checks, attempt marker and review state", async () => {
  const github = fakeGitHub();
  const { octokit, runs, comments } = github;
  const ownRuns = (pullRequest: number) =>
    runs.filter((run) => run.external_id.split(":")[1] === String(pullRequest));
  const aggregate = (pullRequest: number) => ownRuns(pullRequest).find((run) => run.name === checkName);
  const state = (pullRequest: number) => decodeReviewState(comments.get(pullRequest)![0]!.body);

  // Both pull requests accept an initial full review for the shared head.
  for (const pullRequest of [7, 8] as const) {
    await publishInProgressCheck({
      activeAxes: reviewAxes,
      attempt: `delivery-${pullRequest}`,
      context: context(pullRequest),
      octokit,
      review: { kind: "full", reason: "initial" },
    });
    comments.get(pullRequest)!.push({ id: 900 + pullRequest, body: runningState(pullRequest) });
  }
  // Which run belongs to which pull request, by run id, as dispatch left it.
  const owners = () => new Map(runs.map((run) => [run.id, `${run.name}@${run.external_id.split(":")[1]}`]));
  // PR 8's dispatch opened its own runs instead of taking over PR 7's.
  for (const pullRequest of [7, 8]) {
    expect(ownRuns(pullRequest).map((run) => run.name).sort())
      .toEqual([checkName, ...reviewAxes.map(axisCheckName)].sort());
    expect(reviewAttemptOf(aggregate(pullRequest)?.output.text)).toBe(`delivery-${pullRequest}`);
  }

  const dispatched = owners();
  // PR 7's session fails; its checks conclude and PR 8's keep running.
  const posted: string[] = [];
  await concludeFailedSession({
    event: failure,
    octokitFor: () => octokit,
    postComment: async (body) => { posted.push(body); },
    target: {
      headSha: shared, installationId: 1, owner: "acme", pullRequest: 7, repo: "widget", reviewAttempt: "delivery-7",
    },
  });
  expect(ownRuns(7).every((run) => run.status === "completed" && run.conclusion === "action_required")).toBe(true);
  expect(ownRuns(8).every((run) => run.status === "in_progress")).toBe(true);
  expect(reviewAttemptOf(aggregate(8)?.output.text)).toBe("delivery-8");
  // The failed attempt held its own checks, so its comment asks for a rerun.
  expect(posted).toEqual([failedSessionReason(failure)]);
  expect(state(7)).toMatchObject({ initialFullStatus: "failed" });
  expect(state(8)).toMatchObject({ initialFullStatus: "running" });

  // PR 8 publishes its verdict on its own runs.
  await publishReview({ context: context(8), octokit, reconcileFindings: false, report: report(8) });
  expect(ownRuns(8).every((run) => run.status === "completed" && run.conclusion === "success")).toBe(true);
  expect(ownRuns(7).every((run) => run.conclusion === "action_required")).toBe(true);
  expect(state(8)).toMatchObject({ initialFullStatus: "completed", baseline: { head: shared } });
  expect(state(7)).toMatchObject({ initialFullStatus: "failed", baseline: null });

  // PR 8's later completion hides PR 7's completed run from `filter=latest`;
  // PR 7 still finds it and adds no second incomplete check.
  const before = runs.length;
  const pagesBefore = github.laterPages();
  const pr7Aggregate = structuredClone(aggregate(7));
  await publishFailClosedCheck({ context: context(7), octokit, message: "Review stopped." });
  expect(runs).toHaveLength(before);
  // PR 7's run keeps its failure diagnosis and attempt marker.
  expect(aggregate(7)).toEqual(pr7Aggregate);
  // No write moved a run to another name or pull request.
  expect(owners()).toEqual(dispatched);
  // PR 7's run sat behind PR 8's newer one, on a later page.
  expect(github.laterPages()).toBeGreaterThan(pagesBefore);
  expect(ownRuns(8).every((run) => run.conclusion === "success")).toBe(true);
});
