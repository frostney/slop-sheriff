import { describe, expect, test } from "bun:test";
import { asSchema, type ModelMessage } from "ai";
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
import workflowWindow from "../agent/hooks/workflow-window";
import { existsSync } from "node:fs";
import { buildResolveContext } from "../node_modules/eve/dist/src/context/dynamic-resolve-context.js";
import { AuthKey, SessionIdKey } from "../node_modules/eve/dist/src/context/keys.js";
import { SUBAGENT_ADAPTER } from "../node_modules/eve/dist/src/subagents/adapter.js";
import { ChannelKey } from "../node_modules/eve/dist/src/runtime/sessions/runtime-context-keys.js";
import { serializeInputSchema, toInputSchema } from "../node_modules/eve/dist/src/tools/schema.js";

// The tools the agent registers, as Eve's own discovery reports them.
const info = Bun.spawnSync(["bun", "x", "eve", "info", "--json"], { stderr: "ignore" });
const registeredTools: readonly string[] = JSON.parse(info.stdout.toString()).tools;
// Eve rejects a dynamic override of these deferred tools, and web_search is a
// provider-executed tool that a function override cannot reproduce.
// Review sessions run in task mode without the request-input capability, so Eve
// never sends ask_question to the model there; an override would add it.
const notOverridable = ["agent", "ask_question", "sleep", "web_search"];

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

async function wireSchema(schema: unknown) {
  return await asSchema(schema as never).jsonSchema;
}

// The definition Eve registers under a name: the agent's own module when one
// exists, else the framework default export. Looked up by name, independently
// of the window module's maps.
async function registeredDefinition(name: string): Promise<{ description: string; inputSchema: unknown }> {
  const authored = new URL(`../agent/tools/${name}.ts`, import.meta.url);
  if (existsSync(authored)) return (await import(authored.href)).default;
  return (await import(`eve/tools/${name}`)).default;
}

async function expectSameDefinitions(
  resolved: Resolved,
  originals: Record<string, { description: string; inputSchema: unknown }>,
) {
  expect(resolved).not.toBeNull();
  expect(Object.keys(resolved ?? {}).sort()).toEqual(Object.keys(originals).sort());
  for (const [name, tool] of Object.entries(resolved ?? {})) {
    expect(registeredTools).toContain(name);
    expect(notOverridable).not.toContain(name);
    const registered = await registeredDefinition(name);
    expect(tool.description).toBe(registered.description);
    // What the provider sees: a static tool sends its schema as authored, while
    // Eve persists a dynamic tool's schema as JSON Schema and rebuilds it.
    expect(await wireSchema(toInputSchema(serializeInputSchema(tool.inputSchema as never)))).toEqual(
      await wireSchema(registered.inputSchema),
    );
  }
}

function requestActions(toolName: string, stepIndex: number, channel: "github" | "subagent" = "github") {
  const hook = workflowWindow.events?.["actions.requested"];
  if (!hook) throw new Error("Expected an actions.requested hook");
  return () =>
    hook(
      { type: "actions.requested", data: { stepIndex, actions: [{ toolName }] } } as never,
      {
        channel: { kind: channel },
        session: { auth: { current: { attributes: { [reviewContextAttributes.plan]: JSON.stringify({ kind: "full" }) } } } },
      } as never,
    );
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
    await expectSameDefinitions(resolved, laneWindowTools);
    expect(Object.keys(resolved ?? {})).not.toContain("review_lane_checkpoint");
    const result = await resolved!.bash!.execute({ command: "ls" }, {});
    expect(result).toMatchObject({ blocked: true });
    expect(JSON.stringify(result)).toContain("review_lane_checkpoint");
  });

  test("a closed coordinator window blocks tools without changing their definitions", async () => {
    const resolved = await resolve({ channel: "github", messages: [], stepIndex: coordinatorReviewSteps });
    await expectSameDefinitions(resolved, coordinatorWindowTools);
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

  test("a closed coordinator window rejects the deferred tools it cannot override", () => {
    for (const toolName of ["agent", "sleep", "workflow"]) {
      expect(requestActions(toolName, coordinatorReviewSteps - 1)).not.toThrow();
      expect(requestActions(toolName, coordinatorReviewSteps)).toThrow("coordinator review window is complete");
    }
    expect(requestActions("review_lane_checkpoint", coordinatorReviewSteps)).not.toThrow();
    expect(requestActions("agent", coordinatorReviewSteps, "subagent")).not.toThrow();
  });
});
