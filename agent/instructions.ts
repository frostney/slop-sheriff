import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";
import { reviewRouteState } from "./lib/review-route";
import { reviewChildInstructions, reviewInstructions } from "../src/review/policy";

export default defineDynamic((ctx) => {
  const route = reviewRouteState.get();
  return defineInstructions({
    // A lane's route is bound from its first message; until then the child
    // gets the shared child policy, and the coordinator always gets its own.
    content: ctx.channel.kind === "subagent"
      ? route ? reviewInstructions(route) : reviewChildInstructions()
      : reviewInstructions({ role: "coordinator", attempt: 0 }),
  });
});
