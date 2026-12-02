import type { DynamicContext } from "eve";
import { currentReviewEvidenceIdentity } from "./review-evidence";
import { getReviewEvidenceSandbox } from "./evidence-sandbox";
import type { ReviewEvidenceLedgerIdentity } from "../../src/review/evidence-ledger";
import { readReviewEvidenceLedger } from "../../src/review/evidence-ledger";
import { readLaneBundle } from "../../src/review/lane-bundle";

/**
 * Eve caps one memo result at 1 MB and one evaluation's memos at 4 MB, both as
 * UTF-8 JSON. A part stays well under the first, the whole under the second.
 */
export const laneBundleMemoPartBytes = 800_000;
export const laneBundleMemoTotalBytes = 3_500_000;

const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), "utf8");

/** Splits text into parts whose serialized JSON never exceeds `partBytes`, and rejoins exactly. */
export function splitLaneBundle(text: string, partBytes = laneBundleMemoPartBytes): string[] {
  const parts: string[] = [];
  let current = "";
  let currentBytes = 2;
  // A code point's JSON bytes: escapes and lone surrogates cost more than UTF-8.
  for (const point of text) {
    const bytes = jsonBytes(point) - 2;
    if (currentBytes + bytes > partBytes) {
      parts.push(current);
      current = "";
      currentBytes = 2;
    }
    current += point;
    currentBytes += bytes;
  }
  if (current.length > 0) parts.push(current);
  const total = parts.reduce((sum, part) => sum + jsonBytes(part), 0);
  if (total > laneBundleMemoTotalBytes) throw new Error("The lane evidence bundle does not fit Eve's per-evaluation memo limit");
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
 * review. Every lane and warm child of one review reads the same bytes, so they
 * share one cached prompt prefix. A child session reads the bundle from the
 * sandbox once, on its first evaluation, and keeps it in the session's memo.
 */
export async function sharedLaneEvidence(ctx: Pick<DynamicContext, "session" | "memo" | "getSandbox">): Promise<string | null> {
  const identity = reviewIdentity(ctx);
  if (!identity) return null;
  let loaded: Promise<string[]> | undefined;
  const load = () => loaded ??= (async () => {
    const sandbox = await getReviewEvidenceSandbox(ctx);
    return splitLaneBundle((await readLaneBundle(sandbox, await readReviewEvidenceLedger(sandbox, identity))).text);
  })();
  const count = await ctx.memo(["lane-bundle", "parts", identity], async () => (await load()).length);
  const parts = await Promise.all(
    Array.from({ length: count }, (_, index) => ctx.memo(["lane-bundle", index, identity], async () => (await load())[index] ?? "")),
  );
  return parts.join("");
}
