import { defineWorkflowTool } from "eve/tools";
import { sleep } from "eve/workflow";
import { reviewSleepDefinition } from "../../../../../agent/lib/review-sleep";

// Eve compiles a workflow body only inside the agent it builds, so the
// fixture repeats the production body around the shared definition.
export default defineWorkflowTool({
  ...reviewSleepDefinition,
  async execute({ seconds }, { abortSignal }) {
    "use workflow";
    if (abortSignal.aborted) return { interrupted: true };
    const interrupted = new Promise<"interrupted">((resolve) =>
      abortSignal.addEventListener("abort", () => resolve("interrupted"), { once: true }));
    const elapsed = sleep(Math.ceil(seconds * 1000)).then(() => "elapsed" as const);
    return (await Promise.race([elapsed, interrupted])) === "elapsed"
      ? { waitedSeconds: seconds }
      : { interrupted: true };
  },
});
