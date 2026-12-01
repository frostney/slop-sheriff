import { toolOutput } from "eve/tools";
import { sleep } from "eve/workflow";
import { z } from "zod";

/**
 * A durable wait with the contract of Eve's built-in `sleep`, which a steering
 * message or a cancel interrupts. Eve marks the built-in interaction-only, and
 * the agent-wide approval policy skips such tools; a tool built from this is an
 * ordinary workflow tool, so a closed review window denies it like any other
 * delegation or wait.
 */
export const reviewSleepDefinition = {
  description:
    "Wait for a specified amount of time before continuing. Use this when a process or condition needs time to change before it is useful to check its progress or status again.",
  inputSchema: z.strictObject({
    seconds: z.number().gt(0).max(Math.floor((2 ** 53 - 1) / 1000)).describe("How long to wait, in seconds."),
  }),
  toModelOutput: toolOutput.json,
};

/** Waits, or returns early when the call is cancelled or a steering message arrives. */
export async function reviewSleep(
  { seconds }: { readonly seconds: number },
  { abortSignal }: { readonly abortSignal: AbortSignal },
): Promise<{ readonly waitedSeconds: number } | { readonly interrupted: true }> {
  "use workflow";
  if (abortSignal.aborted) return { interrupted: true };
  const interrupted = new Promise<"interrupted">((resolve) =>
    abortSignal.addEventListener("abort", () => resolve("interrupted"), { once: true }));
  const elapsed = sleep(Math.ceil(seconds * 1000)).then(() => "elapsed" as const);
  return (await Promise.race([elapsed, interrupted])) === "elapsed"
    ? { waitedSeconds: seconds }
    : { interrupted: true };
}
