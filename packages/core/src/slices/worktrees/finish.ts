// Finish actions on a done item's commit, each a change outside the worktree:
// - `mergeItem` merges the commit into the base branch of the engineer's own checkout: only on
//   that branch, only with no uncommitted changes, and only a fast-forward or a merge without
//   conflicts. The merge is made in the object store (`merge-tree`, `commit-tree`) and the
//   checkout only moves forward to it, so a refusal leaves the checkout as it was. Nothing is
//   stashed or switched. Then the worktree and branch are removed.
//   A merge that is not a fast-forward is made twice, on the commit the item started from: once
//   from objects that were hashed to their ids and once from the repo's own folder, and the merge
//   commit is made only when both give the same clean tree (see `Git.mergeTreeChecked`). Git
//   does not check an object against its id, so a forged object could otherwise drop a change.
//   After the checkout moves, the files the move wrote are hashed and compared with the merge's blobs
//   (see `differingFiles`); a difference is the result's `warning`, since the merge is done.
//   A commit that `isAncestor` finds in the base branch is cleaned up only when the commits between it
//   and the base tip were hashed and lead from one to the other (`Git.ancestryProven`), because the walk
//   reads parent lines that nothing hashed.
// - `pushItem` pushes the commit to the item branch on origin, only while origin points where it
//   did when the worktree was made.
// Each can run again after a crash: a commit already in the base branch is merged, a branch
// already pushed pushes again as a no-op. Messages are plain words without absolute paths.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { FinishRefusal, ItemId } from "../../kernel/schemas/index.js";
import { cutText } from "../../kernel/text/index.js";
import { overSsh, recordableRemote } from "./remote.js";
import { resetWorktreeIndex, stageItem, type SetupFile } from "./commit.js";
import { differingFiles, type CheckoutCheck } from "./checkout-check.js";
import { removeWorktree, worktreePath, type ItemWorktree, type WorktreeRepo } from "./worktree.js";

/** Why a merge did not happen; `reason` when it is a case the engineer fixes in the checkout. */
export interface MergeError {
  readonly message: string;
  readonly reason?: FinishRefusal;
}

const refuse = (reason: FinishRefusal, message: string): Result<never, MergeError> => err({ reason, message });
const fail = (message: string): Result<never, MergeError> => err({ message });

export interface MergeResult {
  /** The base branch's commit after the merge. */
  readonly commit: string;
  readonly worktreeRemoved: boolean;
  /** Why the worktree or branch was kept. */
  readonly detail?: string;
  /** The merge is done, but a file the checkout took over holds other content than the merge's blob, or could not be read to check it. */
  readonly warning?: string;
}

/** The text of a merge refused because what the merge reads is not what the object ids say. */
const TAMPERED = "The objects behind the merge do not match their ids, so the merge may not be the one the two branches make. Run git fsck in the repo to list them; Tokama does not repair them.";
const SUBJECT_MAX = 100;
const LISTED = 5;
/** The longest a recorded `detail` may be (the item's schema limit). */
const DETAIL_MAX = 500;
const PATH_MAX = 60;

const short = (id: string) => id.slice(0, 7);
const list = (paths: readonly string[]) => `${paths.slice(0, LISTED).join(", ")}${paths.length > LISTED ? ` and ${paths.length - LISTED} more` : ""}`;
const shortRef = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** The merge commit's message: `Merge tokama/<id>: <title>` plus the `Tokama-Item` trailer. */
export function mergeMessage(itemId: ItemId, branch: string, title: string): string {
  const oneLine = title.replace(/[\s\p{Cc}]+/gu, " ").trim();
  const subject = cutText(oneLine, SUBJECT_MAX, { words: true });
  return `Merge ${branch}${subject === "" ? "" : `: ${subject}`}\n\nTokama-Item: ${itemId}\n`;
}

/** Merges the item's commit into the base branch of the checkout at `repo.path`. */
export async function mergeItem(
  git: Git,
  repo: WorktreeRepo,
  worktree: ItemWorktree,
  item: { readonly id: ItemId; readonly title: string; readonly commit: string },
  /** The files the repo's setup command wrote at Start: left in the worktree after the commit, they do not keep it. */
  setupFiles: ReadonlyMap<string, SetupFile> = new Map(),
): Promise<Result<MergeResult, MergeError>> {
  const base = repo.baseBranch;
  const baseRef = `refs/heads/${base}`;
  const baseTip = await git.revParse(repo.path, `${baseRef}^{commit}`);
  if (!baseTip.ok) return fail(`The base branch ${base} is not in the repo: ${baseTip.error.message}`);
  const merged = await git.isAncestor(repo.path, item.commit, baseTip.value);
  if (!merged.ok) return fail(`Cannot read the item's commit ${short(item.commit)}: ${merged.error.message}`);
  if (merged.value) {
    // `isAncestor` walks parent lines that nothing hashed: a forged ancestor could name the item's commit. Nothing is removed
    // unless the commits between the item's commit and the base tip hash to their ids and lead from one to the other.
    const refusal = await ancestryRefusal(git, repo.path, baseTip.value, item.commit);
    if (refusal !== undefined) return fail(cutText(refusal, DETAIL_MAX, { words: true }));
    return cleanUp(git, repo, worktree, item.commit, baseTip.value, setupFiles);
  }

  const tip = await git.revParse(repo.path, `refs/heads/${worktree.branch}`);
  if (!tip.ok) return fail(`The branch ${worktree.branch} is gone and its commit is not in ${base}.`);
  if (tip.value !== item.commit) {
    return fail(`The branch ${worktree.branch} moved since Tokama committed (it is at ${short(tip.value)}, not ${short(item.commit)}). Merge it yourself, or discard it.`);
  }
  const head = await git.currentRef(repo.path);
  if (!head.ok) return fail(`Cannot read which branch your checkout is on: ${head.error.message}`);
  if (head.value !== baseRef) {
    const on = head.value === undefined ? "a detached HEAD" : shortRef(head.value);
    return refuse("other_branch", `Your checkout is on ${on}, not ${base}. Switch it to ${base}, then merge again. Tokama does not switch branches for you.`);
  }
  const status = await git.status(repo.path, { withSubmodules: true });
  if (!status.ok) return fail(`Cannot read your checkout's changes: ${status.error.message}`);
  const changed = status.value.filter((entry) => entry.index !== "?" && entry.index !== "!").map((entry) => entry.path);
  if (changed.length > 0) {
    return refuse("dirty_checkout", `Your checkout has uncommitted changes (${list(changed)}). Commit them or set them aside yourself, then merge again. Tokama never stashes or overwrites them.`);
  }

  // A fast-forward only when the base branch is still at the commit the item started from: the item's commit has that one
  // parent (its bytes were hashed), so no walk through parent lines is needed, and such a walk reads commits nothing hashed.
  let target = item.commit;
  if (baseTip.value !== worktree.baseCommit) {
    if (worktree.baseCommit === "") return fail(`The item has no recorded base commit, so Tokama cannot check a merge of a ${base} that moved on. Merge it yourself, or open a pull request.`);
    // A base branch that was reset or rewritten no longer holds the commit the item started from: the merge would not be the one git makes.
    const holds = await git.isAncestor(repo.path, worktree.baseCommit, baseTip.value);
    if (!holds.ok) return fail(`Cannot compare ${base} with the commit the item started from: ${holds.error.message}`);
    if (!holds.value) return fail(`The branch ${base} no longer holds the commit the item started from (${short(worktree.baseCommit)}): it was reset or rewritten. Merge it yourself, or open a pull request.`);
    const checked = await git.mergeTreeChecked(repo.path, worktree.baseCommit, baseTip.value, item.commit);
    if (!checked.ok) return fail(`Cannot merge in the object store: ${checked.error.message}`);
    const result = checked.value;
    switch (result.kind) {
      case "unsupported":
        return fail(`Your git is older than 2.40, which Tokama needs to check a merge of a ${base} that moved on. Merge it yourself, or open a pull request.`);
      case "other-parent":
        return fail(`The item's commit ${short(item.commit)} is not made on the commit the item started from (${short(worktree.baseCommit)}), so Tokama does not merge it. Merge it yourself, or open a pull request.`);
      case "forged":
      case "differs":
        return fail(`${TAMPERED} Nothing was merged.${result.kind === "forged" ? ` Objects: ${list(result.forged.map((object) => `${object.kind} ${short(object.id)} ${object.path}`))}.` : ""}`);
      case "conflict":
        return refuse("conflict", `The branch conflicts with ${base} in ${list(result.conflicts)}. Tokama merges only without conflicts: merge it yourself, or open a pull request.`);
      case "merged":
        break;
    }
    const commit = await git.commitTree(repo.path, result.tree, [baseTip.value, item.commit], mergeMessage(item.id, worktree.branch, item.title));
    if (!commit.ok) return fail(`Cannot make the merge commit: ${commit.error.message}`);
    target = commit.value;
  }
  // git's fast-forward replaces ignored files without a word (a local `.env`): refuse when any
  // path the merge writes is there already and the base commit does not track it.
  const untracked = await untrackedInTheWay(git, repo.path, baseTip.value, target);
  if (!untracked.ok) return fail(untracked.error);
  if (untracked.value.length > 0) {
    return refuse("files_in_the_way", `Your checkout has untracked or ignored files where the merge writes (${list(untracked.value)}). Move them away, then merge again; Tokama never overwrites them.`);
  }
  // The checkout may have switched branch while the merge was made: read it again right before.
  const still = await git.currentRef(repo.path);
  if (!still.ok || still.value !== baseRef) return fail(`Your checkout left ${base} while Tokama prepared the merge. Nothing was merged; try again.`);
  // git moves the checkout only forward and refuses, without a change, when a local file would be
  // overwritten; a base branch that moved since it was read makes the fast-forward fail too.
  // Read the line-end config before git writes the checkout: it can include a tracked file that the merge rewrites. A failed read gives no excuse.
  const crlfByConfig = await git.crlfFromConfig(repo.path);
  const moved = await git.mergeFastForward(repo.path, target);
  if (!moved.ok) {
    const overwritten = /would be overwritten/.test(moved.error.message);
    return overwritten
      ? refuse("files_in_the_way", `Your checkout has files the merge would overwrite: ${moved.error.message}. Move them away, then merge again.`)
      : fail(`git did not move ${base} forward; your checkout is unchanged: ${moved.error.message}`);
  }
  const after = await git.revParse(repo.path, `${baseRef}^{commit}`);
  if (!after.ok || after.value !== target) {
    return fail(`git moved your checkout, but ${base} is not at the merge (${short(target)}): the checkout changed branch meanwhile. Check your branches; Tokama recorded no merge.`);
  }
  // git wrote the checkout from the object folder, which it does not check against ids: the files the move wrote are hashed here.
  const differing = await differingFiles(git, repo.path, baseTip.value, target, crlfByConfig.ok && crlfByConfig.value);
  const cleaned = await cleanUp(git, repo, worktree, item.commit, target, setupFiles);
  if (!cleaned.ok) return cleaned;
  const warning = differing.ok ? checkoutWarning(differing.value) : cutText(`Tokama could not check the files it wrote in your checkout: ${differing.error}`, DETAIL_MAX);
  return warning === undefined ? cleaned : ok({ ...cleaned.value, warning });
}

/**
 * Undefined when the item's commit is in the history of the base tip through parent lines that were hashed to their ids
 * (`isAncestor` reads others too, and a forged ancestor could name the commit). Otherwise why not; nothing is removed then.
 */
async function ancestryRefusal(git: Git, repoPath: string, tip: string, commit: string): Promise<string | undefined> {
  const proof = await git.ancestryProven(repoPath, commit, tip);
  if (!proof.ok) return `Cannot check that the item's commit ${short(commit)} is in the history of ${short(tip)}: ${proof.error.message}`;
  if (proof.value.kind === "proved") return undefined;
  if (proof.value.kind === "forged") return `${TAMPERED} Nothing was removed. Objects: ${list(proof.value.forged.map((object) => `${object.kind} ${short(object.id)}`))}.`;
  return `Tokama could not confirm that the item's commit ${short(commit)} is in the history of ${short(tip)}: the commits between them do not lead from one to the other. Nothing was merged or removed. Merge it yourself, or discard the item.`;
}

/** The warning after a merge whose checkout files hold other bytes than the merge's blobs, or could not be read to check. */
function checkoutWarning(check: CheckoutCheck): string | undefined {
  const named = (paths: readonly string[]) => list(paths.map((path) => cutText(path, PATH_MAX, { keep: "tail" })));
  const parts = [
    check.differing.length === 0 ? undefined : `Merged, but your checkout has other content than the merge in ${named(check.differing)}. Run git fsck in the repo to list the objects that do not match their ids; Tokama does not repair them.`,
    check.unreadable.length === 0 ? undefined : `${check.differing.length === 0 ? "Merged, but " : ""}Tokama could not read ${named(check.unreadable)} to check it.`,
  ];
  const text = parts.filter((part) => part !== undefined).join(" ");
  return text === "" ? undefined : cutText(text, DETAIL_MAX);
}

/**
 * The paths a move from `from` to `to` writes that exist in the checkout although `from` does not
 * track them: the path itself, or a file where the path needs a folder.
 */
async function untrackedInTheWay(git: Git, repoPath: string, from: string, to: string): Promise<Result<string[], string>> {
  const [names, tracked] = await Promise.all([git.diffNames(repoPath, from, to), git.lsTree(repoPath, from)]);
  if (!names.ok) return err(`Cannot list what the merge changes: ${names.error.message}`);
  if (!tracked.ok) return err(`Cannot list the files of the base branch: ${tracked.error.message}`);
  const known = new Set(tracked.value);
  const found = new Set<string>();
  for (const path of names.value) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join("/");
      const stat = await lstat(join(repoPath, ...parts.slice(0, depth))).catch(() => undefined);
      if (stat === undefined) break;
      const last = depth === parts.length;
      if ((last || !stat.isDirectory()) && !known.has(prefix)) {
        found.add(prefix);
        break;
      }
    }
  }
  return ok([...found].sort());
}

/**
 * True when what the worktree holds, with the files setup left taken out, is exactly the tree of
 * the item's commit: nothing but setup's own files would be lost. A tree that cannot be staged
 * (a nested repo, say) is false.
 */
async function holdsOnlySetupFiles(git: Git, path: string, worktree: ItemWorktree, commit: string, setupFiles: ReadonlyMap<string, SetupFile>): Promise<boolean> {
  if (setupFiles.size === 0 || worktree.baseCommit === "") return false;
  const [staged, committed] = await Promise.all([stageItem(git, path, worktree.baseCommit, new Set(), setupFiles), git.revParse(path, `${commit}^{tree}`)]);
  return staged.ok && committed.ok && staged.value === committed.value;
}

/**
 * Removes the worktree, then the branch while it is still at the merged commit. `worktreeRemoved`
 * is true only when both are gone, so Discard stays on offer for whatever is left.
 */
async function cleanUp(git: Git, repo: WorktreeRepo, worktree: ItemWorktree, commit: string, merged: string, setupFiles: ReadonlyMap<string, SetupFile>): Promise<Result<MergeResult, MergeError>> {
  // The commit made after the checks resets the worktree's index, but that reset can fail (a leftover `index.lock`): try again before the clean check.
  // It changes the index only: a file that a check wrote still makes the removal refuse.
  await resetWorktreeIndex(git, worktreePath(repo.path, worktree));
  let removed = await removeWorktree(git, repo.path, worktree);
  // Files that setup wrote and Tokama left out of the commit on purpose are no reason to keep the worktree.
  if (!removed.ok && (await holdsOnlySetupFiles(git, worktreePath(repo.path, worktree), worktree, commit, setupFiles))) removed = await removeWorktree(git, repo.path, worktree, { force: true });
  if (!removed.ok) {
    return ok({ commit: merged, worktreeRemoved: false, detail: "The worktree was kept: it has files that are not in the commit, or a nested repo. Discard it once you no longer need them." });
  }
  const tip = await git.revParse(repo.path, `refs/heads/${worktree.branch}`);
  if (tip.ok && tip.value !== commit) {
    return ok({ commit: merged, worktreeRemoved: false, detail: `The branch ${worktree.branch} was kept: it has commits that were not merged. Discard it once you no longer need them.` });
  }
  if (tip.ok) {
    const deleted = await git.branchDelete(repo.path, worktree.branch);
    if (!deleted.ok) return ok({ commit: merged, worktreeRemoved: false, detail: `The branch ${worktree.branch} could not be deleted: ${deleted.error.message}` });
  }
  return ok({ commit: merged, worktreeRemoved: true });
}

/**
 * origin's push URL as it is recorded; undefined unless origin pushes to exactly one network URL
 * (a push to several would reach places the pin does not name).
 */
export async function originPushUrl(git: Git, repoPath: string): Promise<Result<string | undefined, string>> {
  const urls = await git.remotePushUrls(repoPath, "origin");
  if (!urls.ok) return err(`Cannot read the origin remote: ${urls.error.message}`);
  return ok(urls.value.length === 1 ? recordableRemote(urls.value[0]!) : undefined);
}

/**
 * Pushes the item's commit to its branch on origin, refused unless origin pushes to exactly one
 * URL and that is the pinned one (git pushes to every pushurl). The push names the remote, not
 * the URL: git reads `remote.<url>.*` for a push to a URL, so a section named by the pinned URL
 * could redirect it, and the URL as written keeps its own credentials. The SSH agent socket goes
 * along only when git really pushes over SSH, after its URL rewrites.
 */
export async function pushItem(
  git: Git,
  repoPath: string,
  input: { readonly commit: string; readonly branch: string; readonly pushUrl: string; readonly sshAuthSock?: string },
): Promise<Result<void, string>> {
  const urls = await git.remotePushUrls(repoPath, "origin");
  if (!urls.ok) return err(`Cannot read the origin remote: ${urls.error.message}`);
  const now = urls.value.map((url) => recordableRemote(url) ?? url);
  // Both sides read the same way: a pin recorded by an older Tokama compares as it does now.
  const pinned = recordableRemote(input.pushUrl);
  if (pinned === undefined || now.length !== 1 || now[0] !== pinned) {
    const where = now.length === 0 ? "nowhere" : now.join(" and ");
    return err(`origin now pushes to ${where}, not only to ${input.pushUrl} as when the item started. Tokama pushes only where the item started.`);
  }
  // With exactly one push URL, origin's resolved URL is the pinned one after git's rewrites.
  const resolved = await git.remoteResolvedPushUrl(repoPath, "origin");
  if (!resolved.ok) return err(`Cannot read where origin pushes: ${resolved.error.message}`);
  const ssh = input.sshAuthSock !== undefined && overSsh(resolved.value);
  const pushed = await git.push(repoPath, "origin", input.commit, input.branch, ssh ? { sshAuthSock: input.sshAuthSock! } : {});
  return pushed.ok ? ok(undefined) : err(`git could not push ${input.branch}: ${pushed.error.message}`);
}
