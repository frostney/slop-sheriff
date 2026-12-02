import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  laneBundleDigest,
  readNextReviewEvidencePacket,
  readReviewEvidenceProgress,
  reviewEvidenceManifestSchema,
  writeIncludedReviewEvidence,
  type ReviewEvidenceManifest,
} from "../src/review/evidence-bundle";
import { buildLaneBundle, laneBundleCharacters, readLaneBundle, writeLaneBundle, type LaneBundleRuntime } from "../src/review/lane-bundle";
import { validateLaneCheckpointEvidenceProgress } from "../src/review/lane-checkpoint";
import { isTestPath, resolveRelativeImports, selectRelatedFiles } from "../src/review/related-files";
import { checkpointContent } from "./fixtures/eve-runtime-smoke/agent/lib/orchestration";

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(`Git fixture failed: ${stderr}`);
  return stdout.trim();
}

const fingerprint = "e".repeat(64);

/** A repository whose head changes src/core.ts, a test and a Python module. */
async function fixture(extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "kgr-bundle-"));
  const files: Record<string, string> = {
    "src/core.ts": 'import { helper } from "./helper";\nimport "./side.js";\nexport const core = helper();\n',
    "src/helper.ts": "export const helper = () => 1;\n",
    "src/side.ts": "export const side = 1;\n",
    "src/caller.ts": 'import { core } from "./core";\nexport const caller = core;\n',
    "src/caller-index/index.ts": 'export { core } from "../core";\n',
    "src/unrelated.ts": "export const unrelated = 2;\n",
    "src/unrelated-caller.ts": 'import { unrelated } from "./unrelated";\nexport const x = unrelated;\n',
    "tests/core.test.ts": 'import { core } from "../src/core";\nexport const t = core;\n',
    "tests/caller.test.ts": 'import { caller } from "../src/caller";\nexport const t = caller;\n',
    "tests/unrelated.test.ts": 'import { unrelated } from "../src/unrelated";\nexport const t = unrelated;\n',
    "py/pkg/main.py": "from .util import value\nfrom . import extra\nprint(value)\n",
    "py/pkg/util.py": "value = 1\n",
    "py/pkg/extra.py": "extra = 1\n",
    "py/pkg/other.py": "from .main import value\n",
    "docs/readme.md": "# Docs\n",
    "src/banner.bin": "\0\u0001",
    ...extra,
  };
  const write = async (dir: string, content: Record<string, string>) => {
    for (const [path, text] of Object.entries(content)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
  };
  await git(root, "init", "--quiet");
  await git(root, "config", "user.email", "fixture@example.test");
  await git(root, "config", "user.name", "Fixture");
  await write(root, files);
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "base");
  const baseSha = await git(root, "rev-parse", "HEAD");
  const changed: Record<string, string> = {
    "src/core.ts": `${files["src/core.ts"]}export const more = 2;\n`,
    "tests/core.test.ts": `${files["tests/core.test.ts"]}export const changedTest = 1;\n`,
    "py/pkg/main.py": `${files["py/pkg/main.py"]}print(extra)\n`,
    "src/banner.bin": "\0\u0002",
  };
  await write(root, changed);
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "head");
  const headSha = await git(root, "rev-parse", "HEAD");
  const store = new Map<string, string>();
  const runtime: LaneBundleRuntime = {
    async readTextFile({ path }) { return store.get(path) ?? null; },
    async writeTextFile({ path, content }) { store.set(path, content); },
    async removePath() {},
    async run({ command }) {
      const child = Bun.spawn(["sh", "-c", command.replaceAll("/workspace", root)], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr, exitCode };
    },
  };
  const entries: ReviewEvidenceManifest["entries"] = [];
  for (const path of Object.keys(changed)) {
    const patch = await git(root, "diff", "--full-index", baseSha, headSha, "--", path);
    entries.push(path === "src/banner.bin"
      ? { kind: "excluded", path, status: "modified", classification: ["binary"], addedLines: 0, deletedLines: 0, patchCharacters: patch.length, patchTokens: 1, patchSha256: "0".repeat(64) }
      : await writeIncludedReviewEvidence(runtime, { patchFingerprint: fingerprint, path, patch: `${patch}\n`, patchTokens: 1, status: "modified" }));
  }
  const manifest = reviewEvidenceManifestSchema.parse({ schemaVersion: 1, baseSha, headSha, patchFingerprint: fingerprint, entries });
  return { root, runtime: Object.assign(runtime, { root }), manifest, store, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const common = { commonWork: "w", gaps: [] };
const sectionPaths = (text: string, tag: string) => {
  const body = text.slice(text.indexOf(`<${tag}>`), text.indexOf(`</${tag}>`));
  return [...body.matchAll(/<file path="([^"]+)">/g)].map((match) => match[1]);
};

describe("shared lane bundle", () => {
  test("is deterministic and holds the packet, changed head files, related source and related tests", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const first = await buildLaneBundle(runtime, { manifest, common });
      const again = await buildLaneBundle(runtime, { manifest, common });
      expect(again.file).toEqual(first.file);
      expect(again.digest).toBe(first.digest);
      expect(first.digest).toBe(laneBundleDigest(first.file));
      const text = first.file.text;
      expect(text).toContain('<common-evidence>{"commonWork":"w","gaps":[]}</common-evidence>');
      expect(text).toContain("<packet-entries>");
      expect(text).toContain("+export const more = 2;");
      // Changed non-binary files at head, whole.
      expect(sectionPaths(text, "head-files")).toEqual(["src/core.ts", "tests/core.test.ts", "py/pkg/main.py"]);
      expect(text).toContain('export const core = helper();\nexport const more = 2;');
      // One import hop from changed source, both ways; `./side.js` resolves to side.ts.
      expect(sectionPaths(text, "related-source-files")).toEqual(["py/pkg/extra.py", "py/pkg/other.py", "py/pkg/util.py", "src/caller-index/index.ts", "src/caller.ts", "src/helper.ts", "src/side.ts"]);
      // Unchanged tests importing changed or related source; never an unrelated one.
      expect(sectionPaths(text, "related-test-files")).toEqual(["tests/caller.test.ts"]);
      expect(text).not.toContain("unrelated");
      expect(text).not.toContain("banner.bin\">");
      expect(first.omitted).toEqual([]);
      expect(first.file.coverage).toEqual({ cursor: null, completedEntries: [0, 1, 2, 3] });
    } finally { await cleanup(); }
  });

  test("lists files beyond the context budget by path and never truncates one", async () => {
    const huge = `export const huge = "${"x".repeat(laneBundleCharacters)}";\n`;
    const { runtime, manifest, cleanup } = await fixture({
      "src/huge.ts": huge,
      "src/zlast.ts": "export const last = 1;\n",
      "src/core.ts": 'import { helper } from "./helper";\nimport { huge } from "./huge";\nimport { last } from "./zlast";\nexport const core = helper() + huge + last;\n',
    });
    try {
      const bundle = await buildLaneBundle(runtime, { manifest, common });
      expect(bundle.omitted).toEqual([{ path: "src/huge.ts", reason: "context-budget" }]);
      expect(bundle.file.text).toContain('<omitted-files>[{"path":"src/huge.ts","reason":"context-budget"}]</omitted-files>');
      expect(bundle.file.text).not.toContain("xxxxxxxxxx");
      // Smaller later files still fit.
      expect(sectionPaths(bundle.file.text, "related-source-files")).toEqual(expect.arrayContaining(["src/helper.ts", "src/zlast.ts"]));
    } finally { await cleanup(); }
  });

  test("the ledger binds its digest and a changed bundle fails validation", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const bundle = await buildLaneBundle(runtime, { manifest, common });
      await writeLaneBundle(runtime, fingerprint, bundle.file);
      const ledger = { identity: { patchFingerprint: fingerprint }, components: { laneBundleDigest: bundle.digest } } as Parameters<typeof readLaneBundle>[1];
      expect(await readLaneBundle(runtime, ledger)).toEqual(bundle.file);
      await writeLaneBundle(runtime, fingerprint, { ...bundle.file, text: `${bundle.file.text}\ntampered` });
      await expect(readLaneBundle(runtime, ledger)).rejects.toThrow("integrity");
    } finally { await cleanup(); }
  });

  test("attempt zero's delivered entries are the bundle's covered entries; packets continue from there", async () => {
    // A changed file larger than the packet budget leaves entries beyond the bundle.
    const big = Array.from({ length: 6000 }, (_, index) => `export const line${index} = "${"y".repeat(100)}";`).join("\n");
    const { runtime, manifest, cleanup } = await fixture();
    try {
      // Rebuild the manifest with a huge patch for the first entry.
      const patch = `+${big}\n`;
      const first = await writeIncludedReviewEvidence(runtime, { patchFingerprint: fingerprint, path: "src/core.ts", patch, patchTokens: 1, status: "modified" });
      const entries = [first, ...manifest.entries.slice(1)];
      const large = reviewEvidenceManifestSchema.parse({ ...manifest, entries });
      const bundle = await buildLaneBundle(runtime, { manifest: large, common });
      expect(bundle.file.coverage.cursor).not.toBeNull();
      expect(bundle.file.coverage.completedEntries).toEqual([]);
      expect(bundle.file.text).toContain(`"nextCursor":{"entryIndex":0,`);
      await writeLaneBundle(runtime, fingerprint, bundle.file);
      expect(await readReviewEvidenceProgress(runtime, large, "engineering-quality")).toEqual(bundle.file.coverage);
      // The lane writes what the application delivered, not what its session read.
      const content = { ...checkpointContent("engineering-quality", true), reviewedEntries: [], remainingEntries: [0, 1, 2, 3] };
      expect(() => validateLaneCheckpointEvidenceProgress(content, bundle.file.coverage)).not.toThrow();
      const next = await readNextReviewEvidencePacket(runtime, large, "engineering-quality", "lane-session", 0);
      expect(next.entries[0]?.characterOffset).toBe(bundle.file.coverage.cursor?.characterOffset);
      expect(next.entries[0]?.content?.startsWith("+")).toBe(false);
    } finally { await cleanup(); }
  });

  test("a first packet read whose recorded progress differs from the bundle's is rejected", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const bundle = await buildLaneBundle(runtime, { manifest, common });
      await writeLaneBundle(runtime, fingerprint, bundle.file);
      // Progress that no packet receipt backs, as a forged or stale file would be.
      await runtime.writeTextFile({
        path: `/tmp/known-good-review/evidence/${fingerprint}/progress/engineering-quality.json`,
        content: `${JSON.stringify({ cursor: { entryIndex: 2, characterOffset: 0 }, completedEntries: [0, 1] })}\n`,
      });
      await expect(readNextReviewEvidencePacket(runtime, manifest, "engineering-quality", "lane-session", 0)).rejects.toThrow("checkpoint-bound receipt");
    } finally { await cleanup(); }
  });

  test("a bundle that covers every entry leaves nothing to page and completes without a packet read", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const bundle = await buildLaneBundle(runtime, { manifest, common });
      await writeLaneBundle(runtime, fingerprint, bundle.file);
      const progress = await readReviewEvidenceProgress(runtime, manifest, "test-health");
      expect(progress).toEqual({ cursor: null, completedEntries: [0, 1, 2, 3] });
      const complete = { ...checkpointContent("test-health"), reviewedEntries: [0, 1, 2, 3], remainingEntries: [] };
      expect(() => validateLaneCheckpointEvidenceProgress(complete, progress)).not.toThrow();
      const packet = await readNextReviewEvidencePacket(runtime, manifest, "test-health", "lane-session", 0);
      expect(packet.entries).toEqual([]);
      expect(packet.nextCursor).toBeNull();
    } finally { await cleanup(); }
  });
});

describe("bundle budget and fail-closed reads", () => {
  test("one total budget is charged for everything: packet, common evidence, wrappers and the omitted list", async () => {
    const many = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`src/related/module-with-a-long-name-${index}.ts`, `export const value${index} = ${index};\n${"z".repeat(2_000)}\n`]));
    const imports = Object.keys(many).map((path, index) => `import { value${index} } from "./${path.slice(4)}";`).join("\n");
    const { runtime, manifest, cleanup } = await fixture({ ...many, "src/core.ts": `${imports}\nexport const core = 1;\n` });
    try {
      const bigCommon = { commonWork: "w".repeat(150_000) };
      const bundle = await buildLaneBundle(runtime, { manifest, common: bigCommon });
      expect(bundle.file.text.length).toBeLessThanOrEqual(laneBundleCharacters);
      expect(bundle.omitted.length).toBeGreaterThan(0);
      expect(bundle.omitted.every((entry) => entry.reason === "context-budget")).toBe(true);
      const listed = JSON.parse(bundle.file.text.match(/<omitted-files>(.*)<\/omitted-files>/)![1]!) as { path: string }[];
      expect(listed.map((entry) => entry.path)).toEqual(bundle.omitted.map((entry) => entry.path).sort());
      // An oversized file is omitted, and a smaller later one may still fit (see the budget test above).
      await expect(buildLaneBundle(runtime, { manifest, common: { commonWork: "w".repeat(laneBundleCharacters) } })).rejects.toThrow("does not fit");
    } finally { await cleanup(); }
  });

  test("a failed git read fails preparation instead of omitting the file", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const failing: LaneBundleRuntime = { ...runtime, run: async (options) => options.command.includes("cat-file blob") ? { exitCode: 1, stdout: "", stderr: "boom" } : runtime.run(options) };
      await expect(buildLaneBundle(failing, { manifest, common })).rejects.toThrow("Could not read repository files");
    } finally { await cleanup(); }
  });

  test.each([
    ["the tree listing fails", "ls-tree"],
    ["the import search fails", "git grep"],
  ])("fails preparation when %s", async (_name, marker) => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const failing: LaneBundleRuntime = { ...runtime, run: async (options) => options.command.includes(marker) ? { exitCode: 128, stdout: "", stderr: "fatal" } : runtime.run(options) };
      await expect(buildLaneBundle(failing, { manifest, common })).rejects.toThrow("Could not read repository files");
    } finally { await cleanup(); }
  });

  test("a blob whose bytes differ in length from the tree listing fails preparation", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const short: LaneBundleRuntime = { ...runtime, run: async (options) => options.command.includes("cat-file blob") ? { exitCode: 0, stdout: Buffer.from("x").toString("base64"), stderr: "" } : runtime.run(options) };
      await expect(buildLaneBundle(short, { manifest, common })).rejects.toThrow("Could not read repository files");
    } finally { await cleanup(); }
  });

  test("a changed symlink is not a file: it is omitted as such and its target text never enters the bundle", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      await Bun.spawn(["ln", "-s", "../target-secret-path", join(runtime.root, "src/link.ts")]).exited;
      await git(runtime.root, "add", ".");
      await git(runtime.root, "commit", "--quiet", "-m", "link");
      const head = await git(runtime.root, "rev-parse", "HEAD");
      const entry = await writeIncludedReviewEvidence(runtime, { patchFingerprint: fingerprint, path: "src/link.ts", patch: "+link\n", patchTokens: 1, status: "added" });
      const bundle = await buildLaneBundle(runtime, { manifest: { ...manifest, headSha: head, entries: [...manifest.entries, entry] }, common });
      expect(bundle.omitted).toContainEqual({ path: "src/link.ts", reason: "not-a-file" });
      expect(bundle.file.text).not.toContain("target-secret-path\n</file>");
    } finally { await cleanup(); }
  });

  test("when even the omitted list does not fit, it names what fits and counts the rest", async () => {
    const many = Object.fromEntries(Array.from({ length: 3_000 }, (_, index) => [`src/r/module-with-a-rather-long-name-number-${index}.ts`, "export const v = 1;\n"]));
    const imports = Object.keys(many).map((path, index) => `import { v as v${index} } from "./${path.slice(4)}";`).join("\n");
    const { runtime, manifest, cleanup } = await fixture({ ...many, "src/core.ts": `${imports}\nexport const core = 1;\n` });
    try {
      // A common block that leaves almost no room forces every related file out.
      const bundle = await buildLaneBundle(runtime, { manifest, common: { commonWork: "w".repeat(laneBundleCharacters - 60_000) } });
      expect(bundle.file.text.length).toBeLessThanOrEqual(laneBundleCharacters);
      expect(bundle.file.text).toMatch(/"omittedFurther":\d+/);
    } finally { await cleanup(); }
  });

  test("a changed file that is not valid UTF-8 text is omitted with its own reason, including a truncated sequence", async () => {
    const { runtime, manifest, cleanup } = await fixture();
    try {
      const patch = "+x\n";
      const entry = await writeIncludedReviewEvidence(runtime, { patchFingerprint: fingerprint, path: "src/truncated.ts", patch, patchTokens: 1, status: "added" });
      const withFile = reviewEvidenceManifestSchema.parse({ ...manifest, entries: [...manifest.entries, entry] });
      // 41 F0 90 80 42 decodes to the same byte length with a replacement character.
      await writeFile(join(runtime.root, "src/truncated.ts"), Buffer.from([0x41, 0xf0, 0x90, 0x80, 0x42]));
      await git(runtime.root, "add", ".");
      await git(runtime.root, "commit", "--quiet", "-m", "truncated");
      const head = await git(runtime.root, "rev-parse", "HEAD");
      const bundle = await buildLaneBundle(runtime, { manifest: { ...withFile, headSha: head }, common });
      expect(bundle.omitted).toContainEqual({ path: "src/truncated.ts", reason: "not-utf8-text" });
      expect(bundle.file.text).not.toContain("\uFFFD");
    } finally { await cleanup(); }
  });
});

describe("related-file selection", () => {
  const exists = (known: string[]) => (path: string) => known.includes(path);

  test("resolves relative imports by relationship, including emitted extensions, index files and Python", () => {
    const known = ["src/a.ts", "src/b.ts", "src/dir/index.ts", "src/c.tsx", "pkg/m.py", "pkg/n/__init__.py", "pkg/sub/leaf.py"];
    expect(resolveRelativeImports("src/x.ts", 'import { a } from "./a.js";', exists(known))).toEqual(["src/a.ts"]);
    expect(resolveRelativeImports("src/x.ts", 'export * from "./dir"; const c = require("./c")', exists(known))).toEqual(["src/c.tsx", "src/dir/index.ts"]);
    expect(resolveRelativeImports("src/x.ts", 'import a from "lodash"; const s = "./b";', exists(known))).toEqual([]);
    expect(resolveRelativeImports("src/sub/x.ts", 'import "../b";', exists(known))).toEqual(["src/b.ts"]);
    expect(resolveRelativeImports("pkg/x.py", "from .m import thing", exists(known))).toEqual(["pkg/m.py"]);
    expect(resolveRelativeImports("pkg/x.py", "from . import n, m as mm", exists(known))).toEqual(["pkg/m.py", "pkg/n/__init__.py"]);
    expect(resolveRelativeImports("pkg/x.py", "from .sub import leaf", exists(known))).toEqual(["pkg/sub/leaf.py"]);
    expect(resolveRelativeImports("pkg/sub/x.py", "from ..m import thing", exists(known))).toEqual(["pkg/m.py"]);
    expect(resolveRelativeImports("../outside.ts", 'import "../b"', exists(known))).toEqual([]);
    // `from . import x` names only the module x, never the directory as a module.
    expect(resolveRelativeImports("pkg/x.py", "from . import m", exists([...known, "pkg.py"]))).toEqual(["pkg/m.py"]);
    expect(resolveRelativeImports("pkg/x.py", "from ... import m", exists(known))).toEqual([]);
    // A trailing comment is not a name, and `;`-joined statements are separate imports.
    expect(resolveRelativeImports("pkg/x.py", "from . import n, m  # noqa: F401", exists(known))).toEqual(["pkg/m.py", "pkg/n/__init__.py"]);
    expect(resolveRelativeImports("pkg/x.py", "from .m import a; from .sub import leaf", exists(known))).toEqual(["pkg/m.py", "pkg/sub/leaf.py"]);
    // Only source files count: a JSON or stylesheet import is not related source.
    expect(resolveRelativeImports("src/x.ts", 'import data from "./data.json"; import "./a.css";', exists([...known, "src/data.json", "src/a.css"]))).toEqual([]);
  });

  test("selects neighbours of changed source and tests that import them, with no count or size input", () => {
    const imports = new Map<string, string[]>([
      ["src/changed.ts", ["src/dep.ts"]],
      ["src/user.ts", ["src/changed.ts"]],
      ["src/far.ts", ["src/user.ts"]],
      ["tests/user.test.ts", ["src/user.ts"]],
      ["tests/far.test.ts", ["src/far.ts"]],
      ["tests/changed.test.ts", ["src/changed.ts"]],
      ["tests/deleted.test.ts", ["src/deleted.ts"]],
      ["src/gone-user.ts", ["src/deleted.ts"]],
    ]);
    const selection = selectRelatedFiles({
      changed: new Set(["src/changed.ts", "tests/changed.test.ts", "src/deleted.ts"]),
      changedSource: ["src/changed.ts", "src/deleted.ts"],
      imports,
    });
    expect(selection.source).toEqual(["src/dep.ts", "src/gone-user.ts", "src/user.ts"]);
    // far.ts is two hops away; user.test.ts imports related user.ts; deleted.test.ts imports a deleted file.
    expect(selection.tests).toEqual(["tests/deleted.test.ts", "tests/user.test.ts"]);
  });

  test("recognizes test paths", () => {
    for (const path of ["tests/a.ts", "src/__tests__/a.ts", "src/a.test.ts", "src/a.spec.tsx", "pkg/test_a.py", "pkg/a_test.py"]) expect(isTestPath(path)).toBe(true);
    for (const path of ["src/attest.ts", "src/contest/a.ts", "src/latest.ts"]) expect(isTestPath(path)).toBe(false);
  });
});
