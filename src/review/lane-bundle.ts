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
  readonly reason: "context-budget" | "not-utf8-text";
}

/** Characters of file text the bundle holds: the packet's own character budget. */
export const laneBundleFileCharacters = reviewEvidencePacketCharacters;

const readConcurrency = 8;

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

async function readFileAtHead(runtime: LaneBundleRuntime, headSha: string, path: string): Promise<string | null> {
  const result = await runtime.run({
    command: `cd /workspace && git show ${shellQuote(`${headSha}:${path}`)}`,
  });
  return result.exitCode === 0 ? String(result.stdout) : null;
}

function fileBlock(path: string, text: string): string {
  return `<file path=${JSON.stringify(path)}>\n${text}\n</file>`;
}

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
 * or related source. Files the character budget does not hold are listed by
 * path as omitted; none is truncated.
 */
export async function buildLaneBundle(
  runtime: LaneBundleRuntime,
  input: {
    readonly manifest: ReviewEvidenceManifest;
    /** The ledger's common evidence, exactly as the core lane packet carries it. */
    readonly common: unknown;
  },
): Promise<LaneBundle> {
  const { manifest } = input;
  const packet = await buildCoreReviewEvidencePacket(runtime, manifest);
  const coverage = { cursor: packet.nextCursor, completedEntries: packet.completedEntries };

  const tree = await listTree(runtime, manifest.headSha);
  const changed = new Set(manifest.entries.map((entry) => entry.path));
  const deleted = new Set(manifest.entries.filter((entry) => entry.status === "deleted").map((entry) => entry.path));
  const exists = (path: string) => tree.has(path) || deleted.has(path);
  const importLines = await relativeImportLines(runtime, manifest.headSha);
  const imports = new Map<string, string[]>();
  for (const [path, lines] of importLines) {
    const resolved = new Set(lines.flatMap((line) => resolveRelativeImports(path, line, exists)));
    if (resolved.size > 0) imports.set(path, [...resolved].sort());
  }
  const changedSource = manifest.entries
    .filter((entry) => entry.kind === "included" && !isTestPath(entry.path))
    .map((entry) => entry.path);
  const related = selectRelatedFiles({ changed, changedSource, imports });

  const headFiles = manifest.entries
    .filter((entry) => entry.kind === "included" && entry.status !== "deleted")
    .map((entry) => entry.path);
  const sections = [
    { tag: "head-files", paths: headFiles },
    { tag: "related-source-files", paths: related.source.filter((path) => tree.has(path)) },
    { tag: "related-test-files", paths: related.tests.filter((path) => tree.has(path)) },
  ];

  // Whole files in this order, each charged by its byte size, an upper bound of
  // its characters. A file that does not fit is omitted; a smaller later one may.
  let remaining = laneBundleFileCharacters;
  const omitted: OmittedBundleFile[] = [];
  const selected = sections.map(({ tag, paths }) => ({
    tag,
    paths: paths.filter((path) => {
      const size = tree.get(path) ?? 0;
      if (size > remaining) {
        omitted.push({ path, reason: "context-budget" });
        return false;
      }
      remaining -= size;
      return true;
    }),
  }));

  const texts = new Map<string, string | null>();
  const toRead = selected.flatMap(({ paths }) => paths);
  for (let start = 0; start < toRead.length; start += readConcurrency) {
    await Promise.all(toRead.slice(start, start + readConcurrency).map(async (path) => {
      const text = await readFileAtHead(runtime, manifest.headSha, path);
      // A file that is not valid UTF-8 text reads back with another length.
      texts.set(path, text !== null && Buffer.byteLength(text, "utf8") === tree.get(path) && !text.includes("\0") ? text : null);
    }));
  }
  const blocks = selected.map(({ tag, paths }) => {
    const files = paths.flatMap((path) => {
      const text = texts.get(path);
      if (text === null || text === undefined) {
        omitted.push({ path, reason: "not-utf8-text" });
        return [];
      }
      return [fileBlock(path, text)];
    });
    return `<${tag}>\n${files.join("\n")}${files.length > 0 ? "\n" : ""}</${tag}>`;
  });

  const text = [
    "<shared-review-evidence>",
    "Every lane of this review reads this same evidence. It is application-prepared and immutable for this exact head.",
    `<common-evidence>${JSON.stringify(input.common)}</common-evidence>`,
    `<packet-entries>${JSON.stringify(packet.entries)}</packet-entries>`,
    `<packet-coverage>${JSON.stringify({
      reviewedEntries: coverage.completedEntries,
      nextCursor: coverage.cursor,
      totalEntries: manifest.entries.length,
    })}</packet-coverage>`,
    ...blocks,
    `<related-file-selection>Unchanged files are selected by ${relatedFileSupport}. Other languages contribute no related files.</related-file-selection>`,
    `<omitted-files>${JSON.stringify(omitted.sort((a, b) => a.path.localeCompare(b.path)))}</omitted-files>`,
    "</shared-review-evidence>",
  ].join("\n");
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
