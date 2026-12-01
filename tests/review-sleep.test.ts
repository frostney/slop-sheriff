import { describe, expect, test } from "bun:test";
import { sleep as builtInSleep } from "eve/tools/sleep";
import productionSleep from "../agent/tools/sleep";
import { reviewSleep } from "../agent/lib/review-sleep";
import { reviewWindowApproval, reviewWindowState } from "../agent/lib/review-window";
import { ContextContainer, contextStorage } from "./fixtures/eve-context";
// @ts-expect-error Eve 1.6 ships this module without declarations.
import { isInteractionOnly as isInteractionOnlyUntyped } from "../node_modules/eve/dist/src/tools/provided/framework-tool.js";

// Eve's own test for a tool its agent-wide approval policy skips
// (`runtime/resolve-tool.js` reads it from the tool's `execute`).
const isInteractionOnly = isInteractionOnlyUntyped as (execute: unknown) => boolean;

describe("the review's sleep", () => {
  test("is an ordinary tool the review window can deny, unlike Eve's built-in", async () => {
    expect(isInteractionOnly((builtInSleep as { readonly execute: unknown }).execute)).toBe(true);
    expect(isInteractionOnly((productionSleep as { readonly execute: unknown }).execute)).toBe(false);
    await contextStorage.run(new ContextContainer(), async () => {
      reviewWindowState.update(() => "coordinator");
      expect(reviewWindowApproval({ toolName: "sleep" })).toMatchObject({ type: "denied" });
    });
  });

  test("returns early when the call is interrupted, as the built-in does", async () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(await reviewSleep({ seconds: 600 }, { abortSignal: aborted.signal })).toEqual({ interrupted: true });

    const steered = new AbortController();
    const waiting = reviewSleep({ seconds: 600 }, { abortSignal: steered.signal });
    steered.abort();
    expect(await waiting).toEqual({ interrupted: true });
  });
});
