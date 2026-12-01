import { afterAll, expect, spyOn, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
// Eve's own default GitHub channel events, which the channel overrides key by key.
import { createDefaultEvents } from "../node_modules/eve/dist/src/public/channels/github/defaults.js";
import { axisCheckName, checkName } from "../src/github/publication";
import { reviewAxes } from "../src/review/axes";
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
// the installation Octokit are replaced, so the test fails if the channel stops
// registering its failed-session handler, stops reading the attempt from its
// state, or stops replacing Eve's turn checkout (`turn.started`).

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
      if (method === "GET" && url.pathname === "/repos/acme/widget/commits/accepted/check-runs") {
        const name = url.searchParams.get("check_name");
        const matching = runs.filter((run) => run.name === name);
        return Object.defineProperty(Response.json({ total_count: matching.length, check_runs: matching }), "url", { value: url.href });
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

const githubApiFetch = async (resource: Request | string | URL, init?: RequestInit) => {
  const url = new URL(String(resource));
  if ((init?.method ?? "GET") === "POST" && url.pathname === "/repos/acme/widget/issues/7/comments") {
    comments.push(String((JSON.parse(String(init?.body)) as { body: string }).body));
    return Response.json({ id: comments.length, html_url: "https://github.com/acme/widget/pull/7" }, { status: 201 });
  }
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
