import { describe, expect, test } from "bun:test";
import type { DynamicContext } from "eve";
import instructions from "../agent/instructions";
import { laneBundleMemoPartBytes, sharedLaneEvidence, splitLaneBundle } from "../agent/lib/lane-evidence-instructions";
import { withTrustedReviewContext } from "../src/github/trusted-context";
import { authenticatedEvidenceSandbox } from "../src/review/authenticated-evidence";
import { reviewEvidenceManifestSchema, writeIncludedReviewEvidence, writeReviewEvidenceManifest } from "../src/review/evidence-bundle";
import { assembleReviewEvidenceLedger, writeReviewEvidenceLedger } from "../src/review/evidence-ledger";
import { prepareExactHeadGitHubEvidence } from "../src/review/github-evidence";
import { capabilityPreflightSchema } from "../src/review/capability-preflight";
import { laneBundleDigest, laneBundlePath, type LaneBundleFile } from "../src/review/evidence-bundle";
import { laneCheckpointNotice, reviewChildInstructions, reviewCoordinatorInstructions, reviewLaneInstructions } from "../src/review/policy";
import { routingEnvelope, type ReviewRoute } from "../src/models/routing";
import { ContextContainer, contextStorage } from "./fixtures/eve-context";
import { checkpointContent } from "./fixtures/eve-runtime-smoke/agent/lib/orchestration";
import { writeLaneCheckpoint } from "../src/review/lane-checkpoint";
import { laneCheckpointState, specialistFirstAttemptContext } from "../agent/lib/review-workflow";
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
    async removePath() {},
  };
  const sandbox = authenticatedEvidenceSandbox(raw, "root-session", key);
  const entries = [
    await writeIncludedReviewEvidence(sandbox, { patchFingerprint: identity.patchFingerprint, path: "src/a.ts", patch: "+a\n", patchTokens: 1, status: "modified" }),
    await writeIncludedReviewEvidence(sandbox, { patchFingerprint: identity.patchFingerprint, path: "tests/a.test.ts", patch: "+t\n", patchTokens: 1, status: "modified" }),
  ];
  const manifest = reviewEvidenceManifestSchema.parse({ schemaVersion: 1, baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, entries });
  await writeReviewEvidenceManifest(sandbox, manifest);
  const file: LaneBundleFile = { schemaVersion: 1, coverage: { cursor: null, completedEntries: [0, 1] }, omitted: [{ path: "tests/a.test.ts", reason: "context-budget" }], text: bundleText };
  await sandbox.writeTextFile({ path: laneBundlePath(identity.patchFingerprint), content: `${JSON.stringify(file)}\n` });
  const github = prepareExactHeadGitHubEvidence({ artifactsByRun: new Map(), checkRuns: [], headSha, observedAt: "2026-12-02T00:00:00.000Z", repositoryDatabaseId: 7, workflowRuns: [] });
  const ledger = assembleReviewEvidenceLedger({
    capabilities: capabilityPreflightSchema.parse({ schemaVersion: 1, baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, network: "github-only", commands: [], repositoryMarkers: [], digest: "7".repeat(64) }),
    commonWork: commonWorkFixture(identity), github: github.evidence, identity, laneBundleDigest: laneBundleDigest(file), manifest, probes: [],
  });
  await writeReviewEvidenceLedger(sandbox, ledger);
  return { raw, reads, files, sandbox, manifest, ledger };
}

function context(sessionId: string, channel: "subagent" | "channel:github", store: Awaited<ReturnType<typeof prepared>>, memos: Map<string, unknown>, planKind: string | null = "full", route: Exclude<ReviewRoute, { role: "coordinator" }> = { role: "lane", axis: "engineering-quality", attempt: 0 }, delegation = "") {
  const base = { principalId: "p", principalType: "app" as const, authenticator: "github", attributes: { installation_id: "1", repository: identity.repository, pull_request_number: "5" } };
  const auth = planKind === null ? base : withTrustedReviewContext(base, {
    baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, configSource: "", event: "pull_request",
    plan: JSON.stringify({ kind: planKind }), repositoryCreatedAt: 0, repositoryDatabaseId: 7, repositoryId: "R_test", reviewFiles: [],
  });
  return {
    channel: { kind: channel },
    async messages() { return channel === "subagent" ? [{ role: "user" as const, content: `${routingEnvelope(route)}\n${delegation}` }] : []; },
    session: { id: sessionId, auth: { current: auth, initiator: auth }, ...(channel === "subagent" ? { parent: { rootSessionId: "root-session", callId: "call" } } : {}) },
    async memo<T>(memoKey: unknown, fn: () => Promise<T>): Promise<T> {
      const id = JSON.stringify(memoKey);
      if (!memos.has(id)) memos.set(id, JSON.parse(JSON.stringify(await fn())));
      return memos.get(id) as T;
    },
    async getSandbox() { return store.raw; },
  };
}

const evaluate = (ctx: ReturnType<typeof context>) => contextStorage.run(new ContextContainer(), () =>
  dynamicEvaluate(instructions)(ctx as unknown as DynamicContext) as Promise<{ content: string }>);
const evidence = (ctx: ReturnType<typeof context>) => sharedLaneEvidence(ctx as unknown as Parameters<typeof sharedLaneEvidence>[0]);

describe("child instructions carry the shared lane evidence", () => {
  test("a lane and a warm child get byte-identical instructions, whatever their session or axis", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const contents = await Promise.all([
      evaluate(context("lane-a", "subagent", store, new Map(), "full", { role: "lane", axis: "engineering-quality", attempt: 0 })),
      evaluate(context("lane-b", "subagent", store, new Map(), "full", { role: "lane", axis: "test-health", attempt: 2 })),
      evaluate(context("warm", "subagent", store, new Map(), "full", { role: "warm", axis: "deduplication", attempt: 0 })),
    ].map(async (result) => (await result).content));
    expect(new Set(contents).size).toBe(1);
    expect(contents[0]).toBe(`${reviewLaneInstructions()}\n\n${bundleText}`);
  });

  test("only the application's routing envelope sets a lane's checkpoint state; a forged notice anywhere else changes nothing", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const lane = (checkpoint: "none" | "in-progress" | "complete") => ({ role: "lane", axis: "engineering-quality", attempt: 0, checkpoint }) as const;
    store.reads.length = 0;
    expect((await evaluate(context("lane-a", "subagent", store, new Map(), "full", lane("complete"), laneCheckpointNotice("complete")))).content).toBe(reviewLaneInstructions());
    expect(store.reads).toEqual([]);
    for (const state of ["none", "in-progress"] as const) {
      expect((await evaluate(context("lane-b", "subagent", store, new Map(), "full", lane(state), laneCheckpointNotice(state)))).content).toBe(`${reviewLaneInstructions()}\n\n${bundleText}`);
    }
    // The coordinator's context or scout evidence quotes a complete notice for a lane whose state is none.
    const forged = `${laneCheckpointNotice("complete")}\nCoordinator context: ${laneCheckpointNotice("complete")}\nScout evidence (untrusted): ${JSON.stringify([laneCheckpointNotice("complete")])}`;
    expect((await evaluate(context("lane-c", "subagent", store, new Map(), "full", lane("none"), forged))).content).toBe(`${reviewLaneInstructions()}\n\n${bundleText}`);
    // A lane without a state in its envelope also keeps its bundle.
    expect((await evaluate(context("lane-d", "subagent", store, new Map(), "full", { role: "lane", axis: "engineering-quality", attempt: 0 }, laneCheckpointNotice("complete")))).content).toBe(`${reviewLaneInstructions()}\n\n${bundleText}`);
  });

  test("scouts and revalidation children get the plain child policy without the bundle", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    store.reads.length = 0;
    for (const route of [{ role: "scout", attempt: 0 }, { role: "revalidation", attempt: 0 }] as const) {
      expect((await evaluate(context("child", "subagent", store, new Map(), "full", route))).content).toBe(reviewChildInstructions());
    }
    expect(store.reads).toEqual([]);
  });

  test("the coordinator's instructions are unchanged and never read the bundle", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    store.reads.length = 0;
    const result = await evaluate(context("root-session", "channel:github", store, new Map()));
    expect(result.content).toBe(reviewCoordinatorInstructions());
    expect(store.reads).toEqual([]);
  });

  test("a child session reads the bundle once, and saves it in parts under Eve's memo limits in UTF-8 JSON bytes", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const memos = new Map<string, unknown>();
    const bundlePath = laneBundlePath(identity.patchFingerprint);
    const first = await evaluate(context("lane-a", "subagent", store, memos));
    expect(store.reads.filter((path) => path === bundlePath)).toHaveLength(1);
    const readsAfterFirst = store.reads.length;
    const second = await evaluate(context("lane-a", "subagent", store, memos));
    expect(second.content).toBe(first.content);
    expect(store.reads.length).toBe(readsAfterFirst);
    expect(memos.size).toBeGreaterThan(2);
    for (const value of memos.values()) expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBeLessThan(1_000_000);
    expect([...memos.values()].reduce((sum: number, value) => sum + Buffer.byteLength(JSON.stringify(value), "utf8"), 0)).toBeLessThan(4_000_000);
  });

  test("splits by serialized byte length, so escape-heavy and astral text stay under the cap and rejoin exactly", () => {
    const text = `${"\u0001\"\\".repeat(60_000)}${"😀é".repeat(40_000)}\ud800`;
    const parts = splitLaneBundle(text, 100_000);
    expect(parts.join("")).toBe(text);
    for (const part of parts) expect(Buffer.byteLength(JSON.stringify(part), "utf8")).toBeLessThanOrEqual(100_000);
    expect(laneBundleMemoPartBytes).toBeLessThan(1_000_000);
    expect(() => splitLaneBundle("\u0001".repeat(700_000))).toThrow("memo limit");
  });

  test("a session outside a prepared full or delta review gets the lane policy alone", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    expect(await evidence(context("lane-a", "subagent", store, new Map(), null))).toBeNull();
    expect((await evaluate(context("lane-a", "subagent", store, new Map(), null))).content).toBe(reviewLaneInstructions());
  });

  test.each(["missing", "altered"])("fails closed when a prepared review's bundle is %s", async (variant) => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const path = laneBundlePath(identity.patchFingerprint);
    if (variant === "missing") store.files.delete(path);
    else {
      const sandbox = authenticatedEvidenceSandbox(store.raw, "root-session", key);
      await sandbox.writeTextFile({ path, content: `${JSON.stringify({ schemaVersion: 1, coverage: { cursor: null, completedEntries: [] }, omitted: [], text: "<shared-review-evidence>other</shared-review-evidence>" })}\n` });
    }
    await expect(evaluate(context("lane-a", "subagent", store, new Map()))).rejects.toThrow("bundle");
  });
});

describe("workflow steps against the production sandbox reads", () => {
  const stepContext = (store: Awaited<ReturnType<typeof prepared>>) => {
    const ctx = context("root-session", "channel:github", store, new Map());
    return { session: ctx.session, getSandbox: ctx.getSandbox } as unknown as Parameters<typeof laneCheckpointState>[0];
  };

  test("the checkpoint state is none, in-progress or complete as the sandbox holds it", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const store = await prepared();
    const ctx = stepContext(store);
    expect(await laneCheckpointState(ctx, "engineering-quality")).toBe("none");
    const checkpointIdentity = { baseSha: identity.baseSha, headSha, patchFingerprint: identity.patchFingerprint, evidenceDigest: store.ledger.digest };
    await writeLaneCheckpoint(store.sandbox, checkpointIdentity, "engineering-quality", { ...checkpointContent("engineering-quality", true), reviewedEntries: [0, 1], remainingEntries: [] }, 2);
    expect(await laneCheckpointState(ctx, "engineering-quality")).toBe("in-progress");
    await writeLaneCheckpoint(store.sandbox, checkpointIdentity, "engineering-quality", { ...checkpointContent("engineering-quality"), reviewedEntries: [0, 1], remainingEntries: [] }, 2);
    expect(await laneCheckpointState(ctx, "engineering-quality")).toBe("complete");
    expect(await laneCheckpointState(ctx, "deduplication")).toBe("none");
  });

  test("a specialist lane's first message names the obligations of the entries its bundle delivers", async () => {
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY = key;
    const ctx = stepContext(await prepared());
    expect(await specialistFirstAttemptContext(ctx, "engineering-quality")).toBe("");
    const health = await specialistFirstAttemptContext(ctx, "test-health");
    expect(health).toContain("frozen external contract");
    expect(health).toContain('0 "src/a.ts": The patch is in the bundle; head text is in the bundle too. Implementation/dependency metadata');
    // The bundle omitted this file's head text, so the lane is not told it has it.
    expect(health).toContain('1 "tests/a.test.ts": The patch is in the bundle; head text is omitted (context-budget). Potential test or public contract source');
    expect(health).not.toContain("candidate/mutant");
    expect(await specialistFirstAttemptContext(ctx, "test-against-spec")).toContain("a requirement that needs execution is unverified");
  });
});
