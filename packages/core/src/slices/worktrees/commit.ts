// The item's commit on its branch, in two parts around the checks:
// - `stageItem` before the checks: stages every change in a new index built from the base tree and fixes the tree (`write-tree`);
// - `commitItem` after they pass: commits exactly that tree on the base commit (`commit-tree`)
//   and moves the branch only if it still points at the base commit.
// Files a check writes after the tree was fixed never reach the commit. Every call goes through
// the hardened git wrapper (no hooks, no signing). Message: a short `tokama: <title>` subject, the
// item's full request, and a `Tokama-Item: <id>` trailer as the last paragraph.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "../../kernel/errno/index.js";
import type { Git, SubmoduleState } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import { cutText } from "../../kernel/text/index.js";
import type { ItemWorktree } from "./worktree.js";

export type CommitErrorReason = "nothing-to-commit" | "embedded-repo" | "ignored-attributes" | "index-bits" | "submodule-changed" | "git";

export interface CommitError {
  readonly reason: CommitErrorReason;
  readonly message: string;
}

const SUBJECT_MAX = 72;
const SUBJECT_PREFIX = "tokama: ";

/**
 * The commit message: a one-line subject, the full request, and the item trailer. The title and
 * the request are the engineer's text and reach git as data only, so neither can add a trailer:
 * - the subject is folded onto one line, so it has no paragraphs;
 * - the request keeps its lines but loses control characters, and ours is the last paragraph, the
 *   only one `git interpret-trailers` reads;
 * - a request line that starts with `---`, or is a scissors line (`# ---- >8 ----`, whatever its
 *   comment character), gets a leading space, because git ignores the text after such a line and
 *   reads no trailers there.
 */
export function commitMessage(itemId: ItemId, title: string, text: string): string {
  const oneLine = title.replace(/[\s\p{Cc}]+/gu, " ").trim();
  let subject = cutSubject(`${SUBJECT_PREFIX}${oneLine === "" ? itemId : oneLine}`);
  // A title that is one huge character cluster leaves nothing but the cut mark.
  if (subject === `${SUBJECT_PREFIX.trimEnd()}…`) subject = `${SUBJECT_PREFIX}${itemId}`;
  const request = text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}]/gu, (c) => (c === "\n" ? c : ""))
    .replace(/^\n+/, "")
    .trimEnd()
    .replace(/^(?=---|.* -{24} >8 -{24}$)/gm, " ");
  return `${subject}\n\n${request === "" ? "" : `${request}\n\n`}Tokama-Item: ${itemId}\n`;
}

/** At most SUBJECT_MAX characters, cut after a whole word, `…` when cut; no space before the `…`. */
function cutSubject(line: string): string {
  const cut = cutText(line, SUBJECT_MAX, { words: true });
  // No space before the mark.
  return cut === line ? line : cut.replace(/\s+(?=…$)/, "");
}

const gitFailure = (error: { readonly message: string }): Result<never, CommitError> => err({ reason: "git", message: error.message });

/**
 * The paths flagged at Start (a repo that was sparse then) that have no file now: the staged index
 * keeps them as the base commit has them, instead of counting them as deleted.
 */
async function absentPaths(worktreePath: string, flaggedAtStart: ReadonlySet<string>): Promise<string[]> {
  // A sparse checkout flags whole folders' worth of files: one `lstat` of an absent folder answers for every path below it.
  const folders = new Map<string, boolean>();
  const onDisk = async (path: string): Promise<boolean> => {
    // A name that is not UTF-8 reads back as U+FFFD, and `lstat` of that name finds nothing: it is unknown, so it counts as there: it is not skipped, and if no file is there the tree shows it as deleted, in the diff.
    if (path.includes("�")) return true;
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) {
      const folder = parts.slice(0, end).join("/");
      let there = folders.get(folder);
      if (there === undefined) {
        there = await lstat(join(worktreePath, folder)).then(() => true, (cause: unknown) => !(hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR")));
        folders.set(folder, there);
      }
      if (!there) return false;
    }
    return lstat(join(worktreePath, ...parts)).then(() => true, () => false);
  };
  const absent: string[] = [];
  for (const path of flaggedAtStart) {
    if (!(await onDisk(path))) absent.push(path);
  }
  return absent;
}

/**
 * Stages every change in the worktree; returns the tree id to commit once the checks pass. The
 * tree comes from a new index file that starts at the tree of `baseCommit` and holds no stat data,
 * so every file on disk is hashed again: nothing in the worktree's own index (stat data, flags,
 * cached trees) can keep old content out of the tree, whatever a setup script or an agent did to it.
 * `flaggedAtStart` is the set of paths that `indexBits` listed when the item started; those with no file now stay in
 * the tree as the base commit has them. A flagged path that has a file now is staged like any other
 * path, so no refusal is needed for it. `setupFiles` are the files the repo's setup command wrote at
 * Start: those still as setup left them are put back to the base commit's in the tree.
 */
export async function stageItem(
  git: Git,
  worktreePath: string,
  baseCommit: string,
  flaggedAtStart: ReadonlySet<string> = new Set(),
  setupFiles: ReadonlyMap<string, SetupFile> = new Map(),
  submodules?: SubmoduleRecord,
): Promise<Result<string, CommitError>> {
  // `add -A` would record a new repo inside the worktree (git lists it as an untracked folder) as a
  // bare commit pointer, and every later `status` or `add` would enter it and run its own filter
  // drivers. A nested repo already in the base commit (a submodule that setup filled) stays as it is,
  // and so does a change inside its folder: it can never be in the commit, so the step fails instead.
  const staged = await git.stageTree(worktreePath, baseCommit, await absentPaths(worktreePath, flaggedAtStart));
  if (!staged.ok) return gitFailure(staged.error);
  if (staged.value.kind === "embedded") {
    return err({ reason: "embedded-repo", message: `the worktree has a new repo inside it (${staged.value.paths.join(", ")}): remove it or ignore it` });
  }
  if (staged.value.kind === "ignored-attributes") {
    return err({ reason: "ignored-attributes", message: `git would read a .gitattributes file here differently at staging and at Finish (${staged.value.paths.join(", ")}): it is ignored, flagged skip-worktree, a symbolic link, or spelled in another case than .gitattributes. Remove or rename it, or stop ignoring it` });
  }
  const changed = submoduleChange(staged.value.nested, submodules);
  if (changed !== undefined) return err(changed);
  return withoutSetupFiles(git, worktreePath, baseCommit, staged.value.tree, setupFiles);
}

/**
 * The state of each submodule folder as the item recorded it. `atStart` is path → state, and
 * undefined when the item has no readable record. `under` is the worktree's folder, relative to the
 * repo: the messages name each submodule folder in full, so the engineer can find it.
 */
export interface SubmoduleRecord {
  readonly atStart: ReadonlyMap<string, string> | undefined;
  readonly under: string;
}

/** Starts the message of a changed submodule folder: also how the run loop finds it in an attempt's detail. Only this failure goes to the agent; the others are for the engineer. */
export const SUBMODULE_CHANGED_MARK = "files changed inside submodule";

/**
 * The first submodule folder that cannot be committed as it is: its state differs from the record,
 * or the record has no entry for it, or there is no record. Fails closed. Undefined when the
 * record is not asked for. Files that an ignore rule matches, tracked or not, are not covered (see
 * `Git.submoduleStates`).
 */
function submoduleChange(nested: readonly SubmoduleState[], record: SubmoduleRecord | undefined): CommitError | undefined {
  if (record === undefined || nested.length === 0) return undefined;
  const fail = (message: string): CommitError => ({ reason: "submodule-changed", message });
  if (record.atStart === undefined) {
    return fail("the item has no readable record of its submodule folders, and a retry cannot make one: stop this item and start it again");
  }
  for (const { path, state } of nested) {
    const folder = cutText(`${record.under}/${path}`, 300);
    const before = record.atStart.get(path);
    if (before === undefined) return fail(`submodule ${folder} is not in the record of its submodule folders: stop this item and start it again`);
    if (before === state) continue;
    return fail(
      before === "empty"
        ? `submodule ${folder} was filled in after Start: put the command that fills it in the repo's setup command and start the item again, or Stop`
        : `${SUBMODULE_CHANGED_MARK} ${folder}: Tokama does not commit inside a submodule. Undo the changes in ${folder}, or Stop`,
    );
  }
  return undefined;
}

/** A file the repo's setup command wrote at Start: its mode and blob then (null blob: it removed the file). */
export interface SetupFile {
  readonly mode: string;
  readonly blob: string | null;
}

/**
 * The tree with the files setup wrote taken back to the base commit's, so they are not the item's
 * change. A path counts as setup's only while the tree still has exactly what setup left there:
 * a file the agent edited since, or that a later setup run wrote differently because the agent
 * changed what it installs from, stays in the change.
 */
async function withoutSetupFiles(git: Git, worktreePath: string, baseCommit: string, tree: string, setupFiles: ReadonlyMap<string, SetupFile>): Promise<Result<string, CommitError>> {
  if (setupFiles.size === 0) return ok(tree);
  const changes = await git.diffTreeRaw(worktreePath, baseCommit, tree);
  if (!changes.ok) return gitFailure(changes.error);
  const theirs = changes.value.filter((c) => {
    const wrote = setupFiles.get(c.path);
    // A `.gitattributes` that setup wrote stays in the change: `add` read it from the worktree, so a base copy put back here would make Finish apply other attributes than staging did.
    if (c.path.slice(c.path.lastIndexOf("/") + 1).toLowerCase() === ".gitattributes") return false;
    return wrote !== undefined && wrote.blob === c.newBlob && wrote.mode === c.newMode;
  });
  if (theirs.length === 0) return ok(tree);
  const undone = await git.undoChanges(worktreePath, tree, theirs);
  return undone.ok ? ok(undone.value) : gitFailure(undone.error);
}

/**
 * Puts the worktree's own index at its HEAD, which `stageItem` left at the base commit, so `status`
 * there lists only what is not in the commit. A failure (a leftover `index.lock`, say) is reported
 * to `log` and returned: the index then still shows the item's change reversed as staged. The
 * finisher resets again before it removes the worktree, so this does not lose work.
 */
export async function resetWorktreeIndex(git: Git, worktreePath: string, log?: (text: string) => void): Promise<boolean> {
  const reset = await git.resetIndex(worktreePath);
  if (!reset.ok) log?.(`the worktree's index was not reset to the commit: ${reset.error.message}`);
  return reset.ok;
}

/**
 * Commits `tree` (from `stageItem`) on the item branch, parent the base commit; returns the commit
 * id. A failed reset of the worktree's index afterwards does not fail the commit: it goes to `log`.
 */
export async function commitItem(
  git: Git,
  worktreePath: string,
  worktree: Pick<ItemWorktree, "branch" | "baseCommit">,
  item: { readonly id: ItemId; readonly title: string; readonly text: string; readonly tree: string },
  log?: (text: string) => void,
): Promise<Result<string, CommitError>> {
  const baseTree = await git.revParse(worktreePath, `${worktree.baseCommit}^{tree}`);
  if (!baseTree.ok) return gitFailure(baseTree.error);
  if (baseTree.value === item.tree) return err({ reason: "nothing-to-commit", message: "the staged tree has no changes" });
  const commit = await git.commitTree(worktreePath, item.tree, worktree.baseCommit, commitMessage(item.id, item.title, item.text));
  if (!commit.ok) return gitFailure(commit.error);
  // Refused if anything moved the branch since the item started.
  const moved = await git.updateRef(worktreePath, `refs/heads/${worktree.branch}`, commit.value, worktree.baseCommit);
  if (!moved.ok) return gitFailure(moved.error);
  // Staging leaves the worktree's own index at the base commit, so `status` there would list the whole change as staged.
  await resetWorktreeIndex(git, worktreePath, log);
  return ok(commit.value);
}
