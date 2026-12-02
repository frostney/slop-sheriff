import { posix } from "node:path";

/**
 * Related-file selection for the shared lane bundle: by import relationship
 * only. A file is related when it is one relative import away from a changed
 * source file, in either direction. No file count, line count or size ranks
 * the candidates; the bundle's context budget is applied afterwards, in this
 * order, and lists what did not fit.
 */

type Language = "script" | "python";

const scriptExtensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"] as const;
// TypeScript's ESM convention imports the emitted extension of a source file.
const emittedExtensions: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Languages whose relative imports the selection can read. */
export const relatedFileSupport = "relative imports in JavaScript/TypeScript and Python files (names on the continuation lines of a parenthesised Python import are not followed)";

/** The git pathspecs of every supported language. */
export const relatedFilePathspecs: readonly string[] = [
  ...scriptExtensions.map((extension) => `*${extension}`),
  "*.py",
];

function languageOf(path: string): Language | null {
  if (scriptExtensions.some((extension) => path.endsWith(extension))) return "script";
  if (path.endsWith(".py")) return "python";
  return null;
}

/** Whether a repository path names a test file. */
export function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__|spec|specs)\//i.test(path) ||
    /\.(?:test|spec)\.[^/]+$/i.test(path) ||
    /(?:^|\/)test_[^/]*\.py$/.test(path) ||
    /_test\.py$/.test(path);
}

const scriptImportPattern =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.\.?(?:\/[^"']*)?)["']/g;
const pythonImportPattern = /^\s*from\s+(\.+)([\w.]*)\s+import\s+(.*)$/;

function inside(path: string): string | null {
  const normalized = posix.normalize(path);
  return normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/") ? null : normalized;
}

function scriptCandidates(from: string, specifier: string): string[] {
  const base = inside(posix.join(posix.dirname(from), specifier));
  if (base === null) return [];
  const extension = scriptExtensions.find((candidate) => base.endsWith(candidate));
  return [
    base,
    ...scriptExtensions.map((candidate) => `${base}${candidate}`),
    ...(extension ? (emittedExtensions[extension] ?? []).map((emitted) => `${base.slice(0, -extension.length)}${emitted}`) : []),
    ...scriptExtensions.map((candidate) => `${base}/index${candidate}`),
  ];
}

function pythonCandidates(from: string, level: number, module: string, names: string): string[] {
  let directory = posix.dirname(from);
  // A level above the repository root names nothing in it.
  if (level - 1 > (directory === "." ? 0 : directory.split("/").length)) return [];
  for (let up = 1; up < level; up++) directory = posix.dirname(directory);
  const parts = module.split(".").filter(Boolean);
  const importedNames = names
    .replace(/[()\\]/g, " ")
    .split(",")
    .map((name) => name.trim().split(/\s+as\s+/)[0]?.trim() ?? "")
    .filter((name) => /^\w+$/.test(name));
  const modulePath = posix.join(directory, ...parts);
  const candidates = parts.length > 0 ? [`${modulePath}.py`, posix.join(modulePath, "__init__.py")] : [posix.join(modulePath, "__init__.py")];
  for (const name of importedNames) {
    candidates.push(posix.join(modulePath, `${name}.py`), posix.join(modulePath, name, "__init__.py"));
  }
  return candidates.map((candidate) => (candidate.startsWith("./") ? candidate.slice(2) : candidate)).flatMap((candidate) => inside(candidate) ?? []);
}

/**
 * The repository files one source line imports through a relative specifier.
 * `exists` says which paths the revision (or a deleted changed file) has.
 */
export function resolveRelativeImports(
  from: string,
  line: string,
  exists: (path: string) => boolean,
): string[] {
  const language = languageOf(from);
  const resolved = new Set<string>();
  if (language === "script") {
    for (const match of line.matchAll(scriptImportPattern)) {
      const hit = scriptCandidates(from, match[1] ?? "").find((candidate) => languageOf(candidate) !== null && exists(candidate));
      if (hit) resolved.add(hit);
    }
  } else if (language === "python") {
    // `;`-joined statements are separate imports; a trailing comment is not a name.
    for (const statement of line.split(";")) {
      const match = pythonImportPattern.exec(statement);
      if (!match) continue;
      for (const candidate of pythonCandidates(from, match[1]?.length ?? 1, match[2] ?? "", (match[3] ?? "").replace(/#.*$/, ""))) {
        if (exists(candidate)) resolved.add(candidate);
      }
    }
  }
  resolved.delete(from);
  return [...resolved].sort();
}

export interface RelatedFiles {
  /** Unchanged non-test source files one import hop from a changed source file. */
  readonly source: readonly string[];
  /** Unchanged tests that import a changed or related source file, or sit one hop away. */
  readonly tests: readonly string[];
}

/**
 * Selects the unchanged files related to the changed ones.
 *
 * `imports` maps each file to the repository files it imports. `changedSource`
 * are the changed non-test source files (a deleted one still has importers);
 * `changed` is every changed path.
 */
export function selectRelatedFiles(input: {
  readonly changed: ReadonlySet<string>;
  readonly changedSource: readonly string[];
  readonly imports: ReadonlyMap<string, readonly string[]>;
}): RelatedFiles {
  const source = new Set<string>();
  const tests = new Set<string>();
  const neighbours = new Set<string>();
  for (const path of input.changedSource) {
    for (const imported of input.imports.get(path) ?? []) neighbours.add(imported);
  }
  const changedSource = new Set(input.changedSource);
  for (const [path, imported] of input.imports) {
    if (imported.some((target) => changedSource.has(target))) neighbours.add(path);
  }
  for (const path of neighbours) {
    if (input.changed.has(path)) continue;
    (isTestPath(path) ? tests : source).add(path);
  }
  const anchors = new Set([...changedSource, ...source]);
  for (const [path, imported] of input.imports) {
    if (input.changed.has(path) || !isTestPath(path)) continue;
    if (imported.some((target) => anchors.has(target))) tests.add(path);
  }
  return { source: [...source].sort(), tests: [...tests].sort() };
}
