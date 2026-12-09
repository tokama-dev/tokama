// Public surface of the worktrees slice.
export { commitItem, commitMessage, resetWorktreeIndex, stageItem, SUBMODULE_FAILURE_MARKS, type CommitError, type CommitErrorReason, type SetupFile, type SubmoduleRecord } from "./commit.js";
export { buildDiff, gitQuoted, treeDiff, type DiffError, type TreeDiff } from "./diff.js";
export { createTrialWorktree, removeTrialWorktree, trialFolderName, trialWorktreePath } from "./trial.js";
export { worktreeSnapshot, type FileSnapshot, type FileState } from "./snapshot.js";
export { createScratchFolder, removeScratchFolder, scratchExists, scratchPath, scratchRootOf, type ScratchError } from "./scratch.js";
export { changedFileCount, checkReadCopy, createReadCopy, readCopyPath, removeItemFolder, removeReadCopy, restoreReadCopy, type ReadCopy, type ReadCopyState } from "./read-copy.js";
export {
  checkWorktreeFolder,
  createWorktree,
  discardRemovedWorktree,
  discardWorktree,
  findItemWorktree,
  itemBranch,
  pointsHome,
  removeWorktree,
  restoreWorktree,
  shortItemId,
  worktreePath,
  type ItemWorktree,
  type RemovedWorktreeRepo,
  type WorktreeError,
  type WorktreeErrorReason,
  type WorktreeRepo,
} from "./worktree.js";
export { mergeItem, mergeMessage, originPushUrl, pushItem, type MergeError, type MergeResult } from "./finish.js";
export { ghStatus, openPullRequest, pullRequestState, readPullRequestState, type GhOptions, type GhStatus, type PullRequestInput } from "./pull-request.js";
export { hostedRepo, overSsh, pushTarget, recordableRemote, withoutUserInfo, type HostedRepo } from "./remote.js";
