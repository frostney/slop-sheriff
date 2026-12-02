import type { DynamicContext } from "eve";
import type { SessionContext } from "eve/context";
import { authenticatedEvidenceSandbox } from "../../src/review/authenticated-evidence";
import { environment } from "../sandbox";

export async function getReviewEvidenceSandbox(ctx: Pick<SessionContext, "session" | "getSandbox"> | Pick<DynamicContext, "session" | "getSandbox">) {
  return authenticatedEvidenceSandbox(
    // The Vercel handle also carries setNetworkPolicy, which the checkout needs.
    await ctx.getSandbox(environment),
    ctx.session.parent?.rootSessionId ?? ctx.session.id,
    process.env.KNOWN_GOOD_REVIEW_EVIDENCE_KEY,
  );
}
