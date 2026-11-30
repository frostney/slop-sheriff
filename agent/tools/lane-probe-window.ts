import { defineDynamic, defineTool } from "eve/tools";
import type { HookEvent } from "eve/hooks";
import askQuestion from "eve/tools/ask_question";
import bash from "eve/tools/bash";
import loadSkill from "eve/tools/load_skill";
import readFile from "eve/tools/read_file";
import todo from "eve/tools/todo";
import webFetch from "eve/tools/web_fetch";
import writeFile from "eve/tools/write_file";
import {
  coordinatorReviewWindowClosed,
  reviewLaneProbeWindowClosed,
} from "../../src/review/probe-window";
import { reviewContextAttributes } from "../../src/github/trusted-context";
import { currentReviewRoute } from "../lib/review-route";
import cleanupReview from "./cleanup_review";
import publishReview from "./publish_review";
import readReviewEvidence from "./read_review_evidence";
import retrieveReviewMemory from "./retrieve_review_memory";
import verifyReviewHead from "./verify_review_head";

// The tool definitions the model sees are part of the cached prompt prefix.
// When a window closes, each tool keeps its exact description and input schema
// and only its execution is replaced, so the provider cache and the model's
// preserved reasoning survive. Only tools the agent already has are listed:
// a new name would be appended to the tool list and change the prefix too.
// Three tools stay as they are: Eve rejects a dynamic override of the deferred
// `agent` and `sleep` tools, and `web_search` is a provider-executed tool whose
// definition a function override cannot reproduce.
interface ToolDefinitionShape {
  readonly description: string;
  readonly inputSchema: unknown;
}

export const laneWindowTools = {
  ask_question: askQuestion,
  bash,
  cleanup_review: cleanupReview,
  load_skill: loadSkill,
  publish_review: publishReview,
  read_file: readFile,
  read_review_evidence: readReviewEvidence,
  retrieve_review_memory: retrieveReviewMemory,
  todo,
  verify_review_head: verifyReviewHead,
  web_fetch: webFetch,
  write_file: writeFile,
} satisfies Record<string, ToolDefinitionShape>;

export const coordinatorWindowTools = {
  ask_question: askQuestion,
  bash,
  cleanup_review: cleanupReview,
  load_skill: loadSkill,
  read_file: readFile,
  read_review_evidence: readReviewEvidence,
  retrieve_review_memory: retrieveReviewMemory,
  todo,
  verify_review_head: verifyReviewHead,
  web_fetch: webFetch,
  write_file: writeFile,
} satisfies Record<string, ToolDefinitionShape>;

function blockedLaneTool(original: ToolDefinitionShape) {
  return defineTool({
    description: original.description,
    inputSchema: original.inputSchema as never,
    execute: (_input) => ({
      blocked: true,
      reason:
        "The deep-review probe window is complete. Do not inspect more material in this fresh context. A fresh continuation receives the next evidence packet when work remains.",
      requiredAction:
        "Call review_lane_checkpoint with operation write, then return the required structured complete or incomplete result.",
    }),
  });
}

function blockedCoordinatorTool(original: ToolDefinitionShape) {
  return defineTool({
    description: original.description,
    inputSchema: original.inputSchema as never,
    execute: (_input) => ({
      blocked: true,
      reason:
        "The coordinator review window is complete. Do not inspect more repository material or delegate more work. If required evidence is incomplete, finish without publishing so the application fails closed.",
      requiredAction:
        "Read complete lane checkpoints, record revalidation when applicable, call assemble_review_report, then call publish_review with an empty object.",
    }),
  });
}

function reviewKind(raw: string | readonly string[] | undefined) {
  if (typeof raw !== "string") return undefined;
  try {
    return (JSON.parse(raw) as { kind?: string }).kind;
  } catch {
    return undefined;
  }
}

export default defineDynamic({
  events: {
    "step.started": (event, ctx) => {
      const step = event as HookEvent<"step.started">;
      if (
        coordinatorReviewWindowClosed({
          channelKind: ctx.channel.kind,
          reviewKind: reviewKind(
            ctx.session.auth.current?.attributes[reviewContextAttributes.plan],
          ),
          stepIndex: step.data.stepIndex,
        })
      ) {
        return Object.fromEntries(
          Object.entries(coordinatorWindowTools).map(([name, original]) => [
            name,
            blockedCoordinatorTool(original),
          ]),
        );
      }
      if (ctx.channel.kind !== "subagent") return null;
      try {
        if (currentReviewRoute(ctx.channel.kind, ctx.messages).role !== "lane") return null;
      } catch {
        return null;
      }
      if (
        !reviewLaneProbeWindowClosed({
          channelKind: ctx.channel.kind,
          stepIndex: step.data.stepIndex,
        })
      ) {
        return null;
      }
      return Object.fromEntries(
        Object.entries(laneWindowTools).map(([name, original]) => [
          name,
          blockedLaneTool(original),
        ]),
      );
    },
  },
});
