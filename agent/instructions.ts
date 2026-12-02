import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";
import { reviewChildInstructions, reviewCoordinatorInstructions } from "../src/review/policy";
import { sharedLaneEvidence } from "./lib/lane-evidence-instructions";

export default defineDynamic(async (ctx) => {
  if (ctx.channel.kind !== "subagent") {
    return defineInstructions({ content: reviewCoordinatorInstructions() });
  }
  // Every child of a review gets the same bytes: the child policy, then the
  // review's shared evidence bundle. The dispatch message carries the child's
  // task policy, so the tools and this prompt are one shared cached prefix.
  const evidence = await sharedLaneEvidence(ctx);
  const policy = reviewChildInstructions();
  return defineInstructions({ content: evidence === null ? policy : `${policy}\n\n${evidence}` });
});
