import { describe, expect, spyOn, test } from "bun:test";
import * as connect from "@vercel/connect";
import * as appIdentity from "../src/github/app-identity";
import { Octokit } from "@octokit/rest";
import { reviewAppIdFrom } from "../src/github/app-identity";
import { checkName, parseActiveReviewExternalId, reviewCheckRuns } from "../src/github/publication";
import { fixtureAppId } from "./preload";

describe("the review's GitHub App", () => {
  test("its id comes from the connector, which keeps the slug the App was created with", () => {
    // The connector's vendor data after the App was renamed: its runs report a
    // new slug, but the id stays.
    expect(reviewAppIdFrom({ appId: 101, appSlug: "known-good-review" })).toBe(101);
    expect(reviewAppIdFrom({ appId: "101" })).toBe(101);
    for (const vendor of [{}, { appId: 0 }, { appId: "app" }, { appId: 1.5 }]) {
      expect(reviewAppIdFrom(vendor)).toBeNull();
    }
  });

  test("only its own runs are the pull request's review checks, whoever else names a run the same", async () => {
    // The `continue` route's identity and the failure handler's holder both read these.
    // This App runs a delta review; another App's newer run names a manual full one.
    const runs = [
      { id: 1, name: checkName, external_id: "known-good-review:7:base:head:delta:none", app: { id: fixtureAppId, slug: "slop-sheriff" } },
      { id: 2, name: checkName, external_id: "known-good-review:7:base:head:full:manual", app: { id: 99, slug: "slop-sheriff" } },
      { id: 3, name: checkName, external_id: "known-good-review:7:base:head:full:initial", app: null },
    ];
    const octokit = new Octokit({ request: { fetch: async (resource: string | URL | Request) => {
      const url = new URL(String(resource));
      const listed = url.searchParams.get("check_name") === checkName ? runs : [];
      return Object.defineProperty(Response.json({ total_count: listed.length, check_runs: listed }), "url", { value: url.href });
    } } });
    const own = await reviewCheckRuns(octokit, { headSha: "head", owner: "acme", pullRequest: 7, repo: "widget" });
    expect(own.map((run) => run.id)).toEqual([1]);
    // The identity the `continue` route reads is this App's review.
    expect(parseActiveReviewExternalId(own[0]?.external_id, { baseSha: "base", headSha: "head", pullRequest: 7 }))
      .toEqual({ kind: "delta" });
  });
});

test("an unreadable connector, or one with no App id, logs and leaves the lookup unfiltered instead of stopping the review", async () => {
  // The preload replaces reviewAppId for every test; run the real one here.
  const stubbed = spyOn(appIdentity, "reviewAppId");
  stubbed.mockRestore();
  const metadata = spyOn(connect, "getConnectorMetadata").mockRejectedValue(new TypeError("fetch failed"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    // Concurrent lookups share one read, and its failure is logged once.
    expect(await Promise.all([appIdentity.reviewAppId(), appIdentity.reviewAppId()])).toEqual([null, null]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(JSON.stringify({
      event: "known-good-review.app_identity.unavailable", reason: "connector-unreadable", error: "TypeError",
    }));
    // The next lookup tries again. Metadata without an App id will not change
    // while the process runs, so that answer is kept and logged once.
    metadata.mockResolvedValue({ vendor: { appSlug: "known-good-review" } } as never);
    expect(await appIdentity.reviewAppId()).toBeNull();
    expect(await appIdentity.reviewAppId()).toBeNull();
    expect(metadata).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).reason))
      .toEqual(["connector-unreadable", "missing-app-id"]);
  } finally {
    metadata.mockRestore();
    warn.mockRestore();
    spyOn(appIdentity, "reviewAppId").mockResolvedValue(fixtureAppId);
  }
});
