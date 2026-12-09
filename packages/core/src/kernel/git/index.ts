// kernel/git: every git call Tokama makes, hardened so that a repo's config, hooks and attributes
// (written by an agent or shipped in a cloned repo) never make it run code. Not a sandbox.
export {
  ATTR_SOURCE_GIT_VERSION,
  DIFF_SAFE,
  GIT_ENV,
  GIT_SAFE_CONFIG,
  MERGE_BASE_GIT_VERSION,
  MIN_GIT_VERSION,
  NO_LAZY_FETCH_GIT_VERSION,
  SNAPSHOT_LIMITS,
  createGit,
  supportsNoLazyFetch,
  parseGitVersion,
  parseDiffRaw,
  parseDiffTreeRaw,
  parseNumstat,
  parseNumstatRenames,
  parseStatus,
  parseWorktreeList,
  type CrlfConfig,
  type DiffEntry,
  type Git,
  type GitView,
  type GitDirs,
  type GitError,
  type GitErrorReason,
  type GitOptions,
  type GitResult,
  type MergeTreeResult,
  type NumstatEntry,
  type SnapshotLimits,
  type SnapshotSkip,
  type SnapshotSkips,
  type StagedTree,
  type SubmoduleState,
  type StatusEntry,
  type TreeChange,
  type WorktreeEntry,
} from "./git.js";
export { blobHasher } from "./objects.js";
export type { ForgedObject, ObjectKind } from "./objects.js";
export { GITDIR_PREFIX, decodeUtf8, gitFileTarget, realGitPath } from "./git-file.js";
export { IDENTITY_FIX, IDENTITY_UNKNOWN, isIdentityMessage } from "./identity.js";
