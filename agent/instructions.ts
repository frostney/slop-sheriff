import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";
import { reviewChildInstructions, reviewInstructions } from "../src/review/policy";

export default defineDynamic((ctx) =>
  defineInstructions({
    // Every child shares one system prompt, so its prompt prefix is the same
    // in every lane; the dispatch message carries the child's task policy.
    content: ctx.channel.kind === "subagent"
      ? reviewChildInstructions()
      : reviewInstructions({ role: "coordinator", attempt: 0 }),
  }),
);
