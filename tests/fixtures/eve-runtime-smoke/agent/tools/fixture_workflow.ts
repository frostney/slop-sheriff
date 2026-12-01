import { defineWorkflowTool, toolOutput } from "eve/tools";
import { z } from "zod";

export default defineWorkflowTool({
  description: "Wait durably for a routed child using Eve's bundled Workflow runtime.",
  inputSchema: z.strictObject({ message: z.string().min(1) }),
  async execute({ message }, ctx) {
    "use workflow";
    const response = await ctx.agent("agent").send(message, { signal: ctx.abortSignal });
    const result = await response.result();
    if (result.status !== "completed") throw new Error(`Routed child ${result.status}`);
    return result.reply;
  },
  toModelOutput(output) {
    return toolOutput.json(output);
  },
});
