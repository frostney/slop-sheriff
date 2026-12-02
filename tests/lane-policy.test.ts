import { describe, expect, test } from "bun:test";
import { laneCheckpointNotice, reviewChildInstructions, reviewCoordinatorInstructions, reviewLaneInstructions, reviewTaskInstructions, warmTaskInstructions } from "../src/review/policy";
import { reviewAxes } from "../src/review/axes";

describe("static lane policy", () => {
  const lane = (axis: (typeof reviewAxes)[number]) => reviewTaskInstructions({ role: "lane", axis, attempt: 0 });

  test("every lane works from the evidence in its system prompt with one checkpoint write and no inspection tools", () => {
    for (const axis of reviewAxes) {
      const policy = lane(axis);
      expect(policy).toContain("Your evidence is in your system prompt");
      expect(policy).toContain("no shell, file or web-fetch tool");
      expect(policy).toContain("must not use web search or load skills");
      expect(policy).toContain("set staticOnly true on every candidate");
      expect(policy).toContain("The checkpoint notice in this message sets that call");
      expect(policy).toContain("a complete checkpoint when packet-coverage has no nextCursor, otherwise an in-progress one");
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

  test("the warm task asks for the smallest valid lane receipt and nothing else", () => {
    expect(warmTaskInstructions).toContain("smallest valid receipt");
    expect(warmTaskInstructions).toContain("Call no other tool");
    expect(warmTaskInstructions).toContain("discarded");
  });

  test("lanes read no execution wording: the static system policy and lane texts never ask for probes or runs", () => {
    const system = reviewLaneInstructions();
    expect(system).toContain("This review is static");
    expect(system).not.toContain("disposable local probes");
    expect(system).not.toContain("run disposable");
    expect(system).not.toContain("Distinguish executed evidence");
    for (const axis of reviewAxes) {
      const text = lane(axis);
      for (const phrase of ["Load review-policy", "real entry point when feasible", "exact actions/results in probes", "Exercise every", "disposable"]) {
        expect([axis, text.includes(phrase)]).toEqual([axis, false]);
      }
    }
    // Scouts and revalidation keep the investigating policy.
    expect(reviewChildInstructions()).toContain("disposable local probes");
    expect(reviewChildInstructions()).not.toContain("review evidence below");
  });
});
