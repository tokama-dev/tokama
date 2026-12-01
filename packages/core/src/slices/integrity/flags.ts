// The flags on a change: what Tokama measured on the files and added lines of the change from a
// base commit to a tree, so that a person can look at it before approving. No AI judges it. File
// flags come from the changed paths and their status through the tables of `sensitive.ts` and
// `protected.ts`; line flags (checks switched off, tests skipped) come from the added lines of
// one unified diff, tied to the language of the file so prose and other languages do not match;
// new packages come from the `package.json` files of both sides. A flag is a fact to look at,
// not a stop. Each kind appears at most once, risk-raising kinds first.
import type { DiffEntry, Git } from "../../kernel/git/index.js";
import { DIFF_LIMITS, FLAG_LIMITS, FlagKindSchema, type AttemptRecord, type Flag, type FlagKind } from "../../kernel/schemas/index.js";
import { baseCategory, isCiPath, patternCategory } from "./protected.js";
import { touchOf, type RepoKind } from "./sensitive.js";

export interface AddedLine {
  readonly path: string;
  /** The line's number in the file as it is in the tree. */
  readonly line: number;
  readonly text: string;
}

/** What one kind found, in full: `flagsOf` cuts it to what a summary carries. */
export interface Hit {
  readonly kind: FlagKind;
  /** The files, in the order of the change. */
  readonly paths: readonly string[];
  readonly count: number;
  /** Line flags only. */
  readonly lines?: readonly AddedLine[];
  /** `new_packages` only: "name version". */
  readonly names?: readonly string[];
}

// ---- added lines ----------------------------------------------------------------------------

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A path as git writes it in a `+++` line: C-quoted when it needs to be. */
function unquote(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let at = 0; at < inner.length; at++) {
    const char = inner[at]!;
    if (char !== "\\") {
      bytes.push(...Buffer.from(char));
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(inner.slice(at + 1))?.[0];
    if (octal !== undefined) {
      bytes.push(parseInt(octal, 8));
      at += octal.length;
      continue;
    }
    const escaped = inner[++at] ?? "";
    bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * The added lines of a unified diff with "a/" and "b/" prefixes, with their paths and new-side
 * line numbers. Header lines count only before a section's first hunk, so an added line that
 * starts with `++` is a line, not a header. A file without a new side (deleted) has no added lines.
 */
export function scanAddedLines(patch: string): AddedLine[] {
  const found: AddedLine[] = [];
  let path: string | undefined;
  let line = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    if (text.startsWith("diff --git ")) {
      path = undefined;
      inHunk = false;
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk !== null) {
      inHunk = true;
      line = Number(hunk[1]);
      continue;
    }
    if (!inHunk) {
      if (text.startsWith("+++ ")) {
        const target = unquote(text.slice(4).replace(/\t$/, ""));
        path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      }
      continue;
    }
    if (text.startsWith("+")) {
      if (path !== undefined) found.push({ path, line, text: text.slice(1) });
      line++;
    } else if (text.startsWith(" ")) line++;
  }
  return found;
}

const SCRIPT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const PYTHON = /\.pyi?$/;
const GO = /\.go$/;
const RUST = /\.rs$/;

/** The one table of line patterns: a pattern counts only in files of its language. A new pattern is one row and one test. */
const LINE_RULES: readonly { readonly kind: "checks_off" | "tests_skipped"; readonly files: RegExp; readonly pattern: RegExp; /** The pattern counts only in test files: `.skip(` is a common word elsewhere. */ readonly testFilesOnly?: true }[] = [
  { kind: "checks_off", files: SCRIPT, pattern: /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck/ },
  { kind: "checks_off", files: PYTHON, pattern: /#\s*noqa\b|#\s*type:\s*ignore\b/ },
  { kind: "checks_off", files: GO, pattern: /\/\/\s?nolint\b/ },
  { kind: "checks_off", files: RUST, pattern: /#!?\[allow\(/ },
  // `.skip(`, `.skipIf(`, `.todo(`, `.skip.each`, `xit(`/`xtest(`/`xdescribe(`; the option form of node:test on the line of its call, within 200 characters and before the callback body starts (`test("a", { skip: true }, f)`, `{ todo: "later" }`, `{ skip }`; `skip: false` and a number do not count); and an options line of its own whose value is `true` or a string (`  skip: true,`).
  {
    kind: "tests_skipped",
    files: SCRIPT,
    pattern:
      /\.(?:skip(?:If)?|todo)\s*\(|\.skip\.each\b|\b(?:xit|xtest|xdescribe)\(|\b(?:test|it|describe|suite)\s*\((?:(?!=>|\bfunction\b)[^\n]){0,200}[{,]\s*(?:skip|todo)\s*(?::\s*(?!false\b|undefined\b|null\b|\d)\S|[,}])|^\s*(?:skip|todo)\s*:\s*(?:true\b|["'`])/,
    testFilesOnly: true,
  },
  { kind: "tests_skipped", files: PYTHON, pattern: /@pytest\.mark\.skip/ },
  { kind: "tests_skipped", files: GO, pattern: /\bt\.Skipf?\(/ },
];

/** The added lines that switch a check off, and those that skip a test. */
export function lineFlags(lines: readonly AddedLine[]): { off: AddedLine[]; skipped: AddedLine[] } {
  const found: { off: AddedLine[]; skipped: AddedLine[] } = { off: [], skipped: [] };
  for (const line of lines) {
    const path = line.path.toLowerCase();
    const test = baseCategory(line.path) === "test";
    const kinds = new Set(LINE_RULES.filter((rule) => rule.files.test(path) && (test || rule.testFilesOnly !== true) && rule.pattern.test(line.text)).map((rule) => rule.kind));
    if (kinds.has("checks_off")) found.off.push(line);
    if (kinds.has("tests_skipped")) found.skipped.push(line);
  }
  return found;
}

const hasLineRules = (path: string) => LINE_RULES.some((rule) => rule.files.test(path.toLowerCase()));

// ---- new packages ---------------------------------------------------------------------------

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const NAME_CHARS = 300;

function dependenciesOf(manifest: string | undefined): Map<string, string> | undefined {
  if (manifest === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const found = new Map<string, string>();
  for (const field of DEPENDENCY_FIELDS) {
    const table = (parsed as Record<string, unknown>)[field];
    if (typeof table !== "object" || table === null || Array.isArray(table)) continue;
    for (const [name, version] of Object.entries(table)) if (!found.has(name)) found.set(name, typeof version === "string" ? version : "");
  }
  return found;
}

/**
 * The packages `after` lists that `before` does not, as "name version". A package moved between
 * dependency fields or with a new version is not new. A manifest that does not parse names none;
 * an absent `before` (a new file) has no packages.
 */
export function newPackages(before: string | undefined, after: string): string[] {
  const now = dependenciesOf(after);
  if (now === undefined) return [];
  const was = before === undefined ? new Map<string, string>() : dependenciesOf(before);
  if (was === undefined) return [];
  // The text is made first: a name of white space and no version is an empty text, which a summary cannot carry.
  return [...now]
    .filter(([name]) => !was.has(name))
    .map(([name, version]) => `${name} ${version}`.trim().slice(0, NAME_CHARS))
    .filter((text) => text !== "");
}

// ---- files outside the plan -----------------------------------------------------------------

const TRIMMED = /^[\s"'`([<]+|[\s"'`)\]>.,;:]+$/g;
const MAX_STARS = 2;
const PATH_CHARS = String.raw`[\w@.*+\-/]`;
/** A word with one or more `{a,b}` groups, which may hold spaces: `src/{a, b}.ts`. The lookbehind keeps the scan linear. */
const BRACED = new RegExp(String.raw`(?<!${PATH_CHARS})${PATH_CHARS}*(?:\{[^{}]*\}${PATH_CHARS}*)+`, "g");
const MAX_BRACE_NAMES = 64;
const MAX_BRACE_GROUPS = 4;

/** `src/{a,b}.ts` as `src/a.ts` and `src/b.ts`; `{,.test}` has an empty choice. Groups beyond the fourth stay braced and are dropped later. Undefined when a word gives more than 64 names: a part of its files would then be flagged though the plan named them. */
function expandBraces(word: string): string[] | undefined {
  let found = [word];
  for (let round = 0; round < MAX_BRACE_GROUPS; round++) {
    found = found.flatMap((one) => {
      const group = /\{([^{}]*)\}/.exec(one);
      if (group === null) return [one];
      return group[1]!.split(",").map((choice) => one.slice(0, group.index) + choice.trim() + one.slice(group.index + group[0].length));
    });
    if (found.length > MAX_BRACE_NAMES) return undefined;
  }
  return found;
}

/**
 * The file names a plan's "files" reach line gives: the words that look like a path (a slash) or
 * a file name (an extension of two or more letters), cut at commas, semicolons, spaces and "and".
 * A brace list (`src/{a,b}.ts`) is written out first. Undefined when the line is absent, names
 * none, or has a brace list too long to write out: then no file is outside the plan.
 */
export function planNames(reachFiles: string | undefined): string[] | undefined {
  if (reachFiles === undefined) return undefined;
  let tooLong = false;
  const text = reachFiles.replace(BRACED, (word) => {
    const written = expandBraces(word);
    if (written === undefined) tooLong = true;
    return ` ${(written ?? []).join(" ")} `;
  });
  if (tooLong) return undefined;
  const names = text
    .split(/[\s,;]+/)
    .map((word) => word.replace(TRIMMED, "").replace(/^\.?\//, ""))
    .filter((word) => /^[\w@.*+\-/]+$/.test(word) && (word.includes("/") || /[^.]\.[a-z0-9]{2,8}$/i.test(word)))
    // A version number is no file; a pattern with many stars is refused, as matching it costs time that grows with each star.
    .filter((word) => !/^[\d.]+$/.test(word) && word.replace(/\*\*/g, "*").split("*").length - 1 <= MAX_STARS);
  return names.length === 0 ? undefined : names;
}

// `**/` may match no folder at all, so `src/**/*.ts` reaches `src/a.ts`.
const globs = new Map<string, RegExp>();
const globOf = (name: string) => {
  let found = globs.get(name);
  if (found === undefined) {
    if (globs.size >= 1000) globs.clear();
    found = compileGlob(name);
    globs.set(name, found);
  }
  return found;
};
const compileGlob = (name: string) => new RegExp(`(?:^|/)${name.replace(/\*\*\/|\*\*|\*|[.+]/g, (found) => (found === "**/" ? "(?:.*/)?" : found === "**" ? ".*" : found === "*" ? "[^/]*" : `\\${found}`))}$`, "i");

/** Whether a changed file is one the plan names: by path, path ending, file name, folder, or a `*` pattern. */
function named(path: string, names: readonly string[]): boolean {
  const lower = path.toLowerCase();
  const file = lower.slice(lower.lastIndexOf("/") + 1);
  return names.some((original) => {
    const name = original.toLowerCase();
    if (name.includes("*")) return globOf(name).test(lower);
    // A name without an extension is a folder as often as a file: both `src/sync` and `src/sync/` name what is under it.
    const folder = name.endsWith("/") ? name : `${name}/`;
    return lower === name || lower.endsWith(`/${name}`) || (!name.includes("/") && file === name) || lower.startsWith(folder) || lower.includes(`/${folder}`);
  });
}

const TEST_DIR_SEGMENT = /(^|\/)(?:__tests__|__test__|tests?|spec)\/(?=[^/]*$)/;

/**
 * The source file a test file belongs to, by name: `foo.test.ts`, `foo.int.test.ts`, `foo.spec.ts`,
 * `foo_test.go`, `test_foo.py`, or a file of a test folder (`__tests__/foo.ts`) is the test of `foo.ts`.
 * `root` is set when the test sits in such a folder: the path above it, inside which the source may live in another folder.
 */
function sourceOfTest(path: string): { source: string; root: string | undefined } | undefined {
  const lower = path.toLowerCase();
  if (baseCategory(lower) !== "test") return undefined;
  const stripped = lower
    .replace(/\.(?:[a-z0-9]+\.)?(?:test|spec)(\.[a-z0-9]+)$/, "$1")
    .replace(/_test(\.[a-z0-9]+)$/, "$1")
    .replace(/(^|\/)test_([^/]+)$/, "$1$2");
  const dir = TEST_DIR_SEGMENT.exec(stripped);
  const source = stripped.replace(TEST_DIR_SEGMENT, "$1");
  return source === lower ? undefined : { source, root: dir === null ? undefined : stripped.slice(0, dir.index + dir[1]!.length) };
}

/** Named by the plan itself, or a test of a file it names. */
function covered(path: string, names: readonly string[]): boolean {
  if (named(path, names)) return true;
  const test = sourceOfTest(path);
  if (test === undefined) return false;
  if (named(test.source, names)) return true;
  // `src/foo.ts` with its test in `tests/foo.test.ts`: the file name pairs them, inside the folder that holds the test folder.
  const { root } = test;
  if (root === undefined) return false;
  const file = test.source.slice(test.source.lastIndexOf("/") + 1);
  return names.some((original) => {
    const name = original.toLowerCase();
    return !name.includes("*") && name.endsWith(`/${file}`) && name.startsWith(root);
  });
}

/** The "files" value of the plan the engineer approved: the latest passed attempt that carries one. */
export function approvedPlanFiles(steps: readonly { readonly attempts: readonly AttemptRecord[] }[]): string | undefined {
  const plans = steps.flatMap((step) => step.attempts).filter((attempt) => attempt.result === "passed" && attempt.said?.plan !== undefined);
  const latest = plans.reduce<AttemptRecord | undefined>((best, next) => (best === undefined || (next.endedAt ?? 0) >= (best.endedAt ?? 0) ? next : best), undefined);
  return latest?.said?.plan?.reach.find((reach) => reach.kind === "files")?.value;
}

// ---- file flags -----------------------------------------------------------------------------

interface PathFacts {
  readonly kinds: FlagKind[];
  /** Set when the file is a dependency file: which list of files it belongs to. */
  readonly dependency?: "manifests" | "lockfiles" | "others";
}

/** What one path gives by itself. `gone` is a deleted file, or the old name of a renamed one. */
function pathFacts(path: string, state: "added" | "kept" | "gone", repo: ReadonlySet<RepoKind>): PathFacts {
  const touch = touchOf(path, state === "added", repo);
  const category = patternCategory(path);
  const found: FlagKind[] = [];
  if (isCiPath(path.toLowerCase())) found.push("ci");
  // A test file the change adds is no flag; a renamed one counts as edited.
  if (baseCategory(path) === "test" && state !== "added") found.push(state === "gone" ? "tests_deleted" : "tests_edited");
  if (baseCategory(path) === "snapshot") found.push("snapshots");
  if (category === "test-config") found.push("test_config");
  if (category === "tokama") found.push("tokama_files");
  if (category === "git") found.push("git_attributes");
  if (touch === "migrations" || touch === "infrastructure" || touch === "secrets" || touch === "sign_in") found.push(touch);
  if (touch !== "dependencies") return { kinds: found };
  return { kinds: found, dependency: category === "package" ? "manifests" : category === "lockfile" ? "lockfiles" : "others" };
}

/** The flags the changed paths and their status give, in the order of the kinds. `plan` is the file names the approved plan gave. */
export function fileHits(entries: readonly DiffEntry[], kinds: ReadonlySet<RepoKind>, plan?: readonly string[]): Hit[] {
  const found = new Map<FlagKind, string[]>();
  const add = (kind: FlagKind, path: string) => {
    const list = found.get(kind);
    if (list === undefined) found.set(kind, [path]);
    else list.push(path);
  };
  const dependencyFiles = { manifests: [] as string[], lockfiles: [] as string[], others: [] as string[] };
  // Only names that match the plan decide: a plan line whose words are no file of this change is prose, not a file list.
  const judgePlan = plan !== undefined && entries.some((entry) => covered(entry.path, plan));
  for (const { path, oldPath, status } of entries) {
    const here = pathFacts(path, status === "A" ? "added" : status === "D" ? "gone" : "kept", kinds);
    here.kinds.forEach((kind) => add(kind, path));
    if (here.dependency !== undefined) dependencyFiles[here.dependency].push(path);
    // The old name of a renamed file counts as the file it was: a test or CI file renamed away is a deleted test or a CI change.
    if (oldPath !== undefined) {
      const was = pathFacts(oldPath, "gone", kinds);
      for (const kind of was.kinds) {
        if (!here.kinds.includes(kind) && !(kind === "tests_deleted" && baseCategory(path) === "test")) add(kind, oldPath);
      }
      if (here.dependency === undefined && was.dependency !== undefined) dependencyFiles[was.dependency].push(oldPath);
    }
    if (judgePlan && !covered(path, plan)) add("outside_plan", path);
  }
  const { manifests, lockfiles, others } = dependencyFiles;
  // Manifests alone or lockfiles alone are the odd cases; with each other or with another dependency file they are one flag.
  if (others.length === 0 && lockfiles.length === 0) found.set("deps_manifest_only", manifests);
  else if (others.length === 0 && manifests.length === 0) found.set("deps_lockfile_only", lockfiles);
  else found.set("deps", [...manifests, ...lockfiles, ...others]);
  return FlagKindSchema.options.flatMap((kind) => {
    const paths = found.get(kind) ?? [];
    return paths.length === 0 ? [] : [{ kind, paths, count: paths.length }];
  });
}

// ---- reading a change -----------------------------------------------------------------------

/** The `package.json` files read for new packages (a monorepo version bump touches dozens), how many are read at once, and the bytes read of each. */
const MAX_MANIFESTS = 200;
const AT_ONCE = 8;
const MANIFEST_BYTES = 256 * 1024;

export interface FlagRead {
  readonly git: Pick<Git, "diffPatch" | "catBlob">;
  readonly dir: string;
  /** The commit the change starts from. */
  readonly base: string;
  /** The tree or commit the change ends in. */
  readonly tree: string;
  /** The changed files from `diffFiles(base, tree)`. */
  readonly entries: readonly DiffEntry[];
  readonly kinds: ReadonlySet<RepoKind>;
  /** The "files" value of the approved plan, when there is one. */
  readonly planFiles?: string | undefined;
  /** False for a change too large for its patch to be read: the line flags are then left out and said so. */
  readonly scanLines?: boolean;
}

/** The `new_packages` hit, and whether every changed manifest was read: one past the limit, too large or unreadable is not. */
async function packageHit(read: FlagRead): Promise<{ hit: Hit | undefined; complete: boolean }> {
  const { git, dir, base, tree } = read;
  const all = read.entries.filter((entry) => entry.status !== "D" && /(?:^|\/)package\.json$/i.test(entry.path));
  const manifests = all.slice(0, MAX_MANIFESTS);
  const blob = async (rev: string, path: string) => {
    const got = await git.catBlob(dir, rev, path, MANIFEST_BYTES);
    return got.ok && !got.value.cut ? got.value.text : undefined;
  };
  const results: { path: string; names: string[]; readable: boolean }[] = [];
  for (let at = 0; at < manifests.length; at += AT_ONCE) {
    results.push(
      ...(await Promise.all(
        manifests.slice(at, at + AT_ONCE).map(async (entry) => {
          const after = await blob(tree, entry.path);
          const before = entry.status === "A" ? undefined : await blob(base, entry.oldPath ?? entry.path);
          // A file that was there and cannot be read leaves its packages unnamed.
          // A manifest that does not parse (a byte-order mark, a broken file) was not read either.
          const unparsed = dependenciesOf(after) === undefined || (before !== undefined && dependenciesOf(before) === undefined);
          if (after === undefined || (before === undefined && entry.status !== "A") || unparsed) return { path: entry.path, names: [], readable: false };
          return { path: entry.path, names: newPackages(before, after), readable: true };
        }),
      )),
    );
  }
  const complete = all.length === manifests.length && results.every((entry) => entry.readable);
  const names = [...new Set(results.flatMap((entry) => entry.names))];
  const paths = results.filter((entry) => entry.names.length > 0).map((entry) => entry.path);
  return { hit: names.length === 0 ? undefined : { kind: "new_packages", paths, count: names.length, names }, complete };
}

const distinct = (lines: readonly AddedLine[]) => [...new Set(lines.map((line) => line.path))];

/**
 * Every flag of the change, in full, and whether the added lines and the manifests were all looked
 * at. A patch git could not give or that was cut, or a file of a language we scan that git shows
 * no lines of (a `-diff` attribute), leaves `linesScanned` false; a manifest not read leaves
 * `packagesScanned` false: never "no flags" for what was not read.
 */
export async function readHits(read: FlagRead): Promise<{ hits: Hit[]; linesScanned: boolean; packagesScanned: boolean }> {
  const plan = planNames(read.planFiles);
  const files = fileHits(read.entries, read.kinds, plan);
  const scannable = read.entries.filter((entry) => entry.status !== "D" && hasLineRules(entry.path));
  const wanted = scannable.length > 0;
  let lines = { off: [] as AddedLine[], skipped: [] as AddedLine[] };
  let linesScanned = read.scanLines !== false || !wanted;
  if (wanted && read.scanLines !== false) {
    const patch = await read.git.diffPatch(read.dir, read.base, read.tree, DIFF_LIMITS.patchBytes);
    if (patch.ok) {
      lines = lineFlags(scanAddedLines(patch.value.text));
      linesScanned = !patch.value.cut && scannable.every((entry) => entry.added !== null);
    } else linesScanned = false;
  }
  const { hit: packages, complete: packagesScanned } = await packageHit(read);
  const extra: Hit[] = [
    ...(packages === undefined ? [] : [packages]),
    ...(lines.off.length > 0 ? [{ kind: "checks_off" as const, paths: distinct(lines.off), count: lines.off.length, lines: lines.off }] : []),
    ...(lines.skipped.length > 0 ? [{ kind: "tests_skipped" as const, paths: distinct(lines.skipped), count: lines.skipped.length, lines: lines.skipped }] : []),
  ];
  const all = [...files, ...extra];
  return { hits: FlagKindSchema.options.flatMap((kind) => all.filter((hit) => hit.kind === kind)), linesScanned, packagesScanned };
}

/** The flags a summary carries: at most 20 paths and 10 package names each, the rest counted. */
export const flagsOf = (hits: readonly Hit[]): Flag[] =>
  hits.map((hit) => ({
    kind: hit.kind,
    count: hit.count,
    paths: hit.paths.slice(0, FLAG_LIMITS.paths),
    more: Math.max(0, hit.paths.length - FLAG_LIMITS.paths),
    ...(hit.names !== undefined && { names: hit.names.slice(0, FLAG_LIMITS.names) }),
  }));
