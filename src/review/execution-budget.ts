import type { TokenUsage } from "eve";

/** Output tokens one review session may generate before it stops. */
export const reviewSessionOutputTokens = 512_000;
/** Eve's own default: new input tokens per usage window. */
export const reviewSessionNewInputTokens = 40_000_000;

// Eve's root usage includes completed child usage. Compaction is not charged
// here, so these limits are not a provider spend cap.
export const reviewExecutionRootBudget = {
  sessionUsage: ({ window }: { readonly total: TokenUsage; readonly window: TokenUsage }) =>
    window.outputTokens >= reviewSessionOutputTokens ||
    window.inputTokens - window.cacheReadTokens >= reviewSessionNewInputTokens,
};
