import { describe, expect, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import { reviewAppIdFrom } from "../src/github/app-identity";
import { checkName, reviewCheckRuns } from "../src/github/publication";
import { fixtureAppId } from "./preload";

describe("the review's GitHub App", () => {
  test("its id comes from the connector, which keeps the slug the App was created with", () => {
    // The connector's vendor data after the App was renamed: its runs report a
    // new slug, but the id stays.
    expect(reviewAppIdFrom({ appId: 101, appSlug: "known-good-review" })).toBe(101);
    expect(reviewAppIdFrom({ appId: "101" })).toBe(101);
    for (const vendor of [{}, { appId: 0 }, { appId: "app" }, { appId: 1.5 }]) {
      expect(() => reviewAppIdFrom(vendor)).toThrow("did not report its App id");
    }
  });

  test("only its own runs are the pull request's review checks, whoever else names a run the same", async () => {
    // The `continue` route's identity and the failure handler's holder both read these.
    const externalId = "known-good-review:7:base:head:full:initial";
    const runs = [
      { id: 1, name: checkName, external_id: externalId, app: { id: fixtureAppId, slug: "slop-sheriff" } },
      { id: 2, name: checkName, external_id: externalId, app: { id: 99, slug: "slop-sheriff" } },
      { id: 3, name: checkName, external_id: externalId, app: null },
    ];
    const octokit = new Octokit({ request: { fetch: async (resource: string | URL | Request) => {
      const url = new URL(String(resource));
      const listed = url.searchParams.get("check_name") === checkName ? runs : [];
      return Object.defineProperty(Response.json({ total_count: listed.length, check_runs: listed }), "url", { value: url.href });
    } } });
    const own = await reviewCheckRuns(octokit, { headSha: "head", owner: "acme", pullRequest: 7, repo: "widget" });
    expect(own.map((run) => run.id)).toEqual([1]);
  });
});

test("an unreadable connector logs and leaves the lookup unfiltered instead of stopping the review", async () => {
  const { spyOn } = await import("bun:test");
  const connect = await import("@vercel/connect");
  const appIdentity = await import("../src/github/app-identity");
  // The preload replaces reviewAppId for every test; run the real one here.
  const stubbed = spyOn(appIdentity, "reviewAppId");
  stubbed.mockRestore();
  const metadata = spyOn(connect, "getConnectorMetadata").mockRejectedValue(new TypeError("fetch failed"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await appIdentity.reviewAppId()).toBeNull();
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: "known-good-review.app_identity.unavailable", error: "TypeError" }));
    // The next lookup tries again.
    metadata.mockResolvedValue({ vendor: { appId: 101 } } as never);
    expect(await appIdentity.reviewAppId()).toBe(101);
  } finally {
    metadata.mockRestore();
    warn.mockRestore();
    spyOn(appIdentity, "reviewAppId").mockResolvedValue(fixtureAppId);
  }
});
