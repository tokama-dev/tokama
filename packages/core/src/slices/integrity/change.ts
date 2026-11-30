// What a change comes to, counted from one `git diff --numstat` of the base commit to a tree:
// files, lines, how many files of each sensitive kind, and the flags on the change. A change whose
// lines cannot be counted says so, and is never guessed at.
import type { DiffEntry, Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { DIFF_LIMITS, type ChangeSummary, type FlagKind, type TreeDiff } from "../../kernel/schemas/index.js";
import { flagsOf, readHits } from "./flags.js";
import { KIND_MARKERS, repoKinds, touchesOf, type RepoKind } from "./sensitive.js";

/** What reads the flags besides the file list. */
type FlagGit = Pick<Git, "revParse" | "diffPatch" | "catBlob">;

/** What the engine knows of the item that the change itself does not tell. */
export interface ChangeContext {
  /** The "files" value of the plan the engineer approved, when it named files. */
  readonly planFiles?: string | undefined;
}

/** The root files of `base` that name the kind of repo, as far as it has them. */
async function markersIn(git: Pick<Git, "revParse">, dir: string, base: string): Promise<string[]> {
  const names = Object.values(KIND_MARKERS).flat();
  const found = await Promise.all(names.map(async (name) => ((await git.revParse(dir, `${base}:${name}`)).ok ? name : undefined)));
  return found.filter((name) => name !== undefined);
}

async function kindsOf(git: Pick<Git, "revParse">, dir: string, base: string, entries: readonly DiffEntry[]): Promise<ReadonlySet<RepoKind>> {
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
    ({ hits, linesScanned }) => ({ flags: flagsOf(hits), ...(!linesScanned && { linesScanned: false }) }),
    () => ({}),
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
 * `diff` (the change from `base` to `tree`) cut to the files one flag counts: all of them, also
 * those past the files a summary lists. For the two line flags each file carries the numbers of
 * its flagged lines. The flag is read again from the same two trees, so it is the one the summary
 * showed; a read that fails is an error, never an empty list.
 */
export async function filterByFlag(git: FlagGit & Pick<Git, "diffFiles">, dir: string, base: string, tree: string, diff: TreeDiff, kind: FlagKind, context: ChangeContext = {}): Promise<Result<TreeDiff, { message: string }>> {
  const entries = await git.diffFiles(dir, base, tree);
  if (!entries.ok) return err({ message: entries.error.message });
  const kinds = await kindsOf(git, dir, base, entries.value);
  const { hits } = await readHits({ git, dir, base, tree, entries: entries.value, kinds, planFiles: context.planFiles });
  const hit = hits.find((found) => found.kind === kind);
  const wanted = new Set(hit?.paths);
  const flagged = new Map<string, number[]>();
  for (const line of hit?.lines ?? []) flagged.set(line.path, [...(flagged.get(line.path) ?? []), line.line]);
  const files = diff.files.filter((file) => wanted.has(file.path)).map((file) => (hit?.lines === undefined ? file : { ...file, flagged: (flagged.get(file.path) ?? []).slice(0, DIFF_LIMITS.fileLines) }));
  const moreFiles = Math.max(0, wanted.size - files.length);
  return ok({ files, moreFiles, cut: moreFiles > 0 || files.some((file) => file.cut) });
}
