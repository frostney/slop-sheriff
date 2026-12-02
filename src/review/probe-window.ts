export const reviewLaneProbeSteps = 12;
export const coordinatorReviewSteps = 16;

/** Eve's channel kind for the review coordinator, from `agent/channels/github.ts`. */
export const coordinatorChannelKind = "channel:github";

function reviewLaneProbeWindowClosed(input: {
  readonly channelKind: string | undefined;
  readonly stepIndex: number;
}): boolean {
  return (
    input.channelKind === "subagent" &&
    Number.isInteger(input.stepIndex) &&
    input.stepIndex >= reviewLaneProbeSteps
  );
}

function coordinatorReviewWindowClosed(input: {
  readonly channelKind: string | undefined;
  readonly reviewKind: string | undefined;
  readonly stepIndex: number;
}): boolean {
  return (
    input.channelKind === coordinatorChannelKind &&
    (input.reviewKind === "full" || input.reviewKind === "delta") &&
    Number.isInteger(input.stepIndex) &&
    input.stepIndex >= coordinatorReviewSteps
  );
}

/** Which review window has closed for the coming model call, if any. */
export type ClosedReviewWindow = "lane" | "lane-static" | "warm" | "coordinator";

export function closedReviewWindow(input: {
  readonly channelKind: string | undefined;
  readonly reviewKind: string | undefined;
  /** The routed role of a child session, when it has one. */
  readonly childRole: string | undefined;
  /** Model calls the turn has already made: the coming call's index. */
  readonly stepIndex: number;
}): ClosedReviewWindow | null {
  if (coordinatorReviewWindowClosed(input)) return "coordinator";
  if (input.childRole === "lane" && reviewLaneProbeWindowClosed(input)) return "lane";
  // A lane reads the evidence in its system prompt: it never has a shell, file
  // or web tool, and keeps read_review_evidence to page entries the bundle lacks.
  if (input.childRole === "lane") return "lane-static";
  // A warm child only replies; every gated tool is denied from its first call.
  if (input.childRole === "warm") return "warm";
  return null;
}

/**
 * Tools that inspect or change the review workspace, or reach new material.
 * Once a window closes, calls to them are denied; the tool list itself never
 * changes, so the cached prompt prefix and the model's reasoning survive.
 *
 * Eve's approval policy cannot reach every tool: `web_search` runs at the
 * provider, and the catalog tools `eve__skill` and `eve__search` are not gated.
 * They stay usable after a window closes; skill loading reads only the review
 * policy, not repository material. A call through `eve__tool` runs the policy
 * of the tool it resolves to, so the window applies to it unchanged.
 */
const inspectionTools: ReadonlySet<string> = new Set([
  "bash",
  "edit_file",
  "glob",
  "grep",
  "read_file",
  "read_review_evidence",
  "retrieve_review_memory",
  "verify_review_head",
  "web_fetch",
  "write_file",
]);

/** Tools no approval policy reaches, as Eve documents them. */
export const ungatedTools: ReadonlySet<string> = new Set([
  "eve__search",
  "eve__skill",
  "web_search",
]);

/** What a lane's static evidence replaces: the repository workspace and the web. */
const laneWorkspaceTools: ReadonlySet<string> = new Set(
  [...inspectionTools].filter((name) => name !== "read_review_evidence"),
);

const closedWindows = {
  warm: {
    denied: new Set([
      ...inspectionTools, "agent", "sleep", "workflow", "publish_review", "review_lane_checkpoint",
      "assemble_review_report", "record_review_revalidation", "review_recovery",
    ]),
    reason: "This child only warms the shared prompt cache.",
    requiredAction: "Reply with the single word OK and call no tool.",
  },
  "lane-static": {
    // A lane delegates nothing: a nested child would have the tools it lacks.
    denied: new Set([...laneWorkspaceTools, "agent", "publish_review"]),
    reason:
      "This lane reviews from the shared evidence in its system prompt and has no shell, file or web-fetch tools, and may not delegate. Do not retry them, and do not use web search.",
    requiredAction:
      "Review from the evidence, write one checkpoint with review_lane_checkpoint, then return the receipt. Request a scout only for a file the evidence lacks.",
  },
  lane: {
    // A lane checkpoints and returns; publishing is the coordinator's.
    denied: new Set([...inspectionTools, "agent", "publish_review"]),
    reason:
      "The deep-review probe window is complete. Do not inspect more material in this fresh context. A fresh continuation receives the next evidence packet when work remains.",
    requiredAction:
      "Call review_lane_checkpoint with operation write, then return the required structured complete or incomplete result.",
  },
  coordinator: {
    // The coordinator still publishes, but delegates and waits no more.
    denied: new Set([...inspectionTools, "agent", "sleep", "workflow"]),
    reason:
      "The coordinator review window is complete. Do not inspect more repository material or delegate more work. If required evidence is incomplete, finish without publishing so the application fails closed.",
    requiredAction:
      "Read complete lane checkpoints, record revalidation when applicable, call assemble_review_report, then call publish_review with an empty object.",
  },
} as const;

/** The denial for a call made after a window closed, or `null` to allow it. */
export function reviewWindowDenial(
  window: ClosedReviewWindow | null,
  toolName: string,
): { readonly type: "denied"; readonly reason: string } | null {
  if (window === null) return null;
  const closed = closedWindows[window];
  if (!closed.denied.has(toolName)) return null;
  return { type: "denied", reason: `${closed.reason} ${closed.requiredAction}` };
}
