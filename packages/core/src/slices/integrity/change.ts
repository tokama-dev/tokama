// What a change comes to, counted from one `git diff --numstat` of the base commit to a tree:
// files, lines, how many files of each sensitive kind, and the flags on the change. A change whose
// lines cannot be counted says so, and is never guessed at.
import type { DiffEntry, Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { DIFF_LIMITS, type ChangeSummary, type FlagKind, type TreeDiff } from "../../kernel/schemas/index.js";
import { flagsText } from "./flag-text.js";
import { flagsOf, readHits } from "./flags.js";
import { KIND_MARKERS, repoKinds, touchesOf, type RepoKind } from "./sensitive.js";

/** What reads the flags besides the file list. */
type FlagGit = Pick<Git, "lsRoot" | "diffPatch" | "catBlob">;

/** What the engine knows of the item that the change itself does not tell. */
export interface ChangeContext {
  /** The "files" value of the plan the engineer approved, when it named files. */
  readonly planFiles?: string | undefined;
  /** Where a flag read that failed says why. */
  readonly log?: ((text: string) => void) | undefined;
}

/** The root entries of `base` that name the kind of repo, as far as it has them: one listing of the root, not one question per name. A tree that cannot be listed has none. */
async function markersIn(git: Pick<Git, "lsRoot">, dir: string, base: string): Promise<string[]> {
  const root = await git.lsRoot(dir, base);
  if (!root.ok) return [];
  const present = new Set(root.value);
  return Object.values(KIND_MARKERS).flat().filter((name) => present.has(name));
}

async function kindsOf(git: Pick<Git, "lsRoot">, dir: string, base: string, entries: readonly DiffEntry[]): Promise<ReadonlySet<RepoKind>> {
  return repoKinds(await markersIn(git, dir, base), entries.map((entry) => entry.path));
}

/**
 * The summary of the entries `diffFiles` listed from `base` to `tree` (a tree or a commit). More
 * files than Tokama shows is `too_large` and only binary files is `binary_only`; the flags are read
 * for both, the added lines only when the change is small enough to read. A flag read that fails
 * leaves `flags` out: absent means not measured, an empty list means nothing to flag.
 */
export async function summarizeChange(git: FlagGit, dir: string, base: string, entries: readonly DiffEntry[], tree: string, context: ChangeContext = {}): Promise<ChangeSummary> {
  if (entries.length === 0) return { files: 0 };
  const tooLarge = entries.length > DIFF_LIMITS.files;
  const kinds = await kindsOf(git, dir, base, entries);
  const measured = await readHits({ git, dir, base, tree, entries, kinds, planFiles: context.planFiles, scanLines: !tooLarge }).then(
    ({ hits, linesScanned, packagesScanned }) => ({ flags: flagsOf(hits), ...(!linesScanned && { linesScanned: false }), ...(!packagesScanned && { packagesScanned: false }) }),
    (cause: unknown) => {
      context.log?.(`flags not measured: ${cause instanceof Error ? cause.message : String(cause)}`);
      return {};
    },
  );
  if (tooLarge) return { files: entries.length, unreadable: "too_large", ...measured };
  const touches = touchesOf(entries.map((entry) => ({ path: entry.path, added: entry.status === "A" })), kinds);
  const counted = entries.filter((entry) => entry.added !== null && entry.removed !== null);
  const found = { files: entries.length, ...(touches.length > 0 && { touches }), ...measured };
  if (counted.length === 0) return { ...found, unreadable: "binary_only" };
  return { ...found, added: counted.reduce((sum, entry) => sum + entry.added!, 0), removed: counted.reduce((sum, entry) => sum + entry.removed!, 0) };
}

/**
 * The change from `base` to a commit that differs from it, read in `dir`. A diff that git cannot
 * give, or one that lists no file though the commit differs, is `unknown`: never "no files".
 */
export async function readChange(git: FlagGit & Pick<Git, "diffFiles">, dir: string, base: string, to: string, context: ChangeContext = {}): Promise<ChangeSummary> {
  const diff = await git.diffFiles(dir, base, to);
  if (!diff.ok || diff.value.length === 0) return { files: 0, unreadable: "unknown" };
  return summarizeChange(git, dir, base, diff.value, to, context);
}

/**
 * Every flag of the change from `base` to `tree` in full, with the flagged lines, as the text a
 * reviewing agent is given. A read that fails is an error: the caller leaves the text out and says why.
 */
export async function readFlagText(git: FlagGit & Pick<Git, "diffFiles">, dir: string, base: string, tree: string, context: ChangeContext = {}): Promise<Result<string, { message: string }>> {
  const listed = await git.diffFiles(dir, base, tree);
  if (!listed.ok) return err({ message: listed.error.message });
  if (listed.value.length === 0) return ok(flagsText([], { linesScanned: true, packagesScanned: true }));
  try {
    const kinds = await kindsOf(git, dir, base, listed.value);
    const { hits, linesScanned, packagesScanned } = await readHits({ git, dir, base, tree, entries: listed.value, kinds, planFiles: context.planFiles, scanLines: listed.value.length <= DIFF_LIMITS.files });
    return ok(flagsText(hits, { linesScanned, packagesScanned }));
  } catch (cause) {
    return err({ message: cause instanceof Error ? cause.message : String(cause) });
  }
}

/**
 * The change from `base` to `tree` cut to the files one flag counts, with the hunks of those
 * files only: `build` makes the diff of the entries it is given, so the size limits are spent on
 * the flagged files and not on the files git lists before them. The files past the limit of files
 * are counted in `moreFiles`. For the two line flags each file carries the numbers of its flagged
 * lines. The flag is read again from the same two trees, so it is the one the summary showed. A
 * read that fails is an error, never an empty list; a line flag read from a patch that was cut or
 * not given is marked `cut`.
 */
export async function filterByFlag(
  git: FlagGit & Pick<Git, "diffFiles">,
  dir: string,
  base: string,
  tree: string,
  kind: FlagKind,
  build: (entries: readonly DiffEntry[]) => Promise<Result<TreeDiff, { message: string }>>,
  context: ChangeContext = {},
): Promise<Result<TreeDiff, { message: string }>> {
  const listed = await git.diffFiles(dir, base, tree);
  if (!listed.ok) return err({ message: listed.error.message });
  const kinds = await kindsOf(git, dir, base, listed.value);
  const { hits, linesScanned } = await readHits({ git, dir, base, tree, entries: listed.value, kinds, planFiles: context.planFiles });
  const hit = hits.find((found) => found.kind === kind);
  if (hit === undefined) return ok({ files: [], moreFiles: 0, cut: false });
  const wanted = new Set(hit.paths);
  const selected = listed.value.filter((entry) => wanted.has(entry.path) || (entry.oldPath !== undefined && wanted.has(entry.oldPath)));
  const shown = selected.slice(0, DIFF_LIMITS.files);
  const built = await build(shown);
  if (!built.ok) return built;
  const flagged = new Map<string, number[]>();
  for (const line of hit.lines ?? []) {
    const list = flagged.get(line.path);
    if (list === undefined) flagged.set(line.path, [line.line]);
    else list.push(line.line);
  }
  const files = built.value.files.map((file) => (hit.lines === undefined ? file : { ...file, flagged: (flagged.get(file.path) ?? []).slice(0, DIFF_LIMITS.fileLines) }));
  const moreFiles = built.value.moreFiles + selected.length - shown.length;
  return ok({ files, moreFiles, cut: moreFiles > 0 || files.some((file) => file.cut) || (hit.lines !== undefined && !linesScanned) });
}
