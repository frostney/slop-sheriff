import { describe, expect, test } from "bun:test";
import agent from "../agent/agent";
import { reviewWindowApproval, reviewWindowState } from "../agent/lib/review-window";
import {
  closedReviewWindow,
  coordinatorChannelKind,
  coordinatorReviewSteps,
  reviewLaneProbeSteps,
  reviewWindowDenial,
  ungatedTools,
} from "../src/review/probe-window";
import { ContextContainer, contextStorage } from "./fixtures/eve-context";

// The tools the agent registers, as Eve's own discovery reports them.
const info = Bun.spawnSync(["bun", "x", "eve", "info", "--json"], { stderr: "ignore" });
const registeredTools: readonly string[] = JSON.parse(info.stdout.toString()).tools;

// Tools a closed window still allows: what a role needs to finish, and the
// framework's own reply and task controls.
const finishingTools = new Set([
  "assemble_review_report",
  "eve__reply",
  "eve__task_cancel",
  "eve__task_wait",
  "record_review_revalidation",
  "review_lane_checkpoint",
  "review_recovery",
]);

const lane = (stepIndex: number) =>
  closedReviewWindow({ channelKind: "subagent", reviewKind: undefined, childRole: "lane", stepIndex });
const coordinator = (stepIndex: number, reviewKind = "full") =>
  closedReviewWindow({ channelKind: coordinatorChannelKind, reviewKind, childRole: undefined, stepIndex });

describe("review windows", () => {
  test("a lane's window closes at its probe step budget, and only a lane's", () => {
    expect(lane(reviewLaneProbeSteps - 1)).toBe("lane-static");
    expect(lane(reviewLaneProbeSteps)).toBe("lane");
    expect(closedReviewWindow({
      channelKind: "subagent", reviewKind: undefined, childRole: "scout", stepIndex: 50,
    })).toBeNull();
  });

  test("the coordinator's window closes at its step budget for a full or delta review", () => {
    expect(coordinator(coordinatorReviewSteps - 1)).toBeNull();
    expect(coordinator(coordinatorReviewSteps)).toBe("coordinator");
    expect(coordinator(coordinatorReviewSteps, "delta")).toBe("coordinator");
    expect(coordinator(coordinatorReviewSteps, "cleanup")).toBeNull();
    // Eve names the GitHub channel `channel:github`; the bare name never matches.
    expect(closedReviewWindow({
      channelKind: "github", reviewKind: "full", childRole: undefined, stepIndex: 99,
    })).toBeNull();
  });

  test("every registered tool is either denied or allowed explicitly by each closed window", () => {
    expect(registeredTools).toContain("bash");
    for (const window of ["lane-static", "lane", "warm", "coordinator"] as const) {
      const unclassified = registeredTools.filter((name) =>
        !finishingTools.has(name) && !ungatedTools.has(name) && reviewWindowDenial(window, name) === null &&
        // The coordinator still publishes; a lane still delegates nothing it could reach.
        !(window === "coordinator" && name === "publish_review") &&
        // A static lane still pages evidence entries its bundle did not cover.
        !(window === "lane-static" && name === "read_review_evidence") &&
        !(window !== "coordinator" && ["sleep", "workflow"].includes(name)));
      expect([window, unclassified]).toEqual([window, []]);
    }
  });

  test("a lane has no shell, file or web tools from its first call, and keeps evidence paging and its checkpoint", () => {
    expect(lane(0)).toBe("lane-static");
    for (const name of ["bash", "read_file", "write_file", "edit_file", "glob", "grep", "web_fetch", "retrieve_review_memory", "verify_review_head", "publish_review", "agent"]) {
      expect([name, reviewWindowDenial("lane-static", name)?.type, reviewWindowDenial("lane", name)?.type]).toEqual([name, "denied", "denied"]);
    }
    for (const name of ["read_review_evidence", "review_lane_checkpoint"]) {
      expect([name, reviewWindowDenial("lane-static", name)]).toEqual([name, null]);
    }
    // Scouts and revalidation children keep their tools; only lanes are static.
    for (const childRole of ["scout", "revalidation"]) {
      expect(closedReviewWindow({ channelKind: "subagent", reviewKind: undefined, childRole, stepIndex: 0 })).toBeNull();
    }
    expect(reviewWindowDenial("lane-static", "bash")?.reason).toContain("no shell, file or web-fetch tools");
    expect(reviewWindowDenial("lane-static", "bash")?.reason).toContain("do not use web search");
  });

  test("a warm child is denied every gated tool from its first call", () => {
    expect(closedReviewWindow({ channelKind: "subagent", reviewKind: undefined, childRole: "warm", stepIndex: 0 })).toBe("warm");
    for (const name of registeredTools) {
      if (finishingTools.has(name) && !["review_lane_checkpoint", "assemble_review_report", "record_review_revalidation", "review_recovery"].includes(name)) continue;
      if (ungatedTools.has(name)) continue;
      expect([name, reviewWindowDenial("warm", name)?.type]).toEqual([name, "denied"]);
    }
  });

  test("a closed window denies inspection with the action the role must take", () => {
    for (const name of ["bash", "read_file", "write_file", "edit_file", "web_fetch", "read_review_evidence", "verify_review_head"]) {
      expect(reviewWindowDenial("lane", name)?.reason).toContain("Call review_lane_checkpoint with operation write");
      expect(reviewWindowDenial("coordinator", name)?.reason).toContain("call assemble_review_report");
    }
    expect(reviewWindowDenial("lane", "publish_review")).not.toBeNull();
    expect(reviewWindowDenial("coordinator", "publish_review")).toBeNull();
    for (const name of ["agent", "sleep", "workflow"]) {
      expect(reviewWindowDenial("coordinator", name)?.type).toBe("denied");
    }
    for (const name of finishingTools) {
      expect([name, reviewWindowDenial("lane", name), reviewWindowDenial("coordinator", name)])
        .toEqual([name, null, null]);
    }
    expect(reviewWindowDenial(null, "bash")).toBeNull();
    // What Eve's approval policy cannot reach is not claimed as denied.
    for (const name of ungatedTools) {
      expect([name, reviewWindowDenial("lane", name), reviewWindowDenial("coordinator", name)]).toEqual([name, null, null]);
    }
  });

  test("the agent-wide approval policy reads the window the model call recorded", async () => {
    expect(agent.approval).toBe(reviewWindowApproval);
    await contextStorage.run(new ContextContainer(), async () => {
      expect(reviewWindowApproval({ toolName: "bash" })).toBeUndefined();
      reviewWindowState.update(() => "lane-static");
      expect(reviewWindowApproval({ toolName: "bash" })).toMatchObject({ type: "denied" });
      expect(reviewWindowApproval({ toolName: "read_review_evidence" })).toBeUndefined();
      reviewWindowState.update(() => "lane");
      expect(reviewWindowApproval({ toolName: "bash" })).toMatchObject({ type: "denied" });
      expect(reviewWindowApproval({ toolName: "review_lane_checkpoint" })).toBeUndefined();
    });
  });
});
