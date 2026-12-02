import { laneBundleDigest, type LaneBundleFile, type ReviewEvidenceManifest } from "../src/review/evidence-bundle";
import { writeLaneBundle } from "../src/review/lane-bundle";

/** Writes a bundle that delivers every manifest entry and returns its ledger digest. */
export async function writeFixtureLaneBundle(
  runtime: { writeTextFile(options: { path: string; content: string }): PromiseLike<void> },
  manifest: ReviewEvidenceManifest,
  text = "<shared-review-evidence>fixture</shared-review-evidence>",
): Promise<string> {
  const file: LaneBundleFile = {
    schemaVersion: 1,
    coverage: { cursor: null, completedEntries: manifest.entries.map((_, index) => index) },
    omitted: [],
    text,
  };
  await writeLaneBundle(runtime, manifest.patchFingerprint, file);
  return laneBundleDigest(file);
}
