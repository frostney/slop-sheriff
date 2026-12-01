import { defineState } from "eve/context";
import { runs, type SessionView } from "eve/events";

/**
 * Model runs that summarized the conversation for compaction. Eve's view
 * reports them under the turn they happened in, but `model.requested` shows
 * their owner: a context change, not the turn.
 */
const summaryRuns = defineState<readonly string[]>("known-good-review.summary-runs.v1", () => []);

export function recordModelRequest(data: { readonly runId: string; readonly owner: object }): void {
  if (!("changeId" in data.owner)) return;
  summaryRuns.update((current) => current.includes(data.runId) ? current : [...current, data.runId]);
}

export function isSummaryRun(runId: string): boolean {
  return summaryRuns.get().includes(runId);
}

/** The turn's own model calls, as the review windows count them. */
export function turnModelCalls(view: SessionView, turnId: string) {
  return runs(view, { turnId }).filter((run) => !isSummaryRun(run.runId));
}

export function forgetSummaryRuns(runIds: ReadonlySet<string>): void {
  summaryRuns.update((current) => current.filter((runId) => !runIds.has(runId)));
}
