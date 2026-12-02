import type { ReviewAxis } from "./axes";
import { writingQualityApplies } from "./axes";

export function isSpecialistAxis(axis: ReviewAxis): boolean {
  return axis === "test-against-spec" || axis === "writing-quality" || axis === "test-health";
}

/** Patch selection narrows delivery, never the manifest or permission to inspect supporting evidence. */
export function specialistEntryScope(axis: ReviewAxis, path: string) {
  if (axis === "test-health") {
    const includePatch = /(?:^|\/)(?:tests?|__tests__|specs?|fixtures?|contracts?|requirements?|specifications?|adr)(?:\/|\.)|\.(?:test|spec)\.|\.(?:mdx?|rst|adoc|feature)$/i.test(path);
    return {
      includePatch,
      obligation: "Assess changed or affected tests as a frozen external contract of visible/public behavior. Establish explicit expectations before inspecting the implementation. Verify meaningful public outcomes, failure sensitivity and refactor tolerance; classify missing or unavailable evidence explicitly.",
      reason: includePatch ? "Potential test or public contract source" : "Implementation/dependency metadata; locate affected consumer-facing tests and explicit contracts without deriving expectations from current code",
    };
  }
  if (axis === "test-against-spec") {
    const includePatch = /\.(?:mdx?|rst|adoc|txt|feature)$/i.test(path) || /(?:^|\/)(?:specifications?|requirements?|decisions?|adr)(?:\/|\.)/i.test(path);
    return {
      includePatch,
      obligation: "Identify explicit requirements affected by this entry. Trace them through the delivered source in the evidence and record passed, failed, unverified or out-of-scope; a requirement that needs execution is unverified. Implementation and test-source patches cannot prove behavior. Follow directly relevant specification sources even when their patch is omitted.",
      reason: includePatch ? "Potential explicit specification source" : "Implementation metadata only; derive expectations from explicit sources and trace the delivered interface in the source",
    };
  }
  if (axis === "writing-quality") {
    const includePatch = writingQualityApplies([path]);
    return {
      includePatch,
      obligation: "Inspect changed authored prose, UI strings and substantive comments for concrete clarity defects. Record its reviewed result or an explicit reason that this entry has no authored prose; inspect directly relevant source when metadata is insufficient.",
      reason: includePatch ? "Potential authored prose, UI strings or comments" : "Binary asset or dependency lock; inspect metadata for an applicable authored-prose surface",
    };
  }
  return null;
}

/**
 * The obligation of every manifest entry a lane's bundle already delivered, for
 * the first attempt's task message. Later packets carry the same obligations
 * entry by entry; the bundle's packet does not, so the message does.
 */
export function specialistEntryObligations(
  axis: ReviewAxis,
  entries: readonly { readonly path: string; readonly status?: string; readonly classification?: readonly string[] }[],
  covered: readonly number[],
  /** Changed files whose head text the bundle omits, by path, with the reason. */
  omitted: readonly { readonly path: string; readonly reason: string }[],
): string {
  const lines: string[] = [];
  let obligation: string | null = null;
  const omittedReason = new Map(omitted.map((entry) => [entry.path, entry.reason]));
  for (const index of covered) {
    const entry = entries[index];
    const scope = entry ? specialistEntryScope(axis, entry.path) : null;
    if (!entry || !scope) continue;
    obligation = scope.obligation;
    // The bundle delivers every covered entry's patch; its head text only when it holds it.
    const head = entry.status === "deleted" ? "the file is deleted at head, so there is no head text"
      : omittedReason.has(entry.path) ? `head text is omitted (${omittedReason.get(entry.path)})`
      : "head text is in the bundle too";
    const reason = entry.classification
      ? `Trusted-base classification: ${entry.classification.join(", ")}`
      : scope.includePatch ? scope.reason : `${scope.reason}`;
    lines.push(entry.classification ? `${index} ${JSON.stringify(entry.path)}: ${reason}` : `${index} ${JSON.stringify(entry.path)}: The patch is in the bundle; ${head}. ${reason}`);
  }
  if (obligation === null) return "";
  return `Entry obligations for the entries the bundle delivers (every entry below carries this obligation: ${obligation})\n${lines.join("\n")}`;
}
