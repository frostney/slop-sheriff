import { defineWorkflowTool } from "eve/tools";
import { sleep } from "eve/workflow";
import { reviewSleepDefinition } from "../../../../../agent/lib/review-sleep";

// Eve compiles a workflow body only inside the agent it builds, so the
// fixture repeats the production body around the shared definition.
export default defineWorkflowTool({
  ...reviewSleepDefinition,
  async execute({ seconds }) {
    "use workflow";
    await sleep(seconds * 1000);
    return { waitedSeconds: seconds };
  },
});
