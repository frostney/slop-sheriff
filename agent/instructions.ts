import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";
import { currentReviewRoute } from "./lib/review-route";
import { delegationText } from "../src/models/routing";
import { laneCheckpointStateOf, reviewChildInstructions, reviewCoordinatorInstructions, reviewLaneInstructions } from "../src/review/policy";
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
  const messages = await ctx.messages();
  const route = currentReviewRoute(ctx.channel.kind, messages);
  if (route.role !== "lane" && route.role !== "warm") return defineInstructions({ content: reviewChildInstructions() });
  // A lane whose checkpoint is complete only returns its attestation: no bundle.
  if (route.role === "lane" && laneCheckpointStateOf(delegationText(messages)) === "complete") {
    return defineInstructions({ content: reviewLaneInstructions() });
  }
  const evidence = await sharedLaneEvidence(ctx);
  const policy = reviewLaneInstructions();
  return defineInstructions({ content: evidence === null ? policy : `${policy}\n\n${evidence}` });
});
