// One worktree and branch per item and repo: `tokama/<short id>` from the repo's base branch, in
// `<repo>/<worktree folder>/<short id>`, with the worktree folder in the repo's git exclude. A
// stopped or failed item keeps its worktree; `discardWorktree` removes it with its branch, and
// `removeWorktree` removes a finished item's worktree after its commit (the branch stays). Both
// can run again after a partial run: a missing entry is done, a missing folder is pruned.
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, posix, sep } from "node:path";
import { GITDIR_PREFIX, decodeUtf8, gitFileTarget, realGitPath, type Git, type GitError, type WorktreeEntry } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import { hasCode } from "../../kernel/errno/index.js";

/** The repo settings a worktree needs; the config slice's `Repo` fits. */
export interface WorktreeRepo {
  /** Absolute path of the repo on this machine. */
  readonly path: string;
  readonly baseBranch: string;
  /** Relative to the repo. */
  readonly worktreeFolder: string;
}

/** An item's worktree, as the item record keeps it. No absolute paths: `folder` is relative to the repo. */
export interface ItemWorktree {
  readonly branch: string;
  /** Relative to the repo, "/" separators. */
  readonly folder: string;
  /** The commit the branch started from. */
  readonly baseCommit: string;
}

export type WorktreeErrorReason =
  | "base-branch"
  /** The item branch exists already; it is never deleted or reused. */
  | "exists"
  | "exclude"
  /** The worktree folder is, or passes through, a link or something that is not a folder, or it cannot be read or made. */
  | "folder"
  | "add"
  | "remove"
  | "branch-delete"
  /** A read copy's commit is not in its repo any more. */
  | "commit";

export interface WorktreeError {
  readonly reason: WorktreeErrorReason;
  readonly message: string;
}

const fail = (reason: WorktreeErrorReason, error: GitError | Error): Result<never, WorktreeError> => err({ reason, message: error.message });

/** The last 8 hex digits of the item's UUID (its random part; a UUIDv7 starts with a timestamp). */
export const shortItemId = (itemId: ItemId): string => itemId.slice(-8);

export const itemBranch = (itemId: ItemId): string => `tokama/${shortItemId(itemId)}`;

export const normalizeFolder = (folder: string) => posix.normalize(folder.replaceAll("\\", "/")).replace(/^\.\/|\/+$/g, "");

/** Absolute path of an item's worktree on this machine. */
export const worktreePath = (repoPath: string, worktree: Pick<ItemWorktree, "folder">): string => join(repoPath, ...worktree.folder.split("/"));

/** Adds `/<folder>/` to the repo's shared `info/exclude` unless that line is there already. */
export async function excludeFolder(git: Git, repo: WorktreeRepo): Promise<Result<void, WorktreeError>> {
  const dirs = await git.gitDirs(repo.path);
  if (!dirs.ok) return fail("exclude", dirs.error);
  const line = `/${normalizeFolder(repo.worktreeFolder)}/`;
  const infoDir = join(dirs.value.commonDir, "info");
  const file = join(infoDir, "exclude");
  try {
    const current = await readFile(file, "utf8").catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return "";
      throw error;
    });
    if (current.split(/\r?\n/).some((existing) => existing.trim() === line)) return ok(undefined);
    await mkdir(infoDir, { recursive: true });
    const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
    try {
      await handle.writeFile(`${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`);
    } finally {
      await handle.close();
    }
    return ok(undefined);
  } catch (error) {
    return fail("exclude", error as Error);
  }
}

/** The real path, or the path itself when it does not exist. */
export const real = (path: string) => realpath(path).catch(() => path);

/**
 * Whether the worktree's `.git` file is still the pointer git wrote for it: it names a folder
 * directly under the repo's `worktrees/`, and that folder names this worktree's `.git` back.
 * Reads files only and runs no git in the worktree: an agent that pointed `.git` at another
 * repo would make git run that repo's config (a filter, say) on the next command there.
 */
export async function pointsHome(git: Git, repoPath: string, worktreePath: string): Promise<boolean> {
  try {
    const dirs = await git.gitDirs(repoPath);
    if (!dirs.ok) return false;
    const dotGit = join(worktreePath, ".git");
    if (!(await lstat(dotGit)).isFile()) return false;
    // The bytes must be UTF-8 and the name plain, or the folder git opens could differ from this text.
    const named = gitFileTarget(decodeUtf8(await readFile(dotGit)) ?? "", GITDIR_PREFIX);
    if (named === undefined) return false;
    const admin = await realGitPath(worktreePath, named);
    if (admin === undefined) return false;
    if (dirname(admin) !== join(await real(dirs.value.commonDir), "worktrees")) return false;
    // Git removes trailing space, tab, CR and LF from `gitdir` (the `.git` file only a line break;
    // VT and FF stay and are refused below as control characters), and writes a relative name when
    // `worktree.useRelativePaths` is on: that one is taken from `admin`.
    const back = decodeUtf8(await readFile(join(admin, "gitdir")))?.replace(/[ \t\n\r]+$/, "");
    if (back === undefined || back === "" || /\p{Cc}/u.test(back)) return false;
    return (await realGitPath(admin, back)) === join(await real(worktreePath), ".git");
  } catch {
    return false;
  }
}

/**
 * Walks the worktree folder from the repo's real path, one part at a time. A part that is a link
 * or not a folder is refused (a cloned repo can carry a tracked link that points anywhere). With
 * `create`, missing parts are made one by one, never with a recursive mkdir that would follow a
 * link. Returns the folder's real path.
 */
export async function checkWorktreeFolder(repo: WorktreeRepo, options: { readonly create: boolean }): Promise<Result<string, WorktreeError>> {
  const refuse = (message: string): Result<never, WorktreeError> => err({ reason: "folder", message });
  let current: string;
  try {
    current = await realpath(repo.path);
  } catch (error) {
    return refuse(`the repo folder cannot be read: ${(error as Error).message}`);
  }
  const root = current;
  for (const part of normalizeFolder(repo.worktreeFolder).split("/")) {
    current = join(current, part);
    try {
      let info = await lstat(current).catch((error: unknown) => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (info === undefined) {
        if (!options.create) return ok(current);
        await mkdir(current).catch((error: unknown) => {
          if (!hasCode(error, "EEXIST")) throw error;
        });
        info = await lstat(current);
      }
      if (info.isSymbolicLink()) return refuse(`the worktree folder passes through a link: ${current}`);
      if (!info.isDirectory()) return refuse(`the worktree folder passes through something that is not a folder: ${current}`);
    } catch (error) {
      return refuse((error as Error).message);
    }
  }
  const inside = (await real(current)).startsWith(`${root}${sep}`);
  return inside ? ok(current) : refuse("the worktree folder is outside the repo");
}

/** The listed worktree entries at `path` or on `branch`. */
async function entriesFor(git: Git, repoPath: string, path: string, branch: string): Promise<Result<WorktreeEntry[], WorktreeError>> {
  const listed = await git.worktreeList(repoPath);
  if (!listed.ok) return fail("remove", listed.error);
  const target = await real(path);
  const found: WorktreeEntry[] = [];
  for (const entry of listed.value) {
    if (entry.branch === `refs/heads/${branch}` || (await real(entry.path)) === target) found.push(entry);
  }
  return ok(found);
}

/**
 * Removes listed entries (with `force`, changes too). An entry whose folder is gone is removed by
 * its path alone: a repo-wide prune would also drop the entries of the person's other worktrees
 * whose folders are missing for now (an unmounted disk, say).
 */
export async function removeEntries(git: Git, repoPath: string, entries: readonly WorktreeEntry[], force: boolean): Promise<Result<void, WorktreeError>> {
  for (const entry of entries) {
    const gone = await realpath(entry.path).then(
      () => false,
      () => true,
    );
    const removed = await git.worktreeRemove(repoPath, entry.path, { force: gone || force });
    if (!removed.ok) return fail("remove", removed.error);
  }
  return ok(undefined);
}

/**
 * Creates the item's branch from the base branch and checks it out in a new worktree. With
 * `subfolder` (an item that reads other repos) the worktree is `<item folder>/<subfolder>`, so the
 * item's folder can hold read-only copies of the other repos beside it.
 */
export async function createWorktree(git: Git, repo: WorktreeRepo, itemId: ItemId, options: { readonly subfolder?: string } = {}): Promise<Result<ItemWorktree, WorktreeError>> {
  const base = await git.revParse(repo.path, `refs/heads/${repo.baseBranch}^{commit}`);
  if (!base.ok) return err({ reason: "base-branch", message: `The base branch ${repo.baseBranch} was not found in this repo.` });
  const branch = itemBranch(itemId);
  if ((await git.revParse(repo.path, `refs/heads/${branch}`)).ok) {
    return err({ reason: "exists", message: `branch ${branch} exists already` });
  }
  const folder = await checkWorktreeFolder(repo, { create: true });
  if (!folder.ok) return folder;
  const excluded = await excludeFolder(git, repo);
  if (!excluded.ok) return excluded;
  const worktree: ItemWorktree = {
    branch,
    folder: posix.join(normalizeFolder(repo.worktreeFolder), shortItemId(itemId), ...(options.subfolder === undefined ? [] : [options.subfolder])),
    baseCommit: base.value,
  };
  const path = worktreePath(repo.path, worktree);
  // A plain `git push` in the worktree fails; Tokama's own push runs from the repo's folder. Another way to push (for example `git -C` on the main checkout) is not stopped.
  // The block is made before the checkout, so the one config probe of the new worktree already sees it.
  const added = await git.worktreeAdd(repo.path, path, branch, worktree.baseCommit, () => git.blockPush(repo.path, path));
  if (!added.ok) {
    // Undo what this call made: the branch did not exist before it, so only a worktree on that
    // branch is ours. Another worktree registered at the path is left alone.
    const entries = await entriesFor(git, repo.path, path, branch);
    if (entries.ok) await removeEntries(git, repo.path, entries.value.filter((entry) => entry.branch === `refs/heads/${branch}`), true);
    if ((await git.revParse(repo.path, `refs/heads/${branch}`)).ok) await git.branchDelete(repo.path, branch);
    return fail("add", added.error);
  }
  return ok(worktree);
}

/**
 * Makes the worktree of a finished item again, where it was and at its base commit, so a follow-up
 * about its findings reads the code the findings were about. Nothing is done when the folder is
 * still there. A folder outside the repo's current worktree folder is refused: only the parts of
 * that folder are checked for links. Returns whether this call made the worktree.
 */
export async function restoreWorktree(git: Git, repo: WorktreeRepo, worktree: ItemWorktree): Promise<Result<boolean, WorktreeError>> {
  const path = worktreePath(repo.path, worktree);
  if (await lstat(path).then(() => true, () => false)) return ok(false);
  if (!posix.normalize(worktree.folder).startsWith(`${normalizeFolder(repo.worktreeFolder)}/`)) {
    return err({ reason: "folder", message: `the worktree folder of the item is not inside ${normalizeFolder(repo.worktreeFolder)}` });
  }
  if ((await git.revParse(repo.path, `refs/heads/${worktree.branch}`)).ok) return err({ reason: "exists", message: `branch ${worktree.branch} exists already` });
  const folder = await checkWorktreeFolder(repo, { create: true });
  if (!folder.ok) return folder;
  const added = await git.worktreeAdd(repo.path, path, worktree.branch, worktree.baseCommit, () => git.blockPush(repo.path, path));
  if (!added.ok) {
    const entries = await entriesFor(git, repo.path, path, worktree.branch);
    if (entries.ok) await removeEntries(git, repo.path, entries.value.filter((entry) => entry.branch === `refs/heads/${worktree.branch}`), true);
    if ((await git.revParse(repo.path, `refs/heads/${worktree.branch}`)).ok) await git.branchDelete(repo.path, worktree.branch);
    return fail("add", added.error);
  }
  return ok(true);
}

/**
 * The item's worktree when git has it registered at the item's folder on the item's branch, with
 * the branch's commit as its base: for a start that crashed after `createWorktree` and before the
 * worktree was recorded. Only for an item that has not started a step, so nothing ran in it.
 * A worktree with no index is a start that stopped before its checkout, and maybe before its push
 * block: it is removed with its branch (nothing ran in it) and none is returned, so the caller makes it again.
 */
export async function findItemWorktree(git: Git, repo: WorktreeRepo, itemId: ItemId, options: { readonly subfolder?: string } = {}): Promise<Result<ItemWorktree | undefined, WorktreeError>> {
  const branch = itemBranch(itemId);
  const folder = posix.join(normalizeFolder(repo.worktreeFolder), shortItemId(itemId), ...(options.subfolder === undefined ? [] : [options.subfolder]));
  const listed = await git.worktreeList(repo.path);
  if (!listed.ok) return fail("add", listed.error);
  const target = await real(worktreePath(repo.path, { folder }));
  for (const entry of listed.value) {
    if (entry.branch === `refs/heads/${branch}` && entry.head !== undefined && (await real(entry.path)) === target) {
      const found = { branch, folder, baseCommit: entry.head };
      // A folder that is gone has no index either; git cannot run in it.
      const standing = await lstat(entry.path).then(() => true, () => false);
      const indexed = standing ? await git.hasIndex(entry.path) : ok(false);
      if (!indexed.ok) return fail("add", indexed.error);
      if (indexed.value) return ok(found);
      // Only a branch that is still at (or behind) the base branch is removed: a commit of its own is somebody's work.
      const unchanged = await git.isAncestor(repo.path, entry.head, `refs/heads/${repo.baseBranch}`);
      if (!unchanged.ok) return fail("add", unchanged.error);
      if (!unchanged.value) {
        return err({ reason: "exists", message: `branch ${branch} has commits of its own and its worktree has no checkout, so nothing was removed. Check the branch, then remove the worktree by hand.` });
      }
      const discarded = await discardWorktree(git, repo.path, found, { within: repo.path });
      return discarded.ok ? ok(undefined) : discarded;
    }
  }
  return ok(undefined);
}

/**
 * Removes a finished item's worktree; the branch stays. Without `force` it is refused while the
 * worktree has changes (after a commit, those are files the checks wrote) or a checked-out nested repo.
 */
export async function removeWorktree(
  git: Git,
  repoPath: string,
  worktree: ItemWorktree,
  options: { readonly force?: boolean } = {},
): Promise<Result<void, WorktreeError>> {
  const path = await real(worktreePath(repoPath, worktree));
  const listed = await git.worktreeList(repoPath);
  if (!listed.ok) return fail("remove", listed.error);
  const entries: WorktreeEntry[] = [];
  for (const entry of listed.value) if ((await real(entry.path)) === path) entries.push(entry);
  return removeEntries(git, repoPath, entries, options.force === true);
}

/**
 * Throws away the item's work: removes its worktree, changes included, and deletes its branch.
 * The worktree is found by its folder or its branch, so one whose branch an agent switched is
 * removed too.
 */
export async function discardWorktree(git: Git, repoPath: string, worktree: ItemWorktree, options: { readonly within?: string } = {}): Promise<Result<void, WorktreeError>> {
  const entries = await entriesFor(git, repoPath, worktreePath(repoPath, worktree), worktree.branch);
  if (!entries.ok) return entries;
  if (options.within !== undefined) {
    // With `within`, nothing outside that folder is removed: a worktree of the item's branch that stands elsewhere is the engineer's.
    const root = await real(options.within);
    for (const entry of entries.value) {
      if (!(await real(entry.path)).startsWith(`${root}${sep}`)) return err({ reason: "remove", message: `a worktree of ${worktree.branch} stands outside the worktree folder, so nothing was removed. ${ADD_AGAIN}` });
    }
  }
  const removed = await removeEntries(git, repoPath, entries.value, true);
  if (!removed.ok) return removed;
  const exists = await git.revParse(repoPath, `refs/heads/${worktree.branch}`);
  if (!exists.ok) return ok(undefined);
  const deleted = await git.branchDelete(repoPath, worktree.branch);
  return deleted.ok ? ok(undefined) : fail("branch-delete", deleted.error);
}

/** A repo that was removed from Tokama: where it was, and what it held then. */
export interface RemovedWorktreeRepo {
  readonly path: string;
  /** Relative to the repo. */
  readonly worktreeFolder: string;
  /** The repo's git common dir then; absent when git could not read the folder. */
  readonly gitDir?: string;
}

/**
 * `discardWorktree` for an item of a repo that was removed from Tokama. Git and the files are
 * touched only when the folder still holds the repo it held then (same git common dir), the item's
 * folder is inside the repo's worktree folder with no link on the way, and every worktree to
 * remove stands inside that folder. A repo folder that is gone took its worktrees with it: done.
 * Any other folder is refused with nothing removed.
 */
export async function discardRemovedWorktree(git: Git, repo: RemovedWorktreeRepo, worktree: ItemWorktree): Promise<Result<void, WorktreeError>> {
  const root = normalizeFolder(repo.worktreeFolder);
  const refuse = (reason: WorktreeErrorReason, message: string): Result<never, WorktreeError> => err({ reason, message: `${message}, so nothing was removed. ${ADD_AGAIN}` });
  if (!worktree.folder.startsWith(`${root}/`) || worktree.folder.split("/").includes("..")) {
    return refuse("folder", `the item's worktree is not inside the repo's worktree folder ${root}`);
  }
  try {
    await lstat(repo.path);
  } catch (error) {
    return hasCode(error, "ENOENT") ? ok(undefined) : fail("folder", error as Error);
  }
  const dirs = await git.gitDirs(repo.path);
  if (!dirs.ok) return refuse("remove", "the repo's folder is not a git repo now");
  if (repo.gitDir === undefined) return refuse("remove", "git could not read the repo's folder when the repo was removed, so Tokama cannot tell that the folder holds the same repo");
  // The same git dir path is not enough: another project may stand where the repo stood. The commit the item started from must be in it.
  const sameDir = (await real(dirs.value.commonDir)) === repo.gitDir;
  const hasBase = sameDir && worktree.baseCommit !== "" && (await git.revParse(repo.path, `${worktree.baseCommit}^{commit}`)).ok;
  if (!hasBase) return refuse("remove", "the repo's folder does not hold the repo that was removed");
  const folder = await checkWorktreeFolder({ path: repo.path, baseBranch: "", worktreeFolder: root }, { create: false });
  // The message of the check names a path: the engineer gets the fact, not the path.
  if (!folder.ok) return refuse("folder", "the repo's worktree folder passes through a link or is not a plain folder");
  return discardWorktree(git, repo.path, worktree, { within: folder.value });
}

const ADD_AGAIN = "Add the repo again, then discard.";
