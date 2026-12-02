import { describe, expect, test } from "bun:test";
import { laneCheckpointNotice, reviewChildInstructions, reviewCoordinatorInstructions, reviewTaskInstructions, warmTaskInstructions } from "../src/review/policy";
import { reviewAxes } from "../src/review/axes";

describe("static lane policy", () => {
  const lane = (axis: (typeof reviewAxes)[number]) => reviewTaskInstructions({ role: "lane", axis, attempt: 0 });

  test("every lane works from the evidence in its system prompt with one checkpoint write and no inspection tools", () => {
    for (const axis of reviewAxes) {
      const policy = lane(axis);
      expect(policy).toContain("Your evidence is in your system prompt");
      expect(policy).toContain("no shell, file or web tools");
      expect(policy).toContain("set staticOnly true on every candidate");
      expect(policy).toContain("make your first tool call review_lane_checkpoint with operation write");
      expect(policy).toContain("prepared repository history");
      expect(policy).toContain("Request a scout only when a finding depends on a file the bundle lacks");
      expect(policy).toContain("write in-progress");
      expect(policy).toContain("read_review_evidence once with operation:packet");
      // The old procedure read the checkpoint and packet before anything else.
      expect(policy).not.toContain("First read review_lane_checkpoint");
      expect(policy).not.toContain("immediately return its exact attestation");
      expect(policy).not.toContain("Call workflow once");
    }
  });

  test("test lanes judge a test by its assertions and treat execution-dependent checks as unverified", () => {
    expect(lane("test-health")).toContain("Judge each test by its assertions, never by its name or comments");
    expect(lane("test-against-spec")).toContain("Judge a test by what it asserts, never by its name or comments");
    expect(lane("test-against-spec")).toContain("unavailable execution is unverified");
    for (const axis of ["test-health", "test-against-spec", "writing-quality"] as const) {
      expect(lane(axis)).toContain("every check that needs execution is unverified");
    }
    expect(lane("engineering-quality")).toContain("from their assertions");
    expect(lane("engineering-quality")).not.toContain("disposable probes");
  });

  test("the child policy carries no coordinator procedure and the task policy stays out of the system prompt", () => {
    expect(reviewChildInstructions()).not.toContain("Call workflow once");
    expect(reviewChildInstructions()).not.toContain("Your evidence is in your system prompt");
    expect(reviewCoordinatorInstructions()).toContain("Call workflow once");
  });

  test("a lane is told its checkpoint state and reads one only when it exists", () => {
    expect(laneCheckpointNotice("none")).toContain("Do not read the checkpoint");
    expect(laneCheckpointNotice("complete")).toContain("return its exact attestation");
    expect(laneCheckpointNotice("complete")).toContain("Review nothing");
    expect(laneCheckpointNotice("in-progress")).toContain("operation read first");
  });

  test("the warm task asks for no output and no tool call", () => {
    expect(warmTaskInstructions).toContain("Produce no output and call no tool");
  });
});
