// The item's commit on its branch, in two parts around the checks:
// - `stageItem` before the checks: stages every change and fixes the tree (`write-tree`);
// - `commitItem` after they pass: commits exactly that tree on the base commit (`commit-tree`)
//   and moves the branch only if it still points at the base commit.
// Files a check writes after the tree was fixed never reach the commit. Every call goes through
// the hardened git wrapper (no hooks, no signing). Message: a short `tokama: <title>` subject, the
// item's full request, and a `Tokama-Item: <id>` trailer as the last paragraph.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import { cutText } from "../../kernel/text/index.js";
import { removeSandboxPlaceholders } from "./placeholders.js";
import type { ItemWorktree } from "./worktree.js";

export type CommitErrorReason = "nothing-to-commit" | "embedded-repo" | "index-bits" | "git";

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

/** At most SUBJECT_MAX characters, cut between graphemes, `…` when cut; no space before the `…`. */
function cutSubject(line: string): string {
  const cut = cutText(line, SUBJECT_MAX);
  // No space before the mark.
  return cut === line ? line : cut.replace(/\s+(?=…$)/, "");
}

const gitFailure = (error: { readonly message: string }): Result<never, CommitError> => err({ reason: "git", message: error.message });

const NAMED_MAX = 5;

/**
 * The index paths that would make the staged tree differ from the files on disk: `add` keeps the
 * index's content for a path flagged skip-worktree or assume-unchanged, while the checks read the
 * file. A flagged path is one of them when it was not flagged at Start, or when a file is there now
 * (a path flagged at Start, as in a repo that was sparse then, is fine while nothing is on disk).
 */
async function hiddenPaths(git: Git, worktreePath: string, flaggedAtStart: ReadonlySet<string>): Promise<Result<string[], CommitError>> {
  const flagged = await git.indexBits(worktreePath);
  if (!flagged.ok) return gitFailure(flagged.error);
  const hidden: string[] = [];
  for (const path of flagged.value) {
    if (!flaggedAtStart.has(path) || (await lstat(join(worktreePath, ...path.split("/"))).then(() => true, () => false))) hidden.push(path);
  }
  return ok(hidden);
}

/**
 * Stages every change in the worktree; returns the tree id to commit once the checks pass. On
 * Linux it first removes the placeholders a killed sandboxed call left behind. `flaggedAtStart` is
 * the set of paths that `indexBits` listed when the item started. Refused (`index-bits`) when a
 * flagged path would keep the staged tree from matching the files the checks read.
 */
export async function stageItem(git: Git, worktreePath: string, flaggedAtStart: ReadonlySet<string> = new Set()): Promise<Result<string, CommitError>> {
  await removeSandboxPlaceholders(git, worktreePath);
  const hidden = await hiddenPaths(git, worktreePath, flaggedAtStart);
  if (!hidden.ok) return hidden;
  if (hidden.value.length > 0) {
    const named = hidden.value.slice(0, NAMED_MAX).join(", ");
    const more = hidden.value.length > NAMED_MAX ? ` and ${hidden.value.length - NAMED_MAX} more` : "";
    return err({
      reason: "index-bits",
      message: `git's index flags (skip-worktree, assume-unchanged, sparse checkout) would keep changes of ${named}${more} out of the commit: clear them (git update-index --no-skip-worktree --no-assume-unchanged, or git sparse-checkout disable), then check again`,
    });
  }
  // `add -A` would record a new repo inside the worktree (git lists it as an untracked folder) as a
  // bare commit pointer, and every later `status` or `add` would enter it and run its own filter
  // drivers. A nested repo already in the index (a submodule that setup filled) stays as it is.
  const status = await git.status(worktreePath);
  if (!status.ok) return gitFailure(status.error);
  const embedded = status.value.filter((entry) => entry.index === "?" && entry.path.endsWith("/")).map((entry) => entry.path);
  if (embedded.length > 0) {
    return err({ reason: "embedded-repo", message: `the worktree has a new repo inside it (${embedded.join(", ")}): remove it or ignore it` });
  }
  const added = await git.addAll(worktreePath);
  if (!added.ok) return gitFailure(added.error);
  const tree = await git.writeTree(worktreePath);
  return tree.ok ? ok(tree.value) : gitFailure(tree.error);
}

/** Commits `tree` (from `stageItem`) on the item branch, parent the base commit; returns the commit id. */
export async function commitItem(
  git: Git,
  worktreePath: string,
  worktree: Pick<ItemWorktree, "branch" | "baseCommit">,
  item: { readonly id: ItemId; readonly title: string; readonly text: string; readonly tree: string },
): Promise<Result<string, CommitError>> {
  const baseTree = await git.revParse(worktreePath, `${worktree.baseCommit}^{tree}`);
  if (!baseTree.ok) return gitFailure(baseTree.error);
  if (baseTree.value === item.tree) return err({ reason: "nothing-to-commit", message: "the staged tree has no changes" });
  const commit = await git.commitTree(worktreePath, item.tree, worktree.baseCommit, commitMessage(item.id, item.title, item.text));
  if (!commit.ok) return gitFailure(commit.error);
  // Refused if anything moved the branch since the item started.
  const moved = await git.updateRef(worktreePath, `refs/heads/${worktree.branch}`, commit.value, worktree.baseCommit);
  return moved.ok ? ok(commit.value) : gitFailure(moved.error);
}
