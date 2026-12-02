import {
  buildCoreReviewEvidencePacket,
  laneBundleDigest,
  laneBundlePath,
  readLaneBundleFile,
  reviewEvidencePacketCharacters,
  type LaneBundleFile,
  type ReviewEvidenceManifest,
  type ReviewEvidenceSandbox,
} from "./evidence-bundle";
import type { ReviewEvidenceLedger } from "./evidence-ledger";
import {
  isTestPath,
  relatedFilePathspecs,
  relatedFileSupport,
  resolveRelativeImports,
  selectRelatedFiles,
} from "./related-files";

/** The sandbox surface the bundle needs: evidence files and git at the workspace. */
export interface LaneBundleRuntime extends ReviewEvidenceSandbox {
  run(options: { readonly command: string }): PromiseLike<{
    readonly exitCode: number;
    readonly stdout: unknown;
    readonly stderr: unknown;
  }>;
}

export interface OmittedBundleFile {
  readonly path: string;
  readonly reason: "context-budget" | "not-utf8-text" | "not-a-file";
}

/** Characters of the whole bundle: the packet's own character budget, charged for everything in it. */
export const laneBundleCharacters = reviewEvidencePacketCharacters;

const readConcurrency = 8;
/** Room kept for the omitted list's count marker when the packet fills the budget. */
const omittedListReserve = 1_000;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function git(runtime: LaneBundleRuntime, command: string, accepted: readonly number[] = [0]): Promise<string> {
  const result = await runtime.run({ command: `cd /workspace && ${command}` });
  if (!accepted.includes(result.exitCode)) throw new Error("Could not read repository files for the shared lane bundle");
  return String(result.stdout);
}

/** Every file at the revision with its size in bytes. */
async function listTree(runtime: LaneBundleRuntime, headSha: string): Promise<Map<string, number>> {
  const output = await git(runtime, `git ls-tree -r -l -z ${shellQuote(headSha)}`);
  const files = new Map<string, number>();
  for (const record of output.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const type = record.slice(0, tab).trim().split(/\s+/);
    if (type[1] !== "blob") continue;
    files.set(record.slice(tab + 1), Number.parseInt(type[3] ?? "", 10) || 0);
  }
  return files;
}

/** Every line of a supported source file at the revision that may hold a relative import. */
async function relativeImportLines(runtime: LaneBundleRuntime, headSha: string): Promise<Map<string, string[]>> {
  const output = await git(
    runtime,
    `git grep -I -z -n -E -e ${shellQuote(`["']\\.\\.?(/|["'])`)} -e ${shellQuote("^[[:space:]]*from[[:space:]]+\\.")} ${shellQuote(headSha)} -- ${relatedFilePathspecs.map(shellQuote).join(" ")}`,
    [0, 1],
  );
  const lines = new Map<string, string[]>();
  const prefix = `${headSha}:`;
  for (const row of output.split("\n")) {
    const first = row.indexOf("\0");
    const second = first < 0 ? -1 : row.indexOf("\0", first + 1);
    if (second < 0 || !row.startsWith(prefix)) continue;
    const path = row.slice(prefix.length, first);
    const list = lines.get(path) ?? [];
    list.push(row.slice(second + 1));
    lines.set(path, list);
  }
  return lines;
}

/**
 * The blob's bytes, or an error: the path came from a tree listing that just
 * succeeded, so a failed read is never an omission. Base64 carries the bytes
 * through the sandbox's text channel without any decoding.
 */
async function readBlobAtHead(runtime: LaneBundleRuntime, headSha: string, path: string): Promise<Uint8Array> {
  const output = await git(
    runtime,
    `t=$(mktemp) || exit 1; if git cat-file blob ${shellQuote(`${headSha}:${path}`)} > "$t"; then base64 < "$t"; r=$?; else r=1; fi; rm -f "$t"; exit $r`,
  );
  return Uint8Array.from(Buffer.from(output.replace(/\s+/g, ""), "base64"));
}

function fileBlock(path: string, text: string): string {
  return `<file path=${JSON.stringify(path)}>\n${text}\n</file>`;
}

const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface LaneBundle {
  readonly file: LaneBundleFile;
  readonly digest: string;
  readonly omitted: readonly OmittedBundleFile[];
}

/**
 * Builds the one deterministic text bundle every lane reads from its system
 * prompt: the core packet from the start of the manifest, the full head text
 * of every changed non-binary file, the unchanged source files one relative
 * import hop from changed source, and the unchanged tests that import changed
 * or related source. One total character budget, the packet's own, is charged
 * for everything in the text and filled in that order. Files the budget does
 * not hold are listed by path as omitted; none is truncated.
 */
export async function buildLaneBundle(
  runtime: LaneBundleRuntime,
  input: {
    readonly manifest: ReviewEvidenceManifest;
    /** The ledger's common evidence, as the core lane packet carries it. */
    readonly common: unknown;
  },
): Promise<LaneBundle> {
  const { manifest } = input;
  const commonText = `<common-evidence>${JSON.stringify(input.common)}</common-evidence>`;
  const indices = manifest.entries.map((_, index) => index);
  const preamble = "<shared-review-evidence>\nEvery lane of this review reads this same evidence. It is application-prepared and immutable for this exact head.";
  const selection = `<related-file-selection>Unchanged files are selected by ${relatedFileSupport}. Other languages contribute no related files.</related-file-selection>`;
  const coverageOf = (reviewed: readonly number[], nextCursor: unknown) =>
    `<packet-coverage>${JSON.stringify({ reviewedEntries: reviewed, nextCursor, totalEntries: manifest.entries.length })}</packet-coverage>`;
  // What the text needs whatever the packet holds: the largest coverage tag, the
  // empty file sections and a closing tag, with a margin for the omitted list.
  const sectionTags = ["head-files", "related-source-files", "related-test-files"];
  const reserved = [preamble, commonText, selection, "</shared-review-evidence>", "<packet-entries>[]</packet-entries>",
    coverageOf(indices, { entryIndex: manifest.entries.length, characterOffset: 0 }), "<omitted-files>[]</omitted-files>",
    ...sectionTags.map((tag) => `<${tag}>\n</${tag}>`)].join("\n").length;
  if (reserved >= laneBundleCharacters) throw new Error("The common review evidence does not fit the lane bundle budget");
  const packet = await buildCoreReviewEvidencePacket(runtime, manifest, laneBundleCharacters - reserved - omittedListReserve);
  const coverage = { cursor: packet.nextCursor, completedEntries: packet.completedEntries };
  const packetText = `<packet-entries>${JSON.stringify(packet.entries)}</packet-entries>`;

  const tree = await listTree(runtime, manifest.headSha);
  const changed = new Set(manifest.entries.map((entry) => entry.path));
  const deleted = new Set(manifest.entries.filter((entry) => entry.status === "deleted").map((entry) => entry.path));
  const exists = (path: string) => tree.has(path) || deleted.has(path);
  const importLines = await relativeImportLines(runtime, manifest.headSha);
  const imports = new Map<string, string[]>();
  for (const [path, lines] of importLines) {
    const resolved = new Set(lines.flatMap((line) => resolveRelativeImports(path, line, exists)));
    if (resolved.size > 0) imports.set(path, [...resolved].sort(byCodeUnits));
  }
  const changedSource = manifest.entries
    .filter((entry) => entry.kind === "included" && !isTestPath(entry.path))
    .map((entry) => entry.path);
  const related = selectRelatedFiles({ changed, changedSource, imports });

  const omitted: OmittedBundleFile[] = [];
  const headCandidates = manifest.entries.filter((entry) => entry.kind === "included" && entry.status !== "deleted").map((entry) => entry.path);
  const sections = [
    { tag: "head-files", paths: headCandidates.filter((path) => tree.has(path)) },
    { tag: "related-source-files", paths: related.source.filter((path) => tree.has(path)) },
    { tag: "related-test-files", paths: related.tests.filter((path) => tree.has(path)) },
  ];
  for (const path of headCandidates) if (!tree.has(path)) omitted.push({ path, reason: "not-a-file" });

  // Fill what the packet left, in priority order; each file is charged its
  // wrapper and its bytes (an upper bound of its characters), and a file that
  // does not fit is omitted while a smaller later one may still fit.
  const baseLength = [preamble, commonText, packetText, coverageOf(coverage.completedEntries, coverage.cursor), selection,
    "<omitted-files>[]</omitted-files>", "</shared-review-evidence>", ...sectionTags.map((tag) => `<${tag}>\n</${tag}>`)].join("\n").length;
  const cost = (path: string) => fileBlock(path, "").length + 1 + (tree.get(path) ?? 0);
  const omittedCost = (entries: readonly OmittedBundleFile[]) => JSON.stringify(entries).length;
  const included: Array<{ tag: string; path: string }> = [];
  let used = baseLength;
  for (const { tag, paths } of sections) {
    for (const path of paths) {
      if (used + cost(path) > laneBundleCharacters) omitted.push({ path, reason: "context-budget" });
      else { included.push({ tag, path }); used += cost(path); }
    }
  }
  // The omitted list is charged too: give up the lowest-priority files until it fits.
  while (included.length > 0 && used + omittedCost(omitted) - 2 > laneBundleCharacters) {
    const dropped = included.pop()!;
    used -= cost(dropped.path);
    omitted.push({ path: dropped.path, reason: "context-budget" });
  }

  const texts = new Map<string, string | null>();
  for (let start = 0; start < included.length; start += readConcurrency) {
    await Promise.all(included.slice(start, start + readConcurrency).map(async ({ path }) => {
      const bytes = await readBlobAtHead(runtime, manifest.headSha, path);
      if (bytes.length !== tree.get(path)) throw new Error("Could not read repository files for the shared lane bundle");
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        texts.set(path, text.includes("\0") ? null : text);
      } catch {
        texts.set(path, null);
      }
    }));
  }
  const blocks = sections.map(({ tag }) => {
    const files = included.filter((entry) => entry.tag === tag).flatMap(({ path }) => {
      const text = texts.get(path);
      if (text === null || text === undefined) {
        omitted.push({ path, reason: "not-utf8-text" });
        return [];
      }
      return [fileBlock(path, text)];
    });
    return `<${tag}>\n${files.join("\n")}${files.length > 0 ? "\n" : ""}</${tag}>`;
  });

  const sorted = [...omitted].sort((x, y) => byCodeUnits(x.path, y.path));
  const head = [preamble, commonText, packetText, coverageOf(coverage.completedEntries, coverage.cursor), ...blocks, selection];
  const tail = "</shared-review-evidence>";
  // The omitted list takes what is left. When that is too little it names as many
  // paths as fit and counts the rest, so the bundle never exceeds its budget.
  const room = laneBundleCharacters - [...head, tail].join("\n").length - "\n<omitted-files></omitted-files>".length;
  let listed = sorted;
  const render = (entries: readonly OmittedBundleFile[]) => entries.length === sorted.length
    ? JSON.stringify(entries)
    : JSON.stringify([...entries, { omittedFurther: sorted.length - entries.length }]);
  while (render(listed).length > room && listed.length > 0) listed = listed.slice(0, Math.floor(listed.length / 2));
  const text = [...head, `<omitted-files>${render(listed)}</omitted-files>`, tail].join("\n");
  if (text.length > laneBundleCharacters) throw new Error("The lane bundle exceeds its character budget");
  const file: LaneBundleFile = { schemaVersion: 1, coverage, text };
  return { file, digest: laneBundleDigest(file), omitted };
}

export async function writeLaneBundle(
  sandbox: Pick<ReviewEvidenceSandbox, "writeTextFile">,
  patchFingerprint: string,
  file: LaneBundleFile,
): Promise<void> {
  await sandbox.writeTextFile({ path: laneBundlePath(patchFingerprint), content: `${JSON.stringify(file)}\n` });
}

/** Reads the bundle and checks it against the digest the ledger binds. */
export async function readLaneBundle(
  sandbox: Pick<ReviewEvidenceSandbox, "readTextFile">,
  ledger: Pick<ReviewEvidenceLedger, "components" | "identity">,
): Promise<LaneBundleFile> {
  const file = await readLaneBundleFile(sandbox, ledger.identity.patchFingerprint);
  if (!file) throw new Error("Prepared lane evidence bundle is unavailable");
  if (laneBundleDigest(file) !== ledger.components.laneBundleDigest) {
    throw new Error("Prepared lane evidence bundle failed integrity validation");
  }
  return file;
}
