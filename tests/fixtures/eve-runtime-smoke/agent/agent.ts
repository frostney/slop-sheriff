import { z } from "zod";
import { defineAgent, defineDynamic } from "eve";
import { currentReviewRoute } from "../../../../agent/lib/review-route";
import {
  mockModel,
  type MockModelRequest,
  type MockModelResponse,
} from "eve/evals";
import { routingEnvelope } from "../../../../src/models/routing";
import { parseSubagentRoute } from "../../../../src/models/routing";
import { reviewLaneInstructions, reviewTaskInstructions, warmTaskInstructions } from "../../../../src/review/policy";
import { recordReviewWindow } from "../../../../agent/lib/review-window";
import { coordinatorChannelKind } from "../../../../src/review/probe-window";
import productionAgent from "../../../../agent/agent";
import { windowProbe } from "./lib/workflow-window";

// The warm child's request prefix, which every lane must match.
let warmRequest: { tools: string[]; system: string } | undefined;

const subagentRoutingMarker = "KGR-EVAL-SUBAGENT-ROUTING";
const subagentChildMarker = "KGR-EVAL-SUBAGENT-CHILD";
const workflowRoutingMarker = "KGR-EVAL-WORKFLOW-ROUTING";

function hasToolResult(request: MockModelRequest, name: string): boolean {
  return request.toolResults.some((result) => result.name === name);
}

function respond(request: MockModelRequest): MockModelResponse | string {
  const prompt = request.userMessages.join("\n");
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.text).join("\n");
  if (!system.includes("Slop Sheriff")) throw new Error("Production role instructions were not resolved by Eve");

  // A warm child is reached by its route, not a scenario marker: its message is
  // the routing envelope and the one-word task, and its system prompt is the lane policy.
  if (prompt.includes('"role":"warm"')) {
    if (!prompt.includes(warmTaskInstructions) || !system.includes(reviewLaneInstructions())) throw new Error("The warm child did not get the lane prefix and its task");
    // What the prompt cache keys on: the tools and the system content a lane will send.
    warmRequest = { tools: request.tools.map((tool) => tool.name).sort(), system };
    const warm = parseSubagentRoute(request.userMessages.map((content) => ({ role: "user", content })));
    return { toolCalls: [{ name: "eve__reply", input: { axis: warm.role === "warm" ? warm.axis : "engineering-quality", status: "incomplete", scoutRequests: [], checkpoint: "warm" } }] };
  }

  if (prompt.includes("KGR-EVAL-BUDGET-CHILD")) {
    // Recorded PR42 descendant input, aggregated into one terminal child.
    return { text: "BUDGET-CHILD-COMPLETE", usage: { inputTokens: 10_246_136, outputTokens: 100 } };
  }
  if (prompt.includes("KGR-EVAL-BUDGET-ROOT")) {
    if (!hasToolResult(request, "fixture_workflow")) return { toolCalls: [{ name: "fixture_workflow", input: { message: `${routingEnvelope({ role: "lane", axis: "engineering-quality", attempt: 0 })}\nKGR-EVAL-BUDGET-CHILD` } }] };
    if (!hasToolResult(request, "fixture_step")) return { toolCalls: [{ name: "fixture_step", input: { marker: "routing" } }] };
    return "BUDGET-RECONCILIATION-COMPLETE";
  }

  if (prompt.includes("KGR-EVAL-BUDGET-EXHAUSTED")) {
    // One root call past the output budget; the next call must never run.
    if (hasToolResult(request, "fixture_step")) throw new Error("The review called the model again past its budget");
    return { toolCalls: [{ name: "fixture_step", input: { marker: "routing" } }], usage: { inputTokens: 1_000, outputTokens: 600_000 } };
  }

  if (prompt.includes("KGR-EVAL-ROLE-CHILD")) {
    if (!prompt.includes("Freeze these expectations before judging the tests against the implementation") || system.includes("Call workflow once")) throw new Error("Specialist inherited the wrong role policy");
    // Every child shares the one child policy; its task policy arrives once, in the message.
    if (!system.includes(reviewLaneInstructions()) || system.includes("Freeze these expectations before judging the tests against the implementation")) {
      throw new Error("A child's system prompt is not the shared child policy");
    }
    return "ROLE-CHILD-COMPLETE";
  }
  if (prompt.includes("KGR-EVAL-ROLE-ROOT")) {
    if (!system.includes("Call workflow once")) throw new Error("Coordinator policy was replaced by child policy");
    const result = request.toolResults.find((item) => item.name === "fixture_workflow");
    if (result) return JSON.stringify(result.output).includes("ROLE-CHILD-COMPLETE") ? "ROLE-RESOLUTION-COMPLETE" : "ROLE-RESOLUTION-FAILED";
    return { toolCalls: [{ name: "fixture_workflow", input: { message: `${routingEnvelope({ role: "lane", axis: "test-health", attempt: 0 })}\n${reviewTaskInstructions({ role: "lane", axis: "test-health", attempt: 0 })}\nKGR-EVAL-ROLE-CHILD` } }] };
  }

  if (prompt.includes("KGR-EVAL-WINDOW-ROOT")) {
    // Calls 0-14: the probe switch and fourteen steps. Call 15, the
    // coordinator's sixteenth, still runs; from call 16 on the window is closed.
    if (!hasToolResult(request, "fixture_window")) return { toolCalls: [{ name: "fixture_window", input: {} }] };
    if (request.toolResults.filter((item) => item.name === "fixture_step").length < 14) return { toolCalls: [{ name: "fixture_step", input: { marker: "routing" } }] };
    const sleeps = request.toolResults.filter((item) => item.name === "sleep");
    if (sleeps.length === 0) return { toolCalls: [{ name: "sleep", input: { seconds: 0.01 } }] };
    if (sleeps[0]?.isError) throw new Error("The window closed before the coordinator's sixteenth model call: " + JSON.stringify(sleeps[0]));
    // After the window closes, delegation, waiting and the workflow are each denied.
    for (const [name, input, earlier] of [
      ["workflow", { context: "Synthetic review claim" }, 0],
      ["sleep", { seconds: 0.01 }, 1],
      ["agent", { message: "KGR-EVAL-WINDOW-CHILD" }, 0],
    ] as const) {
      const denied = request.toolResults.filter((item) => item.name === name)[earlier];
      if (!denied) return { toolCalls: [{ name, input }] };
      if (!denied.isError || !JSON.stringify(denied.output).includes("The coordinator review window is complete")) {
        throw new Error(`The closed coordinator window did not deny ${name}: ${JSON.stringify(denied)}`);
      }
    }
    return "WINDOW-DENIED";
  }

  if (prompt.includes("KGR-EVAL-GUARD-CHILD")) {
    const result = request.toolResults.find((item) => item.name === "workflow");
    if (!result) return { toolCalls: [{ name: "workflow", input: { context: "Synthetic review claim" } }] };
    if (!result.isError || !JSON.stringify(result.output).includes("Only the review coordinator")) throw new Error("Nested orchestration was not rejected at entry");
    return "GUARD-REJECTED";
  }
  if (prompt.includes("KGR-EVAL-ROOT-GUARD")) {
    const result = request.toolResults.find((item) => item.name === "fixture_workflow");
    if (result) return JSON.stringify(result.output).includes("GUARD-REJECTED") ? "ROOT-GUARD-COMPLETE" : "ROOT-GUARD-FAILED";
    return { toolCalls: [{ name: "fixture_workflow", input: { message: `${routingEnvelope({ role: "lane", axis: "engineering-quality", attempt: 0 })}\nKGR-EVAL-GUARD-CHILD` } }] };
  }
  if (prompt.includes("KGR-EVAL-CONCURRENT-ROOT")) {
    if (!hasToolResult(request, "fixture_prepare")) return { toolCalls: [{ name: "fixture_prepare", input: {} }] };
    const results = request.toolResults.filter((item) => item.name === "workflow");
    if (!results.length) return { toolCalls: [{ name: "workflow", input: { context: "Synthetic review claim" } }, { name: "workflow", input: { context: "Synthetic review claim" } }] };
    if (results.filter((result) => result.isError && JSON.stringify(result.output).includes("Another workflow owns this review orchestration")).length !== 1 || results.filter((result) => !result.isError).length !== 1) throw new Error("Concurrent workflow admission did not preserve one owner: " + JSON.stringify(results));
    return "CONCURRENT-GUARD-COMPLETE";
  }

  if (prompt.includes("KGR-EVAL-AUTHORED-CHILD")) {
    const route = parseSubagentRoute(request.userMessages.map((content) => ({ role: "user", content })));
    if (route.role === "scout") return { toolCalls: [{ name: "eve__reply", input: { request: "lookup", evidence: "found-symbol", limitations: [] } }] };
    if (route.role !== "lane") throw new Error("Invalid authored child route");
    if (warmRequest && (JSON.stringify(warmRequest.tools) !== JSON.stringify(request.tools.map((tool) => tool.name).sort()) || warmRequest.system !== system)) {
      throw new Error(`A lane's tools or system content differ from the warm child's: ${JSON.stringify([warmRequest.tools, request.tools.map((tool) => tool.name).sort()])}`);
    }
    if (route.attempt === 1 && !prompt.includes("found-symbol")) throw new Error("Fresh continuation lost scout evidence");
    if (!hasToolResult(request, "fixture_checkpoint")) return { toolCalls: [{ name: "fixture_checkpoint", input: {} }] };
    const checkpointResult = request.toolResults.find((item) => item.name === "fixture_checkpoint");
    if (checkpointResult?.isError) throw new Error(`Synthetic checkpoint tool failed: ${JSON.stringify(checkpointResult.output)}`);
    const checkpoint = z.object({ attestation: z.string(), status: z.enum(["in-progress", "complete"]) }).parse(checkpointResult?.output);
    const incomplete = checkpoint.status === "in-progress";
    return { toolCalls: [{ name: "eve__reply", input: { axis: route.axis, status: incomplete ? "incomplete" : "complete", scoutRequests: incomplete ? ["lookup"] : [], checkpoint: checkpoint.attestation } }] };
  }

  if (prompt.includes("KGR-EVAL-AUTHORED-REPEAT")) {
    const results = request.toolResults.filter((item) => item.name === "workflow");
    if (results.length < 2) return { toolCalls: [{ name: "workflow", input: { context: "Synthetic review claim" } }] };
    if (results.some((result) => result.isError)) throw new Error("Sequential workflow invocation failed");
    return "AUTHORED-REPLAY-COMPLETE";
  }
  if (prompt.includes("KGR-EVAL-AUTHORED-ROOT")) {
    if (!hasToolResult(request, "fixture_prepare")) return { toolCalls: [{ name: "fixture_prepare", input: {} }] };
    const result = request.toolResults.find((item) => item.name === "workflow");
    if (!result) return { toolCalls: [{ name: "workflow", input: { context: "Synthetic review claim" } }] };
    // The warm child settled through the production dispatch: it answered its one word.
    if (result.isError || !JSON.stringify(result.output).includes('"complete":true') || !JSON.stringify(result.output).includes('"warm":{"dispatched":1,"failed":0}')) throw new Error("Authored review failed: " + JSON.stringify(result.output));
    return "AUTHORED-REVIEW-COMPLETE";
  }

  if (prompt.includes(workflowRoutingMarker)) {
    const result = request.toolResults.find((item) => item.name === "fixture_workflow");
    if (result) {
      if (!JSON.stringify(result.output).includes("SUBAGENT-CHILD-COMPLETE")) {
        throw new Error("The waiting Workflow must return the child's final result");
      }
      return "WORKFLOW-ROUTING-COMPLETE";
    }
    return {
      toolCalls: [{
        name: "fixture_workflow",
        input: {
          message: `${routingEnvelope({
            role: "lane",
            axis: "engineering-quality",
            attempt: 0,
          })}\n${subagentChildMarker}`,
        },
      }],
    };
  }

  if (prompt.includes(subagentChildMarker) && !prompt.includes(subagentRoutingMarker)) {
    return hasToolResult(request, "fixture_step")
      ? "SUBAGENT-CHILD-COMPLETE"
      : {
          toolCalls: [
            {
              name: "fixture_step",
              input: { marker: "routing" },
            },
          ],
        };
  }

  if (prompt.includes(subagentRoutingMarker)) {
    // The agent tool returns a task receipt; the child's reply arrives as the
    // task's result, which eve__task_wait waits for within the same turn.
    return hasToolResult(request, "agent")
      ? request.messages.some((message) => message.text.includes("SUBAGENT-CHILD-COMPLETE"))
        ? "SUBAGENT-ROUTING-COMPLETE"
        : { toolCalls: [{ name: "eve__task_wait", input: {} }] }
      : {
          toolCalls: [
            {
              name: "agent",
              input: {
                message: `${routingEnvelope({
                  role: "lane",
                  axis: "engineering-quality",
                  attempt: 0,
                })}\n${subagentChildMarker}`,
              },
            },
          ],
        };
  }

  return "UNKNOWN-EVAL-SCENARIO";
}

const model = mockModel({
  modelId: "known-good-review-runtime-smoke",
  provider: "known-good-review-fixture",
  respond,
});

export default defineAgent({
  // The production window policy and budget, on the fixture's mock model.
  approval: productionAgent.approval,
  ...(productionAgent.limits ? { limits: productionAgent.limits } : {}),
  model: defineDynamic(async (ctx) => {
    const route = currentReviewRoute(ctx.channel.kind, await ctx.messages());
    // fixture_window gives this session a GitHub coordinator's full review.
    recordReviewWindow(ctx, route, windowProbe.get() ? { channelKind: coordinatorChannelKind, reviewKind: "full" } : undefined);
    return { model, modelContextWindowTokens: 1_000_000 };
  }),
});
