import type { TokenUsage } from "eve";
import { openInteractions, type SessionView } from "eve/events";

/** Output tokens one review session may generate before it stops. */
const reviewSessionOutputTokens = 512_000;
/** Eve's own default: new input tokens per usage window. */
export const reviewSessionNewInputTokens = 40_000_000;

type Usage = Pick<TokenUsage, "inputTokens" | "outputTokens" | "cacheReadTokens">;

/** Which budget the usage exhausted, with the tokens it counts, or `null`. */
export function exhaustedBudget(usage: Usage): {
  readonly axis: "input" | "output";
  readonly usedTokens: number;
  readonly limit: number;
} | null {
  if (usage.outputTokens >= reviewSessionOutputTokens) {
    return { axis: "output", usedTokens: usage.outputTokens, limit: reviewSessionOutputTokens };
  }
  const newInput = usage.inputTokens - usage.cacheReadTokens;
  return newInput >= reviewSessionNewInputTokens
    ? { axis: "input", usedTokens: newInput, limit: reviewSessionNewInputTokens }
    : null;
}

// Eve's root usage includes completed child usage and compaction summaries.
// The limits count tokens, not provider cost, so they are not a spend cap.
export const reviewExecutionRootBudget = {
  sessionUsage: ({ window }: { readonly total: TokenUsage; readonly window: TokenUsage }) =>
    exhaustedBudget(window) !== null,
};

/**
 * Whether the session's own budget prompt is open. Eve names it after the
 * session (`<sessionId>:<turn>:limit:…`); a prompt relayed from a child keeps
 * the child's id.
 */
export function ownBudgetPrompt(view: SessionView, sessionId: string): boolean {
  return openInteractions(view, { kind: "budget" })
    .some((open) => open.interactionId.startsWith(`${sessionId}:`));
}
