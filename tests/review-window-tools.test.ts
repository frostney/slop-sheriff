import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import reviewWindow, {
  coordinatorWindowTools,
  laneWindowTools,
} from "../agent/tools/lane-probe-window";
import { routingEnvelope } from "../src/models/routing";
import { reviewContextAttributes } from "../src/github/trusted-context";
import {
  coordinatorReviewSteps,
  reviewLaneProbeSteps,
} from "../src/review/probe-window";
import { ContextContainer, contextStorage } from "./fixtures/eve-context";
import { buildResolveContext } from "../node_modules/eve/dist/src/context/dynamic-resolve-context.js";
import { AuthKey, SessionIdKey } from "../node_modules/eve/dist/src/context/keys.js";
import { SUBAGENT_ADAPTER } from "../node_modules/eve/dist/src/subagents/adapter.js";
import { ChannelKey } from "../node_modules/eve/dist/src/runtime/sessions/runtime-context-keys.js";

// The tools the agent registers, as Eve's own discovery reports them.
const info = Bun.spawnSync(["bun", "x", "eve", "info", "--json"], { stderr: "ignore" });
const registeredTools: readonly string[] = JSON.parse(info.stdout.toString()).tools;
// Eve rejects a dynamic override of these deferred tools, and web_search is a
// provider-executed tool that a function override cannot reproduce.
const notOverridable = ["agent", "sleep", "web_search"];

type Resolved = Record<string, { description: string; inputSchema: unknown; execute: (input: unknown, ctx: unknown) => unknown }> | null;

function resolve(input: {
  readonly channel: "subagent" | "github";
  readonly messages: readonly ModelMessage[];
  readonly stepIndex: number;
}): Promise<Resolved> {
  const context = new ContextContainer();
  context.set(AuthKey, {
    authenticator: "fixture",
    principalId: "fixture-reviewer",
    principalType: "user",
    attributes: { [reviewContextAttributes.plan]: JSON.stringify({ kind: "full" }) },
  });
  context.set(SessionIdKey, "fixture-session");
  if (input.channel === "subagent") context.setVirtualContext(ChannelKey, SUBAGENT_ADAPTER);
  else context.setVirtualContext(ChannelKey, { ...SUBAGENT_ADAPTER, kind: "github" });
  const callback = reviewWindow.events["step.started"];
  if (!callback) throw new Error("Expected a step resolver");
  return contextStorage.run(context, async () =>
    (await callback(
      { type: "step.started", data: { stepIndex: input.stepIndex } } as never,
      buildResolveContext(context, input.messages) as never,
    )) as Resolved,
  );
}

const laneMessages: ModelMessage[] = [
  { role: "user", content: `${routingEnvelope({ role: "lane", axis: "deduplication", attempt: 0 })}\nReview.` },
];

function expectSameDefinitions(
  resolved: Resolved,
  originals: Record<string, { description: string; inputSchema: unknown }>,
) {
  expect(resolved).not.toBeNull();
  expect(Object.keys(resolved ?? {}).sort()).toEqual(Object.keys(originals).sort());
  for (const [name, tool] of Object.entries(resolved ?? {})) {
    expect(registeredTools).toContain(name);
    expect(notOverridable).not.toContain(name);
    expect(tool.description).toBe(originals[name]!.description);
    expect(tool.inputSchema).toBe(originals[name]!.inputSchema);
  }
}

describe("review window tools", () => {
  test("eve reports the agent's tools", () => {
    expect(registeredTools).toContain("bash");
    expect(registeredTools).toContain("review_lane_checkpoint");
  });

  test("a lane keeps its tools until the probe window closes", async () => {
    expect(await resolve({ channel: "subagent", messages: laneMessages, stepIndex: reviewLaneProbeSteps - 1 })).toBeNull();
  });

  test("a closed lane window blocks tools without changing their definitions", async () => {
    const resolved = await resolve({ channel: "subagent", messages: laneMessages, stepIndex: reviewLaneProbeSteps });
    expectSameDefinitions(resolved, laneWindowTools);
    expect(Object.keys(resolved ?? {})).not.toContain("review_lane_checkpoint");
    const result = await resolved!.bash!.execute({ command: "ls" }, {});
    expect(result).toMatchObject({ blocked: true });
    expect(JSON.stringify(result)).toContain("review_lane_checkpoint");
  });

  test("a closed coordinator window blocks tools without changing their definitions", async () => {
    const resolved = await resolve({ channel: "github", messages: [], stepIndex: coordinatorReviewSteps });
    expectSameDefinitions(resolved, coordinatorWindowTools);
    for (const kept of ["assemble_review_report", "publish_review", "review_lane_checkpoint", "record_review_revalidation"]) {
      expect(Object.keys(resolved ?? {})).not.toContain(kept);
    }
    const result = await resolved!.read_file!.execute({ filePath: "/workspace/x" }, {});
    expect(result).toMatchObject({ blocked: true });
    expect(JSON.stringify(result)).toContain("publish_review");
  });

  test("the coordinator keeps its tools until its window closes", async () => {
    expect(await resolve({ channel: "github", messages: [], stepIndex: coordinatorReviewSteps - 1 })).toBeNull();
  });
});
