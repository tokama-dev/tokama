// Read-only copies of other repos, for an item that reads several repos: a detached worktree of
// the repo at one commit, in the item's own folder (`<item folder>/<repo id>`, next to the item's
// worktree). The copy is made at the commit fixed at Start; nothing is fetched and no uncommitted
// work is in it. Nothing in a copy may change: `checkReadCopy` compares it with the commit. Files
// a command wrote in it (a test run, a build) are put back by `restoreReadCopy`; an item whose copy
// cannot be put back (its HEAD moved) is stopped. A copy is removed by its exact path and
// only while git lists it as detached (a confirmed Discard also takes one the agent put on a
// branch), so an item's `tokama/*` worktree is never touched by the engine's own cleanup.
import { lstat, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hasCode } from "../../kernel/errno/index.js";
import type { Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { RepoIdSchema } from "../../kernel/schemas/index.js";
import { pointsHome, real, removeEntries, type WorktreeError } from "./worktree.js";

export interface ReadCopy {
  /** The repo the copy is of (absolute path of its folder on this machine). */
  readonly repoPath: string;
  /** Absolute path of the copy. */
  readonly path: string;
  /** The full object id of the commit it shows. */
  readonly commit: string;
}

/** What `checkReadCopy` found: the copy is as made, something in it changed, or it is not there. */
export type ReadCopyState = "unchanged" | "changed" | "missing";

const refuse = (reason: WorktreeError["reason"], message: string): Result<never, WorktreeError> => err({ reason, message });

/** Absolute path of a repo's copy in an item's folder: no file system access. */
export const readCopyPath = (itemFolder: string, repoId: string): string => join(itemFolder, repoId);

/**
 * Makes the copy: a detached worktree of the repo at the commit. With `fresh` nothing of the item
 * was recorded yet, so no agent has seen what is at the path: a half-made copy of a start that
 * crashed is replaced. Without it the copy was recorded: one that is there and unchanged is kept,
 * one whose folder was deleted is made again from the commit while the repo still has it, and a
 * changed one is refused.
 */
export async function createReadCopy(git: Git, copy: ReadCopy, options: { readonly fresh: boolean }): Promise<Result<void, WorktreeError>> {
  if (!RepoIdSchema.safeParse(basename(copy.path)).success) return refuse("add", `not a read copy folder: ${basename(copy.path)}`);
  if (!options.fresh) {
    const state = await checkReadCopy(git, copy);
    if (state.ok && state.value === "unchanged") return ok(undefined);
    if (!state.ok) return refuse("folder", `The copy ${basename(copy.path)} could not be checked: ${state.error}`);
    if (state.value === "changed") return refuse("folder", `The folder ${basename(copy.path)} is not an unchanged copy.`);
  }
  const known = await git.revParse(copy.repoPath, `${copy.commit}^{commit}`);
  if (!known.ok) return refuse("commit", `The repo no longer has the commit ${copy.commit.slice(0, 12)}.`);
  // A deleted folder leaves git's entry behind, and git refuses a second worktree at that path.
  const removed = await removeReadCopy(git, copy);
  if (!removed.ok) return removed;
  const created = await git.worktreeAddDetached(copy.repoPath, copy.path, copy.commit);
  // A plain `git push` in the copy fails too.
  const added = created.ok ? await git.blockPush(copy.repoPath, copy.path) : created;
  if (!added.ok) {
    await removeReadCopy(git, copy);
    return refuse("add", added.error.message);
  }
  return ok(undefined);
}

/**
 * Whether the copy is still what it was made as: its HEAD is the commit, and every file in it
 * (changed or untracked, ignored ones left out) gives the commit's own tree. A file past git's
 * snapshot limits counts as a change. A folder that is not there is `missing`.
 */
export async function checkReadCopy(git: Git, copy: ReadCopy): Promise<Result<ReadCopyState, string>> {
  try {
    const info = await lstat(copy.path);
    if (!info.isDirectory()) return ok("changed");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return ok("missing");
    return err((error as Error).message);
  }
  const [head, tree, snapshot] = await Promise.all([git.revParse(copy.path, "HEAD"), git.revParse(copy.path, `${copy.commit}^{tree}`), git.snapshotTree(copy.path)]);
  if (!head.ok) return err(head.error.message);
  if (head.value !== copy.commit) return ok("changed");
  if (!tree.ok) return err(tree.error.message);
  if (!snapshot.ok) return err(snapshot.error.message);
  return ok(snapshot.value.tree === tree.value && snapshot.value.skipped.count === 0 ? "unchanged" : "changed");
}

/**
 * Puts the files of a copy back to the commit's tree, for a step that ran commands in it (a test
 * run or a build writes files). Only a copy whose HEAD is still the commit and whose changes are all
 * in git's snapshot is restored: ignored files are not touched, a file past the snapshot limits or a
 * moved HEAD is refused. Returns the paths that were put back; a restore that does not give back
 * exactly the commit's tree is an error.
 */
export async function restoreReadCopy(git: Git, copy: ReadCopy): Promise<Result<string[], string>> {
  // The path must still be the worktree git made: a link to another checkout of the repo would make the restore wipe work there.
  try {
    if (!(await lstat(copy.path)).isDirectory()) return err("it is not a folder");
    // The item's folder holds the copy: a link there leads to a worktree that is not this copy.
    if (!(await lstat(dirname(copy.path))).isDirectory()) return err("the item's folder is not a folder");
    if (!(await pointsHome(git, copy.repoPath, copy.path))) return err("its .git does not point to its own entry in the repo");
    const top = await git.topLevel(copy.path);
    if (!top.ok) return err(top.error.message);
    const [asked, found] = await Promise.all([stat(copy.path), stat(top.value)]);
    if (asked.dev !== found.dev || asked.ino !== found.ino) return err("git does not treat it as its own work tree");
  } catch (error) {
    return err((error as Error).message);
  }
  const [head, tree, snapshot] = await Promise.all([git.revParse(copy.path, "HEAD"), git.revParse(copy.path, `${copy.commit}^{tree}`), git.snapshotTree(copy.path)]);
  if (!head.ok) return err(head.error.message);
  if (head.value !== copy.commit) return err("its HEAD is not the commit");
  if (!tree.ok) return err(tree.error.message);
  if (!snapshot.ok) return err(snapshot.error.message);
  if (snapshot.value.skipped.count > 0) return err("a file is past the snapshot limits");
  if (snapshot.value.tree === tree.value) return ok([]);
  const changes = await git.diffNames(copy.path, tree.value, snapshot.value.tree);
  if (!changes.ok) return err(changes.error.message);
  const restored = await git.restoreTree(copy.path, snapshot.value.tree, tree.value);
  if (!restored.ok) return err(restored.error.message);
  const again = await git.snapshotTree(copy.path);
  if (!again.ok) return err(again.error.message);
  if (again.value.tree !== tree.value || again.value.skipped.count > 0) return err("the files still differ after they were put back");
  return ok(changes.value);
}

/**
 * How many files of a copy differ from the commit it shows, files left out of the snapshot
 * counted too; undefined when that cannot be read.
 */
export async function changedFileCount(git: Git, copy: ReadCopy): Promise<number | undefined> {
  const [tree, snapshot] = await Promise.all([git.revParse(copy.path, `${copy.commit}^{tree}`), git.snapshotTree(copy.path)]);
  if (!tree.ok || !snapshot.ok) return undefined;
  const names = await git.diffNames(copy.path, tree.value, snapshot.value.tree);
  return names.ok ? names.value.length + snapshot.value.skipped.count : undefined;
}

/**
 * Removes the copy, changes included: git's own entry for it, found by its exact path and only
 * while detached, then its folder. With `onBranch` (a Discard the engineer confirmed) the entry
 * of a copy the agent switched to a branch goes too. A copy that is already gone is done.
 */
export async function removeReadCopy(git: Git, copy: Pick<ReadCopy, "repoPath" | "path">, options: { readonly onBranch?: boolean } = {}): Promise<Result<void, WorktreeError>> {
  if (!RepoIdSchema.safeParse(basename(copy.path)).success) return refuse("remove", `not a read copy folder: ${basename(copy.path)}`);
  // A link at the path is never followed: it could lead to a worktree that is not this copy.
  try {
    if ((await lstat(copy.path)).isSymbolicLink()) return refuse("remove", `${basename(copy.path)} is a link, not a copy`);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) return refuse("remove", (error as Error).message);
  }
  const listed = await git.worktreeList(copy.repoPath);
  if (!listed.ok) return refuse("remove", listed.error.message);
  // The folder above the copy may be reached through links (a temp folder); the copy itself may not.
  const target = join(await real(dirname(copy.path)), basename(copy.path));
  const entries = [];
  for (const entry of listed.value) if ((entry.branch === undefined || options.onBranch === true) && (await real(entry.path)) === target) entries.push(entry);
  return removeEntries(git, copy.repoPath, entries, true);
}

/** A file with no content, or a folder holding only such files and empty folders, at any depth. */
async function emptyTree(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return info.size === 0;
    if (!info.isDirectory()) return false;
    for (const name of await readdir(path)) if (!(await emptyTree(join(path, name)))) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes an item's folder once nothing of the item is left in it. The empty files and folders
 * Claude Code's sandbox leaves in its working directory (the placeholders on Linux, `.claude/`
 * on every system) do not keep it; any other entry does, and nothing is deleted then. Returns
 * the names that kept the folder.
 */
export async function removeItemFolder(path: string): Promise<{ readonly removed: boolean; readonly left: string[] }> {
  let names: string[];
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return { removed: false, left: [basename(path)] };
    names = await readdir(path);
  } catch (error) {
    return { removed: hasCode(error, "ENOENT"), left: [] };
  }
  const left: string[] = [];
  for (const name of names) if (!(await emptyTree(join(path, name)))) left.push(name);
  if (left.length > 0) return { removed: false, left };
  // Only the item's own folder goes: its parent, the repo's worktree folder, belongs to every item.
  await rm(path, { recursive: true, force: true });
  return { removed: true, left: [] };
}
