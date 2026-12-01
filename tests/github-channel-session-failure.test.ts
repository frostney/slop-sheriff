import { afterAll, expect, spyOn, test } from "bun:test";
import { fixtureAppId } from "./preload";
import { Octokit } from "@octokit/rest";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
// Eve's own default GitHub channel events, which the channel overrides key by key.
import { createDefaultEvents } from "../node_modules/eve/dist/src/public/channels/github/defaults.js";
import { axisCheckName, checkName } from "../src/github/publication";
import { reviewAxes } from "../src/review/axes";
import { effectivePatchFingerprint } from "../src/review/effective-patch";
import {
  reviewAttemptFromAuth,
  reviewAttemptStateKey,
  withAcceptedReviewState,
} from "../src/github/session-routing";
import { reviewContextAttributes } from "../src/github/trusted-context";
import { reviewBotLogin } from "../src/github/comment-identity";
import { decodeReviewState, encodeReviewState } from "../src/github/review-state";
import * as chatAdapter from "../src/github/chat-adapter";
import * as connectChannel from "../src/github/connect-channel";

// Exercise the production channel module: only Vercel Connect credentials and
// the installation Octokit are replaced, so the tests fail if the channel stops
// registering its failed-session handler, stops reading the attempt from its
// state, stops routing `@slop-sheriff continue` to the publication-only retry,
// or stops replacing Eve's turn checkout (`turn.started`).

interface Run {
  readonly id: number;
  readonly name: string;
  readonly external_id: string;
  status: string;
  conclusion: string | null;
  output?: { readonly text?: string } | undefined;
}

const runs: Run[] = [];
const comments: string[] = [];
// The review state comment on PR 7, which the handler reads and rewrites.
const stateComments: { id: number; body: string }[] = [];
const botUser = { id: 123, login: reviewBotLogin, type: "Bot" };

const octokit = new Octokit({
  request: {
    fetch: async (resource: Request | string | URL, init?: RequestInit) => {
      const url = new URL(String(resource));
      const method = init?.method ?? "GET";
      const second = await pullRequestEight(url, method, init);
      if (second) return second;
      if (method === "GET" && url.pathname === "/repos/acme/widget/commits/accepted/check-runs") {
        const name = url.searchParams.get("check_name");
        const matching = runs.filter((run) => run.name === name);
        return Object.defineProperty(Response.json({ total_count: matching.length, check_runs: matching.map((run) => ({ app: { id: fixtureAppId }, ...run })) }), "url", { value: url.href });
      }
      const update = url.pathname.match(/^\/repos\/acme\/widget\/check-runs\/(\d+)$/);
      if (method === "PATCH" && update) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const run = runs.find((candidate) => candidate.id === Number(update[1]));
        if (run) {
          run.status = String(body.status);
          run.conclusion = (body.conclusion as string | undefined) ?? null;
          if (body.output) run.output = body.output as Run["output"];
        }
        return Response.json({ id: Number(update[1]) });
      }
      if (method === "GET" && url.pathname === "/repos/acme/widget/pulls/7") {
        return Response.json({ number: 7, head: { sha: "accepted" }, base: { sha: "base" } });
      }
      if (method === "GET" && url.pathname === "/repos/acme/widget/issues/7/comments") {
        return Response.json(stateComments.map((comment) => ({ ...comment, user: botUser })));
      }
      const edited = url.pathname.match(/^\/repos\/acme\/widget\/issues\/comments\/(\d+)$/);
      if (method === "PATCH" && edited) {
        const comment = stateComments.find((candidate) => candidate.id === Number(edited[1]));
        if (comment) comment.body = String((JSON.parse(String(init?.body)) as { body: string }).body);
        return Response.json({ ...comment, user: botUser });
      }
      throw new Error(`Unexpected GitHub request ${method} ${url.pathname}`);
    },
  },
});


// PR 8, a second pull request with full commit ids, for the publication-only
// retry. The channel's GitHub API and the installation Octokit both reach it.
const eight = {
  base: "f".repeat(40),
  head: "e".repeat(40),
  runs: [] as (Run & { readonly external_id: string; readonly started_at?: string })[],
  comments: [] as { id: number; body: string; user: typeof botUser }[],
  writes: [] as string[],
  /** When set, another attempt takes over the aggregate after it is first read. */
  takeover: false,
  aggregateReads: 0,
  /** When set, every write of the review state comment fails. */
  failStateWrite: false,
  /** When set, the aggregate carries this attempt's marker once its verdict is written. */
  verdictOwner: null as string | null,
};

async function pullRequestEight(url: URL, method: string, init?: RequestInit): Promise<Response | null> {
  const path = url.pathname;
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
  if (method !== "GET") eight.writes.push(`${method} ${path}`);
  if (method === "GET" && path === "/repos/acme/widget/collaborators/maintainer/permission") {
    return Response.json({ permission: "write" });
  }
  if (method === "GET" && path === "/repos/acme/widget") {
    return Response.json({ id: 99, node_id: "R_widget", created_at: "2020-01-01T00:00:00Z" });
  }
  if (method === "GET" && path.startsWith("/repos/acme/widget/contents/")) {
    return Response.json({ message: "Not Found" }, { status: 404 });
  }
  if (method === "GET" && path === "/repos/acme/widget/pulls/8") {
    return Response.json({ number: 8, state: "open", draft: false, head: { sha: eight.head }, base: { sha: eight.base } });
  }
  if (method === "GET" && (path === "/repos/acme/widget/pulls/8/files" || path === "/repos/acme/widget/pulls/8/comments")) {
    return Response.json([]);
  }
  if (path === "/repos/acme/widget/issues/8/comments") {
    if (method === "GET") return Response.json(Number(url.searchParams.get("page") ?? "1") > 1 ? [] : eight.comments);
    const created = { id: 8000 + eight.comments.length, body: String(body.body), user: botUser };
    eight.comments.push(created);
    return Response.json({ ...created, html_url: "https://github.com/acme/widget/pull/8" }, { status: 201 });
  }
  const edited = path.match(/^\/repos\/acme\/widget\/issues\/comments\/(8\d{3})$/);
  if (method === "PATCH" && edited) {
    if (eight.failStateWrite) return Response.json({ message: "Server Error" }, { status: 500 });
    const comment = eight.comments.find((candidate) => candidate.id === Number(edited[1]));
    if (!comment) return Response.json({ message: "Not Found" }, { status: 404 });
    comment.body = String(body.body);
    return Response.json(comment);
  }
  if (method === "GET" && path === `/repos/acme/widget/commits/${eight.head}/check-runs`) {
    if (url.searchParams.get("check_name") === checkName && ++eight.aggregateReads > 1 && eight.takeover) {
      const aggregate = eight.runs.find((run) => run.id === 801);
      if (aggregate) aggregate.output = { text: "<!-- slop-sheriff:review-attempt:delivery-9 -->" };
    }
    const matching = eight.runs.filter((run) => run.name === url.searchParams.get("check_name"));
    // Octokit's paginator reads the response URL.
    return Object.defineProperty(Response.json({ total_count: matching.length, check_runs: matching.map((run) => ({ app: { id: fixtureAppId }, ...run })) }), "url", { value: url.href });
  }
  const update = path.match(/^\/repos\/acme\/widget\/check-runs\/(8\d{2})$/);
  if (method === "PATCH" && update) {
    const run = eight.runs.find((candidate) => candidate.id === Number(update[1]));
    if (!run) return Response.json({ message: "Not Found" }, { status: 404 });
    run.status = String(body.status ?? run.status);
    run.conclusion = (body.conclusion as string | undefined) ?? null;
    if (body.output) run.output = body.output as Run["output"];
    if (run.id === 801 && eight.verdictOwner !== null && run.conclusion === "success") {
      run.output = { text: `<!-- slop-sheriff:review-attempt:${eight.verdictOwner} -->` };
    }
    return Response.json({ ...run, html_url: `https://github.com/acme/widget/runs/${run.id}` });
  }
  return null;
}

const githubApiFetch = async (resource: Request | string | URL, init?: RequestInit) => {
  const url = new URL(String(resource));
  if ((init?.method ?? "GET") === "POST" && url.pathname === "/repos/acme/widget/issues/7/comments") {
    comments.push(String((JSON.parse(String(init?.body)) as { body: string }).body));
    return Response.json({ id: comments.length, html_url: "https://github.com/acme/widget/pull/7" }, { status: 201 });
  }
  const second = await pullRequestEight(url, init?.method ?? "GET", init);
  if (second) return second;
  throw new Error(`Unexpected channel request ${init?.method ?? "GET"} ${url.pathname}`);
};

// Spies, unlike module mocks, are restored after this file, so other test
// files keep the real Connect modules.
const credentials = spyOn(connectChannel, "connectedGitHubChannel").mockReturnValue({
  credentials: {
    appSlug: "slop-sheriff",
    installationToken: async () => "installation-token",
    webhookVerifier: async () => true,
  },
  api: { fetch: githubApiFetch },
} as unknown as ReturnType<typeof connectChannel.connectedGitHubChannel>);
const installation = spyOn(chatAdapter, "githubAdapter").mockReturnValue(
  { octokit } as unknown as ReturnType<typeof chatAdapter.githubAdapter>,
);
afterAll(() => {
  credentials.mockRestore();
  installation.mockRestore();
});

const { default: channel, githubChannelEvents } = await import("../agent/channels/github");

type Adapter = Record<string, unknown> & {
  createAdapterContext(input: { state: unknown; ctx: unknown; session: unknown }): unknown;
};
// The adapter is runtime-only: Eve dispatches channel events through it.
const adapter = (channel as unknown as { readonly adapter: Adapter }).adapter;

function inboundContext(deliveryId: string): GitHubInboundContext {
  return {
    conversation: { issueNumber: 7, kind: "pull_request", pullRequestNumber: 7 },
    delivery: { event: "pull_request", hookId: null, id: deliveryId },
    github: { installationId: 1 },
    repository: { fullName: "acme/widget", id: 99, name: "widget", owner: "acme" },
    sender: { id: 5, login: "maintainer", type: "User" },
  } as unknown as GitHubInboundContext;
}

test("the registered channel handler concludes the failed attempt's checks from the state the dispatch wrapper builds", async () => {
  // The dispatch records the same attempt on the check marker and, through the
  // session routing, on the new session's channel state.
  const auth = defaultGitHubAuth(inboundContext("delivery-7"));
  const attempt = reviewAttemptFromAuth(auth);
  expect(attempt).toBe("delivery-7");
  runs.push(
    {
      id: 1,
      name: checkName,
      status: "in_progress",
      conclusion: null,
      external_id: "known-good-review:7:base:accepted:full:initial",
      output: { text: `<!-- slop-sheriff:review-attempt:${attempt} -->` },
    },
    ...reviewAxes.map((axis, index) => ({
      id: 10 + index,
      name: axisCheckName(axis),
      external_id: `${axisCheckName(axis)}:7:accepted`,
      status: "in_progress",
      conclusion: null,
    })),
  );
  const sent = withAcceptedReviewState({
    auth: { ...auth, attributes: { ...auth.attributes, [reviewContextAttributes.headSha]: "accepted" } },
    state: {
      baseRef: null, baseSha: null, checkoutPath: null, conversationKind: "pull_request",
      defaultBranch: null, headRef: null, headSha: null, installationId: 1, issueNumber: 7,
      owner: "acme", pullRequestNumber: 7, repo: "widget", repositoryId: 99,
      reviewCommentId: null, reviewThreadRootCommentId: null, triggeringCommentId: null,
      triggeringUserLogin: "maintainer",
    },
  });
  const state = (sent as { readonly state: Record<string, unknown> }).state;
  expect(state[reviewAttemptStateKey]).toBe("delivery-7");

  stateComments.push({ id: 500, body: encodeReviewState({
    schemaVersion: 2, app: "known-good-review", pullRequest: 7, initialFullStatus: "running",
    baseline: null, updatedAt: "2026-11-25T10:00:00.000Z",
  }) });

  // A durable step that exhausts its retries ends the session as failed.
  // Eve registers the channel's handler on its adapter; the handler itself
  // runs with the channel context the adapter builds from the session state.
  expect(typeof adapter["session.ended"]).toBe("function");
  const channelContext = adapter.createAdapterContext({ state, ctx: undefined, session: { id: "wrun_test" } });
  await githubChannelEvents["session.ended"](
    {
      type: "session.ended",
      data: {
        outcome: "failed",
        error: { code: "FatalError", message: "Step failed after 3 retries", id: "a24f285c" },
      },
    } as Parameters<typeof githubChannelEvents["session.ended"]>[0],
    { channel: channelContext, session: { id: "wrun_test" } } as unknown as Parameters<typeof githubChannelEvents["session.ended"]>[1],
  );
  // A session that ends normally posts nothing and touches no check.
  await githubChannelEvents["session.ended"](
    { type: "session.ended", data: { outcome: "completed" } } as Parameters<typeof githubChannelEvents["session.ended"]>[0],
    { channel: channelContext, session: { id: "wrun_test" } } as unknown as Parameters<typeof githubChannelEvents["session.ended"]>[1],
  );

  expect(runs.map((run) => [run.status, run.conclusion])).toEqual(
    runs.map(() => ["completed", "action_required"]),
  );
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain("Error id: a24f285c");
  // The handler found the pull request from the channel state and recorded the failed initial review.
  expect(decodeReviewState(stateComments[0]?.body ?? "")).toMatchObject({ initialFullStatus: "failed" });
});

function stageOnPullRequestEight(aggregate: "stopped" | "running" | "publishing", newerForOtherBase = false) {
  const aggregateStatus = aggregate === "running" ? "in_progress" : "completed";
  const incomplete = aggregate === "stopped";
  eight.runs.splice(0, eight.runs.length,
    {
      id: 801,
      name: checkName,
      external_id: `known-good-review:8:${eight.base}:${eight.head}:full:initial`,
      // Accepted before the report below was staged.
      started_at: "2026-12-01T09:00:00.000Z",
      status: aggregateStatus,
      conclusion: incomplete ? "action_required" : aggregate === "publishing" ? "success" : null,
      output: { text: "<!-- slop-sheriff:review-attempt:delivery-8 -->" },
    },
    ...reviewAxes.map((axis, index) => ({
      id: 810 + index,
      name: axisCheckName(axis),
      external_id: `${axisCheckName(axis)}:8:${eight.head}`,
      status: aggregateStatus,
      conclusion: incomplete ? "action_required" : aggregate === "publishing" ? "success" : null,
    })),
  );
  const report = {
    schemaVersion: 2, kind: "code-review", generatedAt: "2026-12-01T10:00:00.000Z", verdict: "APPROVE",
    scope: { claim: "Fixture", base: eight.base, head: eight.head, dirtyState: "clean" },
    coverage: { activeAxes: [...reviewAxes], skippedAxes: [], staticOnly: [], unreached: [] },
    churn: { window: "90 days", symbolCoverage: [], fileFallbacks: [] },
    probes: [], findings: [], verifiedClaims: [], limitations: [],
  };
  // The attempt staged its validated report, then ended through
  // `session.failed` alone, so the state holds no failure envelope.
  eight.comments.splice(0, eight.comments.length, {
    id: 8500,
    user: botUser,
    body: encodeReviewState({
      schemaVersion: 2, app: "known-good-review", pullRequest: 8, initialFullStatus: "running", baseline: null,
      pendingPublication: {
        identity: {
          executionRevision: "review-report-v2", repositoryId: "R_widget", pullRequest: 8,
          baseSha: eight.base, headSha: eight.head, patchFingerprint: effectivePatchFingerprint([]),
          planKind: "full", baselineHead: null, reviewPaths: [], activeAxes: [...reviewAxes], selectedFindingIds: [],
        },
        report,
        stagedAt: "2026-12-01T10:00:00.000Z",
        attempt: "delivery-8",
      },
      updatedAt: "2026-12-01T10:00:00.000Z",
    } as Parameters<typeof encodeReviewState>[0]),
  });
  if (newerForOtherBase) {
    // A newer review of another base on the same head, still running.
    eight.runs.push({
      id: 802, name: checkName, external_id: `known-good-review:8:${"d".repeat(40)}:${eight.head}:full:initial`,
      started_at: "2026-12-01T11:00:00.000Z", status: "in_progress", conclusion: null,
      output: { text: "<!-- slop-sheriff:review-attempt:delivery-9 -->" },
    });
  }
  eight.writes.length = 0;
  eight.takeover = false;
  eight.aggregateReads = 0;
  eight.failStateWrite = false;
  eight.verdictOwner = null;
}

async function commentOnPullRequestEight(body: string) {
  const route = channel.routes.find((candidate) => candidate.method === "POST" && candidate.path === "/eve/v1/github");
  if (!route || route.method !== "POST") throw new Error("The GitHub route is missing");
  const sends: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const session = {
    cancel: async () => {}, clear: async () => {}, compact: async () => {},
    reset: async () => {}, respond: async () => {},
    send: async (...input: unknown[]) => { sends.push(input); },
  };
  const response = await route.handler(
    new Request("https://slop-sheriff.example/eve/v1/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": "delivery-continue",
        "x-github-event": "issue_comment",
      },
      body: JSON.stringify({
        action: "created",
        installation: { id: 1 },
        repository: { id: 99, name: "widget", full_name: "acme/widget", owner: { login: "acme" } },
        sender: { id: 5, login: "maintainer", type: "User" },
        issue: { number: 8, pull_request: { url: "https://api.github.com/repos/acme/widget/pulls/8" } },
        comment: {
          id: 4242, body, user: { id: 5, login: "maintainer", type: "User" },
          html_url: "https://github.com/acme/widget/pull/8#issuecomment-4242",
        },
      }),
    }),
    {
      from: () => session,
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
    } as unknown as Parameters<typeof route.handler>[1],
  );
  expect(response.status).toBe(200);
  await Promise.all(pending);
  return sends;
}

test("`@slop-sheriff continue` publishes a report staged before a session-only failure and resumes nothing else", async () => {
  stageOnPullRequestEight("stopped");
  const sends = await commentOnPullRequestEight("@slop-sheriff continue");

  // No session turn: the route answered the comment itself.
  expect(sends).toEqual([]);
  expect(eight.runs.map((run) => [run.name, run.conclusion])).toEqual(
    eight.runs.map((run) => [run.name, "success"]),
  );
  const state = decodeReviewState(eight.comments.find((comment) => comment.id === 8500)?.body ?? "");
  expect(state).toMatchObject({ initialFullStatus: "completed", baseline: { head: eight.head } });
  expect(state?.pendingPublication).toBeUndefined();
  expect(eight.comments.map((comment) => comment.body)).toContain(
    "Publication resumed from the validated application-owned report. No review lanes or model work were rerun.",
  );
});

test("`@slop-sheriff continue` leaves a staged report to the review that is still running or publishing it", async () => {
  // Running, or completing its own publication: the verdict is on the checks
  // and the state still holds the staged report until the baseline is written.
  for (const aggregate of ["running", "publishing"] as const) {
    stageOnPullRequestEight(aggregate);
    const before = structuredClone(eight.runs);
    const sends = await commentOnPullRequestEight("@slop-sheriff continue");

    // The response goes to the session, as before; nothing is published.
    expect([aggregate, sends.length]).toEqual([aggregate, 1]);
    expect([aggregate, eight.writes]).toEqual([aggregate, []]);
    expect(eight.runs).toEqual(before);
  }
});

test("an older publication envelope does not let `@slop-sheriff continue` publish over a running review", async () => {
  // A publication-stage failure left its envelope; a newer review is running on the same comparison.
  stageOnPullRequestEight("running");
  const stateComment = eight.comments.find((comment) => comment.id === 8500)!;
  const state = decodeReviewState(stateComment.body)!;
  stateComment.body = encodeReviewState({
    ...state,
    failure: {
      schemaVersion: 1, executionRevision: "review-recovery-v1",
      baseSha: eight.base, headSha: eight.head, patchFingerprint: effectivePatchFingerprint([]), planKind: "full",
      activeAxes: [...reviewAxes], selectedFindingIds: [], completedAxes: [...reviewAxes],
      errorClass: "GITHUB_PUBLICATION_FAILED", retryEligible: true, failedStage: "publication",
      run: { sessionId: "session-8", turnId: "turn-8" },
    },
  } as Parameters<typeof encodeReviewState>[0]);
  const before = structuredClone(eight.runs);
  const sends = await commentOnPullRequestEight("@slop-sheriff continue");
  expect(sends).toEqual([]);
  expect(eight.writes).toEqual(["POST /repos/acme/widget/issues/8/comments"]);
  expect(eight.comments.at(-1)?.body).toContain("A newer review is running");
  expect(eight.runs).toEqual(before);
});

test("`@slop-sheriff continue` admitted before another attempt took over writes nothing and says so", async () => {
  stageOnPullRequestEight("stopped");
  eight.takeover = true;
  const sends = await commentOnPullRequestEight("@slop-sheriff continue");
  expect(sends).toEqual([]);
  // No check was written, the replacement's least of all; only the reply was posted.
  expect(eight.writes).toEqual(["POST /repos/acme/widget/issues/8/comments"]);
  expect(eight.comments.at(-1)?.body).toContain("Nothing was published");
});

test("`@slop-sheriff continue` reads only the newest aggregate: an older stopped one for this base admits nothing", async () => {
  // Retargeted back to this base while a newer review of the other base runs.
  stageOnPullRequestEight("stopped", true);
  const before = structuredClone(eight.runs);
  const sends = await commentOnPullRequestEight("@slop-sheriff continue");
  expect(sends).toHaveLength(1);
  expect(eight.writes).toEqual([]);
  expect(eight.runs).toEqual(before);
});

test("a failed `@slop-sheriff continue` offers another only while the checks still belong to the staged report, and the next one publishes it", async () => {
  // The verdict is written, then the state write fails: the attempt's own
  // aggregate is reopened, so another `continue` can publish the report.
  stageOnPullRequestEight("stopped");
  eight.failStateWrite = true;
  expect(await commentOnPullRequestEight("@slop-sheriff continue")).toEqual([]);
  expect(eight.runs.find((run) => run.id === 801)).toMatchObject({ status: "completed", conclusion: "action_required" });
  expect(eight.comments.at(-1)?.body).toBe(
    "Publication retry failed. The validated report remains staged for another model-free retry.",
  );
  // The next delivery finds the report through the reopened aggregate alone.
  eight.failStateWrite = false;
  expect(await commentOnPullRequestEight("@slop-sheriff continue")).toEqual([]);
  expect(eight.runs.find((run) => run.id === 801)).toMatchObject({ status: "completed", conclusion: "success" });
  const published = decodeReviewState(eight.comments.find((comment) => comment.id === 8500)?.body ?? "");
  expect(published).toMatchObject({ baseline: { head: eight.head } });
  expect(published?.pendingPublication).toBeUndefined();

  // Another attempt's verdict is on the aggregate when the retry fails: it is
  // left as it is, and the reply promises no retry.
  stageOnPullRequestEight("stopped");
  eight.failStateWrite = true;
  eight.verdictOwner = "delivery-9";
  expect(await commentOnPullRequestEight("@slop-sheriff continue")).toEqual([]);
  expect(eight.runs.find((run) => run.id === 801)).toMatchObject({ status: "completed", conclusion: "success" });
  const reply = eight.comments.at(-1)?.body ?? "";
  expect(reply).toContain("no longer belong to this staged report");
  expect(reply).not.toContain("another model-free retry");
});

/**
 * A turn's context with a session sandbox that records every call a channel
 * event makes on it, acquiring it included. Eve 1.x dispatches channel events
 * through session internals, so the handlers run directly against it.
 */
function recordingTurnContext() {
  const calls: unknown[][] = [];
  const record = (name: string, result?: unknown) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return result;
  };
  const sandbox = {
    id: "sandbox_turn",
    readBinaryFile: record("readBinaryFile"),
    readFile: record("readFile"),
    readTextFile: record("readTextFile"),
    removePath: record("removePath"),
    resolvePath: (path: string) => {
      calls.push(["resolvePath", path]);
      return path.startsWith("/") ? path : path === "." ? "/workspace" : `/workspace/${path}`;
    },
    run: record("run", { exitCode: 0, stdout: "", stderr: "" }),
    setNetworkPolicy: record("setNetworkPolicy"),
    spawn: record("spawn"),
    writeBinaryFile: record("writeBinaryFile"),
    writeFile: record("writeFile"),
  };
  const state = {
    baseRef: "main", baseSha: "b".repeat(40), checkoutPath: null as string | null, conversationKind: "pull_request",
    defaultBranch: "main", headRef: "feature", headSha: "a".repeat(40), installationId: 1, issueNumber: 7,
    owner: "acme", pullRequestNumber: 7, repo: "widget", repositoryId: 99,
    reviewCommentId: null, reviewThreadRootCommentId: null, triggeringCommentId: null,
    triggeringUserLogin: "maintainer",
  };
  const ctx = {
    channel: { state, thread: { react: record("react"), post: record("post") } },
    session: { id: "wrun_turn" },
    getSandbox: record("getSandbox", sandbox),
  };
  async function startTurn(handler: unknown): Promise<void> {
    expect(typeof handler).toBe("function");
    await (handler as (event: unknown, context: unknown) => Promise<void> | void)(
      { type: "turn.started", data: { turnId: "turn_1" } },
      ctx,
    );
  }
  return { calls, state, startTurn };
}

test("Eve's default turn.started checks the repository out under a policy open to every host", async () => {
  // A canary for upgrades: the channel's override protects the sandbox only
  // while Eve's checkout, the policy and the git work, runs from `turn.started`.
  // If Eve moves either out of it, this fails.
  const turn = recordingTurnContext();
  const defaults = createDefaultEvents({
    credentials: { installationToken: async () => "installation-token", webhookVerifier: async () => true },
    progress: { reactions: false },
  });
  await turn.startTurn(defaults["turn.started"]);
  expect(turn.calls.filter(([name]) => name === "setNetworkPolicy")).toEqual([["setNetworkPolicy", expect.objectContaining({
    allow: expect.objectContaining({ "*": [] }),
  })]]);
  const commands = turn.calls.filter(([name]) => name === "run").map(([, input]) => (input as { readonly command: string }).command);
  // Matches `git`, an optional `-C <dir>`, options without values, then the
  // subcommand. Another spelling fails the canary, which then needs a look.
  expect(commands.some((command) => /\bgit\b(?:\s+-C\s+\S+)?(?:\s+-\S+)*\s+fetch\b/.test(command))).toBe(true);
  expect(commands.some((command) => /\bgit\b(?:\s+-C\s+\S+)?(?:\s+-\S+)*\s+checkout\b/.test(command))).toBe(true);
  expect(turn.state.checkoutPath).toBe("/workspace");
});

test("the channel's turn.started leaves the review sandbox and its network policy untouched", async () => {
  // The channel's own handler must never reach the sandbox: the review's
  // scoped checkout is the only code that changes its network policy.
  const turn = recordingTurnContext();
  await turn.startTurn(githubChannelEvents["turn.started"]);
  expect(turn.calls).toEqual([]);
  expect(turn.state.checkoutPath).toBeNull();
});
