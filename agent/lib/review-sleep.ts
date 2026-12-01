import { toolOutput } from "eve/tools";
import { sleep } from "eve/workflow";
import { z } from "zod";

/**
 * A durable wait with the contract of Eve's built-in `sleep`. Eve marks the
 * built-in interaction-only, and the agent-wide approval policy skips such
 * tools; a tool built from this is an ordinary workflow tool, so a closed
 * review window denies it like any other delegation or wait.
 */
export const reviewSleepDefinition = {
  description:
    "Wait for a specified amount of time before continuing. Use this when a process or condition needs time to change before it is useful to check its progress or status again.",
  inputSchema: z.strictObject({
    seconds: z.number().gt(0).max(Math.floor((2 ** 53 - 1) / 1000)).describe("How long to wait, in seconds."),
  }),
  toModelOutput: toolOutput.json,
};

export async function reviewSleep({ seconds }: { readonly seconds: number }) {
  "use workflow";
  await sleep(seconds * 1000);
  return { waitedSeconds: seconds };
}
