import { describe, expect, test } from "bun:test";
import type { DynamicContext } from "eve";
import instructions from "../agent/instructions";
import { laneBundleMemoCharacters, sharedLaneEvidence, splitLaneBundle } from "../agent/lib/lane-evidence-instructions";
import { withTrustedReviewContext } from "../src/github/trusted-context";
import { authenticatedEvidenceSandbox } from "../src/review/authenticated-evidence";
import { reviewEvidenceManifestSchema } from "../src/review/evidence-bundle";
import { assembleReviewEvidenceLedger, writeReviewEvidenceLedger } from "../src/review/evidence-ledger";
import { prepareExactHeadGitHubEvidence } from "../src/review/github-evidence";
import { capabilityPreflightSchema } from "../src/review/capability-preflight";
import { laneBundleDigest, laneBundlePath, type LaneBundleFile } from "../src/review/evidence-bundle";
import { reviewChildInstructions, reviewCoordinatorInstructions } from "../src/review/policy";
import { commonWorkFixture } from "./common-work-fixture";
// Eve evaluates a dynamic definition through this module; it is the runtime's own.
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";

const key = "cd".repeat(32);
const headSha = "2".repeat(40);
const identity = {
  executionRevision: "review-evidence-v4" as const,
  repositoryId: "R_test", repositoryDatabaseId: 7, repository: "acme/widget", pullRequest: 5,
  baseSha: "1".repeat(40), headSha, patchFingerprint: "3".repeat(64), planKind: "full" as const,
};
const bundleText = `<shared-review-evidence>\n${"é😀 evidence line\n".repeat(40_000)}</shared-review-evidence>`;

async function prepared() {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const raw = {
    async readTextFile({ path }: { path: string }) { reads.push(path); return files.get(path) ?? null; },
    async writeTextFile({ path, content }: { path: string; content: string }) { files.set(path, content); },
  };
  const sandbox = authenticatedEvidenceSandbox(raw, "root-session", key);
  const manifest = reviewEvidenceManifestSchema.parse({ schemaVersion: 1, baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, entries: [] });
  const file: LaneBundleFile = { schemaVersion: 1, coverage: { cursor: null, completedEntries: [] }, text: bundleText };
  await sandbox.writeTextFile({ path: laneBundlePath(identity.patchFingerprint), content: `${JSON.stringify(file)}\n` });
  const github = prepareExactHeadGitHubEvidence({ artifactsByRun: new Map(), checkRuns: [], headSha, observedAt: "2026-12-02T00:00:00.000Z", repositoryDatabaseId: 7, workflowRuns: [] });
  const ledger = assembleReviewEvidenceLedger({
    capabilities: capabilityPreflightSchema.parse({ schemaVersion: 1, baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, network: "github-only", commands: [], repositoryMarkers: [], digest: "7".repeat(64) }),
    commonWork: commonWorkFixture(identity), github: github.evidence, identity, laneBundleDigest: laneBundleDigest(file), manifest, probes: [],
  });
  await writeReviewEvidenceLedger(sandbox, ledger);
  return { raw, reads, files };
}

function context(sessionId: string, channel: "subagent" | "channel:github", store: Awaited<ReturnType<typeof prepared>>, memos: Map<string, unknown>, planKind: string | null = "full") {
  const auth = withTrustedReviewContext({ principalId: "p", principalType: "app", authenticator: "github", attributes: { installation_id: "1", repository: identity.repository, pull_request_number: "5" } }, {
    baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, configSource: "", event: "pull_request",
    plan: planKind ? JSON.stringify({ kind: planKind }) : "", repositoryCreatedAt: 0, repositoryDatabaseId: 7, repositoryId: "R_test", reviewFiles: [],
  });
  return {
    channel: { kind: channel },
    session: { id: sessionId, auth: { current: auth, initiator: auth }, ...(channel === "subagent" ? { parent: { rootSessionId: "root-session", callId: "call" } } : {}) },
    async memo<T>(memoKey: unknown, fn: () => Promise<T>): Promise<T> {
      const id = JSON.stringify(memoKey);
      if (!memos.has(id)) memos.set(id, JSON.parse(JSON.stringify(await fn())));
      return memos.get(id) as T;
    },
    async getSandbox() { return store.raw; },
  };
}

const evaluate = (ctx: ReturnType<typeof context>) =>
  dynamicEvaluate(instructions)(ctx as unknown as DynamicContext) as Promise<{ content: string }>;
const evidence = (ctx: ReturnType<typeof context>) => sharedLaneEvidence(ctx as unknown as Parameters<typeof sharedLaneEvidence>[0]);

describe("child instructions carry the shared lane evidence", () => {
  test("are byte-identical for every child of a review, whatever its role or session", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const contents = await Promise.all(["lane-a", "lane-b", "scout", "warm"].map(async (id) =>
      (await evaluate(context(id, "subagent", store, new Map()))).content));
    expect(new Set(contents).size).toBe(1);
    expect(contents[0]).toBe(`${reviewChildInstructions()}\n\n${bundleText}`);
  });

  test("the coordinator's instructions are unchanged and never read the bundle", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    store.reads.length = 0;
    const result = await evaluate(context("root-session", "channel:github", store, new Map()));
    expect(result.content).toBe(reviewCoordinatorInstructions());
    expect(store.reads).toEqual([]);
  });

  test("reads the sandbox once per review identity and saves the bundle in memo-sized parts", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const memos = new Map<string, unknown>();
    const first = await evaluate(context("lane-a", "subagent", store, memos));
    const readsAfterFirst = store.reads.length;
    const second = await evaluate(context("lane-a", "subagent", store, memos));
    expect(second.content).toBe(first.content);
    expect(store.reads.length).toBe(readsAfterFirst);
    expect(splitLaneBundle(bundleText).length).toBeGreaterThan(1);
    for (const value of memos.values()) expect(JSON.stringify(value).length).toBeLessThan(1_000_000);
    expect(splitLaneBundle(bundleText).join("")).toBe(bundleText);
    expect(laneBundleMemoCharacters).toBeLessThan(500_000);
  });

  test("a session outside a prepared full or delta review gets the child policy alone", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    expect(await evidence(context("lane-a", "subagent", store, new Map(), null))).toBeNull();
    expect((await evaluate(context("lane-a", "subagent", store, new Map(), null))).content).toBe(reviewChildInstructions());
  });

  test("fails closed when a prepared review's bundle is missing or altered", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    store.files.delete(laneBundlePath(identity.patchFingerprint));
    await expect(evaluate(context("lane-a", "subagent", store, new Map()))).rejects.toThrow("bundle");
  });
});
