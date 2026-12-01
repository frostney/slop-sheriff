import type { TokenUsage } from "eve";

/** Output tokens one review session may generate before it stops. */
export const reviewSessionOutputTokens = 512_000;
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

// Eve's root usage includes completed child usage. Compaction is not charged
// here, so these limits are not a provider spend cap.
export const reviewExecutionRootBudget = {
  sessionUsage: ({ window }: { readonly total: TokenUsage; readonly window: TokenUsage }) =>
    exhaustedBudget(window) !== null,
};
