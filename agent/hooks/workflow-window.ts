import { defineHook } from "eve/hooks";
import { reviewContextAttributes } from "../../src/github/trusted-context";
import { assertReviewWorkflowWindow } from "../../src/review/probe-window";
import { z } from "zod";

// Eve's dynamic ordinary tools cannot replace a deferred tool definition
// (`workflow`, `agent`, `sleep`), so the closed coordinator window cannot block
// them in lane-probe-window.ts. Reject their requests at the normal root hook
// boundary before durable dispatch instead.
export const deferredWindowTools: ReadonlySet<string> = new Set(["agent", "sleep", "workflow"]);

export default defineHook({ events: {
  "actions.requested"(event, ctx) {
    if (!event.data.actions.some((action) => "toolName" in action && deferredWindowTools.has(action.toolName))) return;
    const raw = ctx.session.auth.current?.attributes[reviewContextAttributes.plan];
    const plan = typeof raw === "string" ? z.object({ kind: z.string() }).parse(JSON.parse(raw)) : null;
    assertReviewWorkflowWindow({ channelKind: ctx.channel.kind, reviewKind: plan?.kind, stepIndex: event.data.stepIndex });
  },
} });
