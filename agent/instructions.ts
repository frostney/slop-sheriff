import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";
import { currentReviewRoute } from "./lib/review-route";
import { reviewChildInstructions, reviewCoordinatorInstructions, reviewLaneInstructions } from "../src/review/policy";
import { sharedLaneEvidence } from "./lib/lane-evidence-instructions";

export default defineDynamic(async (ctx) => {
  if (ctx.channel.kind !== "subagent") {
    return defineInstructions({ content: reviewCoordinatorInstructions() });
  }
  // A lane and a warm child get the same bytes: the static lane policy, then the
  // review's shared evidence bundle, so they share one cached prefix. A scout or
  // revalidation child investigates on its own and gets the plain child policy.
  // The dispatch message carries each child's task policy.
  // Eve resolves the model first, which binds the route the messages carried.
  const route = currentReviewRoute(ctx.channel.kind, await ctx.messages());
  if (route.role !== "lane" && route.role !== "warm") return defineInstructions({ content: reviewChildInstructions() });
  // A lane whose checkpoint is complete only returns its attestation: no bundle.
  // The state is the application's, from the anchored routing envelope alone.
  if (route.role === "lane" && route.checkpoint === "complete") {
    return defineInstructions({ content: reviewLaneInstructions() });
  }
  const evidence = await sharedLaneEvidence(ctx);
  const policy = reviewLaneInstructions();
  return defineInstructions({ content: evidence === null ? policy : `${policy}\n\n${evidence}` });
});
