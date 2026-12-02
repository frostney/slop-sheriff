import { describe, expect, test } from "bun:test";
import { dispatchReviewChild } from "../agent/lib/review-dispatch";

function context(result: { status: string; data?: unknown; error?: { message: string } }) {
  const sent: { message: string; options: Record<string, unknown> }[] = [];
  return {
    sent,
    ctx: {
      abortSignal: new AbortController().signal,
      agent: () => ({ send: async (message: string, options: Record<string, unknown>) => { sent.push({ message, options }); return { result: async () => result }; } }),
    } as unknown as Parameters<typeof dispatchReviewChild>[0],
  };
}

describe("review child dispatch", () => {
  test("a warm child is sent without an output schema, a lane with one", async () => {
    const warm = context({ status: "completed" });
    await dispatchReviewChild(warm.ctx, { label: "warm engineering-quality", message: "warm" });
    expect(warm.sent[0]?.options).not.toHaveProperty("outputSchema");
    const lane = context({ status: "completed", data: { ok: true } });
    expect(await dispatchReviewChild(lane.ctx, { label: "lane", message: "lane", outputSchema: { type: "object" } })).toEqual({ ok: true });
    expect(lane.sent[0]?.options).toHaveProperty("outputSchema", { type: "object" });
  });

  test("a failed warm child fails the dispatch like any other child", async () => {
    const failed = context({ status: "failed", error: { message: "Gateway refused" } });
    await expect(dispatchReviewChild(failed.ctx, { label: "warm engineering-quality", message: "warm" })).rejects.toThrow("Review warm engineering-quality failed: Gateway refused");
  });
});
