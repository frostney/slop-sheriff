import type { DynamicContext } from "eve";
import { currentReviewEvidenceIdentity } from "./review-evidence";
import { getReviewEvidenceSandbox } from "./evidence-sandbox";
import type { ReviewEvidenceLedgerIdentity } from "../../src/review/evidence-ledger";
import { readReviewEvidenceLedger } from "../../src/review/evidence-ledger";
import { readLaneBundle } from "../../src/review/lane-bundle";

/** Eve keeps at most 1 MB of JSON for one memo result, so a bundle is saved in parts. */
export const laneBundleMemoCharacters = 250_000;

export function splitLaneBundle(text: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length; start += laneBundleMemoCharacters) {
    parts.push(text.slice(start, start + laneBundleMemoCharacters));
  }
  return parts;
}

function reviewIdentity(ctx: Pick<DynamicContext, "session">): ReviewEvidenceLedgerIdentity | null {
  // A session without a trusted full or delta review has no prepared evidence.
  try {
    return currentReviewEvidenceIdentity(ctx.session.auth.current);
  } catch {
    return null;
  }
}

/**
 * The shared lane evidence bundle, or `null` outside a prepared full or delta
 * review. Every child of one review reads the same bytes, so the children share
 * one cached prompt prefix. The bundle is read from the sandbox once per ledger
 * identity and saved in the session's memo.
 */
export async function sharedLaneEvidence(ctx: Pick<DynamicContext, "session" | "memo" | "getSandbox">): Promise<string | null> {
  const identity = reviewIdentity(ctx);
  if (!identity) return null;
  const read = async () => {
    const sandbox = await getReviewEvidenceSandbox(ctx);
    return (await readLaneBundle(sandbox, await readReviewEvidenceLedger(sandbox, identity))).text;
  };
  const count = await ctx.memo(["lane-bundle", "parts", identity], async () => splitLaneBundle(await read()).length);
  const parts = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      ctx.memo(["lane-bundle", index, identity], async () => splitLaneBundle(await read())[index] ?? ""),
    ),
  );
  return parts.join("");
}
