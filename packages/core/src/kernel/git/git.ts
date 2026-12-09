import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { sha256Hex } from "../hash/index.js";
import { systemClock, type Clock } from "../clock/index.js";
import { errnoCode, hasCode } from "../errno/index.js";
import { GITDIR_PREFIX, decodeUtf8, gitFileTarget, realGitPath } from "./git-file.js";
import { err, ok, type Result } from "../result/index.js";
import type { ProcessRunner } from "../process/index.js";
import { DIFF_LIMITS } from "../schemas/diff.js";
import { blobHasher, commitParents, forgedObjects, planCommits, planMerge, planObjects, planWritten, readObjects, TREE_MODE, type ForgedObject, type ObjectPlan, type ObjectReading } from "./objects.js";

// A repo's config, hooks and attributes may be written by an agent or come from a cloned repo.
// None of them may make Tokama's own git calls run code. Every call gets these settings:
// no fsmonitor, no hooks, no external diff, no pager, no signing (a signing agent would block an
// unattended run on a prompt), and no automatic gc (it can daemonize and outlive the call).
export const GIT_SAFE_CONFIG: readonly string[] = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "diff.external=",
  "core.pager=cat",
  "commit.gpgsign=false",
  "tag.gpgsign=false",
  "gc.auto=0",
  "maintenance.auto=false",
  // `objects/info/commit-graph` is not checksummed on read: a forged one gives a commit another root tree or other parents.
  "core.commitGraph=false",
  // GIT_GRAFT_FILE (see GIT_ENV) makes git print a deprecation hint, which would hide a command's own error message.
  "advice.graftFileDeprecated=false",
];

/**
 * Added to every call except `push`: no network or remote-helper transport. Local calls never need
 * one, and on git older than 2.44 (which may ignore GIT_NO_LAZY_FETCH) a missing object in a
 * partial clone would otherwise be fetched through the repo's own remote config (uploadpack,
 * sshCommand, credential helper). The environment variable is the one that holds: git reads
 * `protocol.<name>.allow` before `protocol.allow`, so a repo's own config (`protocol.file.allow=always`)
 * overrides the setting, but not GIT_ALLOW_PROTOCOL.
 */
const NO_TRANSPORT = "protocol.allow=never";
/** A push URL with no remote helper behind it: a push to it fails at once. */
const BLOCKED_PUSH_URL = "tokama-no-push://blocked";
/** The starts of the URLs a push goes to: a path, a `file`, `http(s)`, `ssh`, `git`, `git+ssh` or `ssh+git` URL, and the `git@host:path` form. Other scp-like forms (an ssh alias, another user) are covered by each remote's own `host:` prefix. */
const PUSH_URL_PREFIXES = ["/", "file://", "https://", "http://", "ssh://", "git://", "git+ssh://", "ssh+git://", "git@"];
const NO_TRANSPORT_ENV: Readonly<Record<string, string>> = { GIT_ALLOW_PROTOCOL: "none" };
/**
 * On every diff form: no external diff driver (diff.<driver>.command), no textconv, no color, and
 * a nested repo shown as a commit range only (`diff.submodule=diff` would run a diff inside it,
 * with that repo's own drivers).
 */
export const DIFF_SAFE: readonly string[] = ["--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short"];

/**
 * On the tree-to-tree diffs that build the approval diff and the protected-file check: a changed
 * nested-repo pointer is always listed, whatever `diff.ignoreSubmodules`, `submodule.<name>.ignore`
 * or `.gitmodules` say. Not part of DIFF_SAFE: the worktree `diff` would then show dirty nested repos.
 */
const WITH_SUBMODULES = "--ignore-submodules=none";

/** On `status` of an agent's worktree: git runs no `status` inside a nested repo (see GIT_ENV). */
const NO_SUBMODULES = "--ignore-submodules=all";

/**
 * Rename detection on, whatever the repo config says, in git's own file order (no orderFile) and
 * over the whole tree (no diff.relative), so every diff form lists the same files in the same order.
 */
const RENAMES: readonly string[] = ["--find-renames", "-O/dev/null", "--no-relative"];

/**
 * `--attr-source` needs 2.41 (2.40 rejects it as an unknown option). From that git on, the tree-to-tree
 * diffs that show a change to the engineer or count it read the attributes (`-diff`, `binary`) from
 * the earlier tree, never from the worktree or the later tree, so a `.gitattributes` the change adds
 * cannot hide lines of it. Older git runs those diffs without it; the `git_attributes` flag then
 * warns about the changed file.
 */
export const ATTR_SOURCE_GIT_VERSION = { major: 2, minor: 41 } as const;

/**
 * The oldest git the wrapper supports. `merge-tree --write-tree --name-only --no-messages -z`
 * needs 2.38; no other call needs more (`worktree list -z` needs 2.36, `rev-parse --path-format`
 * 2.31).
 */
export const MIN_GIT_VERSION = { major: 2, minor: 38 } as const;

/** `merge-tree --merge-base=<commit>` needs 2.40; `mergeTreeChecked` names the base of the merge, so an older git cannot make it. */
export const MERGE_BASE_GIT_VERSION = { major: 2, minor: 40 } as const;

/**
 * GIT_NO_LAZY_FETCH needs 2.44. Older git ignores it, so in a partial clone a local call could
 * fetch a missing object through the repo's remote config. See `partialClone`.
 */
export const NO_LAZY_FETCH_GIT_VERSION = { major: 2, minor: 44 } as const;

/**
 * Variables added to the process runner's allowlisted environment. Git never prompts; editor and
 * askpass variables are not in the allowlist, so they never reach git. No lazy fetch: in a partial
 * clone, a missing object would otherwise make a local call (diff, worktree add) fetch it through
 * the repo's remote config (uploadpack, sshCommand, credential helper). Such a call fails instead
 * (git 2.44 or newer; older git is refused on a partial clone, and NO_TRANSPORT backs this up).
 *
 * Known gap (#25): a repo nested in the worktree (an embedded repo or submodule) has its own config.
 * git runs `status` (or a worktree `diff`) inside it as a child process, which gets the settings
 * above but not that repo's filter overrides, so a filter configured there can run. The calls
 * that read an agent's worktree pass `--ignore-submodules` so that git never does.
 *
 * No optional locks: `status` polled while an agent works would otherwise refresh the index and
 * take its lock, and an agent's own git call could then fail on index.lock.
 *
 * No replace objects: an agent with a shell can add a ref under `refs/replace/` that makes git read
 * a changed blob, tree or commit as other content. Every diff, staged tree, commit and restore
 * would then show or write what the ref names, not the real object. The ref stays in the repo;
 * git just never reads it.
 *
 * No grafts: `info/grafts` can give a commit other parents, and `GIT_NO_REPLACE_OBJECTS` does not switch it off.
 */
export const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
};

const FILTER_KEYS = ["clean", "smudge", "process"] as const;

/**
 * Commands that skip the config probe that switches off the repo's filter drivers, merge drivers
 * and config hooks, which saves one git process per call. A command is on the list only if it
 * never reads work-tree files through a filter, never merges and never fires a hook event. A call
 * that starts with an option (`-c`, `--work-tree`, `--attr-source`) is always probed, because only
 * `args[0]` is checked. A new entry needs a real-git test with a clean filter, a merge driver and
 * a config hook that none of them runs. Not `write-tree` or `ls-files`: they compare index
 * entries with files and can run a clean filter. Exported for the test that holds a real-git case
 * for each entry; no other code reads it from here.
 */
export const NO_DRIVER_COMMANDS: ReadonlySet<string> = new Set(["rev-parse", "for-each-ref", "config"]);

/** A probe result is reused for at most this long. */
const PROBE_MAX_AGE_MS = 60_000;
/** Each config file the probe cache fingerprints may be at most this big; a bigger one is never cached. */
const PROBE_FILE_MAX_BYTES = 256 * 1024;
/** Repos whose probe result is kept per `createGit` instance. */
const PROBE_CACHE_SIZE = 64;
/** A full SHA-1 or SHA-256 object id. */
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A full object id followed by `^{tree}`. */
const FULL_ID_TREE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\^\{tree\}$/;
/** `<commit>^{tree}` answers and nested-repo lists kept per `createGit` instance. */
const OBJECT_CACHE_SIZE = 256;

/** What `Git.crlfFromConfig` reads: whether config writes CRLF for `text` paths, and where `core.attributesFile` points. */
export interface CrlfConfig {
  readonly crlf: boolean;
  /** Absolute path git reads attributes from: `core.attributesFile`, or the default under HOME when it is not set. */
  readonly attributesFile: string | undefined;
  /** Absolute paths of the files the values came from and of the files an `include.path` or `includeIf.*.path` names. */
  readonly included: readonly string[];
}

/** A prefix git accepts on a path in config: the file may be missing. */
const OPTIONAL_PATH = ":(optional)";

export type GitErrorReason =
  /** git did not start (not installed, bad cwd). */
  | "spawn-error"
  | "timed-out"
  /** git exited non-zero. */
  | "failed"
  /** An argument was refused before git ran (e.g. it starts with "-" and would be read as an option). */
  | "invalid-argument"
  /**
   * The repo config names a filter driver that cannot be disabled safely, or a required one that
   * git refused to skip; no filter ran.
   */
  | "unsafe-config"
  /** git is older than MIN_GIT_VERSION, or its version could not be read. */
  | "unsupported-version";

export interface GitError {
  readonly reason: GitErrorReason;
  /** The git arguments after the safe config, e.g. ["commit", "-q", ...]. */
  readonly args: readonly string[];
  readonly exitCode: number | null;
  /** git's stderr (capped) or the refusal message. */
  readonly message: string;
  /** git's stdout (capped), when git ran and failed: some commands report their result there. */
  readonly stdout?: string;
  /** For `unsupported-version`: what `git --version` printed, e.g. "git version 2.37.1". */
  readonly found?: string;
}

export type GitResult<T> = Result<T, GitError>;

/** One `git status --porcelain -z` entry. */
export interface StatusEntry {
  /** Index status letter (porcelain v1 X). */
  readonly index: string;
  /** Worktree status letter (porcelain v1 Y). */
  readonly worktree: string;
  readonly path: string;
  /** Source path of a rename or copy. */
  readonly origPath?: string;
}

/** One `git diff --numstat` line. Counts are null for binary files. */
export interface NumstatEntry {
  readonly path: string;
  readonly added: number | null;
  readonly removed: number | null;
}

/** One entry of `git diff-tree --raw`: a path that differs between two trees. */
export interface TreeChange {
  /** The path as UTF-8; a name with bytes that are not UTF-8 reads back with U+FFFD in them. */
  readonly path: string;
  /** The exact bytes of the path, set only when `path` lost some (U+FFFD in place of bytes that are not UTF-8). */
  readonly raw?: Buffer;
  /** A added, D deleted, M modified, T type changed. */
  readonly status: string;
  /** "000000" and null blob on the side where the path does not exist. */
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string | null;
  readonly newBlob: string | null;
}

/** One path that differs between two trees, renames found, with its line counts. */
export interface DiffEntry {
  /** A added, D deleted, M modified, R renamed, T type changed. */
  readonly status: string;
  readonly path: string;
  /** For a rename: the path in `from`. */
  readonly oldPath?: string;
  /** null for a binary file. */
  readonly added: number | null;
  readonly removed: number | null;
}

export interface WorktreeEntry {
  readonly path: string;
  /** Absent in a bare repo or before the first commit. */
  readonly head?: string;
  /** Full ref, e.g. refs/heads/main; absent when detached. */
  readonly branch?: string;
  readonly detached: boolean;
  readonly bare: boolean;
}

export interface SnapshotLimits {
  /** An untracked file larger than this is left out. */
  readonly fileBytes: number;
  /** Untracked files taken into the tree; the rest are left out. */
  readonly files: number;
  /** Bytes of the untracked files taken into the tree; a file that would pass it is left out. */
  readonly totalBytes: number;
}

export const SNAPSHOT_LIMITS: SnapshotLimits = { fileBytes: 100 * 1024 ** 2, files: 10_000, totalBytes: 1024 ** 3 };

/** Untracked files `snapshotTree` left out: `big` is over the size limit, `many` is past the count or total limit, `unread` could not be examined (its size is 0). */
export interface SnapshotSkip {
  readonly path: string;
  readonly bytes: number;
  readonly why: "big" | "many" | "unread";
}

export interface SnapshotSkips {
  /** The first few, in git's order. */
  readonly listed: readonly SnapshotSkip[];
  /** All left out, listed or not. */
  readonly count: number;
}

/**
 * What is inside the folder of a nested repo (a submodule) of the base tree: `empty` (missing, or no entry), `other` (a file, a link, or a folder that cannot be read),
 * or a digest of the files in it (see `Git.submoduleStates`).
 */
export interface SubmoduleState {
  readonly path: string;
  readonly state: string;
}

/**
 * What `stageTree` returns: the tree and the state of each submodule folder, or what kept it from staging: the new
 * nested repos, or the `.gitattributes` files that the tree will not hold (ignored, or skip-worktree) although git read them.
 */
export type StagedTree =
  | { readonly kind: "staged"; readonly tree: string; readonly nested: readonly SubmoduleState[] }
  | { readonly kind: "embedded"; readonly paths: readonly string[] }
  | { readonly kind: "ignored-attributes"; readonly paths: readonly string[] };

/** Skipped files named one by one in `SnapshotSkips.listed`: as many as the diff reply can name. */
const SNAPSHOT_LISTED = DIFF_LIMITS.skipped;

/** The calls that show a change, on one commit and one tree, reading only objects that were hashed (see `Git.diffTreeChecked`). Same signatures as `Git`. */
export type GitView = Pick<Git, "diffFiles" | "diffPatch" | "diffTrees" | "catBlob" | "revParse" | "lsRoot">;

export interface Git {
  /**
   * `status --porcelain -z --untracked-files=all`. Nested repos are not entered: git would run
   * `status` inside them as a child process, with that repo's own filter drivers, outside any
   * sandbox. An untracked nested repo is one entry whose path ends in "/".
   * `withSubmodules` also lists a nested repo's changed pointer and dirty state: only for a
   * checkout that is the engineer's own, never an agent's worktree.
   */
  status(repo: string, options?: { readonly withSubmodules?: boolean }): Promise<GitResult<StatusEntry[]>>;
  /** `for-each-ref refs/heads`: the local branch names, without `refs/heads/` (so a tag named `main` does not turn `main` into `heads/main`). */
  branches(repo: string): Promise<GitResult<string[]>>;
  /** `for-each-ref refs/heads refs/tags`: full ref name to the object id it points at (an annotated tag's own object), or "<id> -> <ref>" for a ref that is a link to another. */
  refs(repo: string): Promise<GitResult<ReadonlyMap<string, string>>>;
  /** `for-each-ref refs/replace` in the git dir `repo` names (a `.git` folder, not a working folder): the name after `refs/replace/` to the object the ref names, loose or packed. */
  replaceRefs(repo: string): Promise<GitResult<ReadonlyMap<string, string>>>;
  /**
   * `symbolic-ref -q refs/remotes/<remote>/HEAD`: the branch the remote's HEAD points at as last
   * recorded in this repo (e.g. `main`); undefined when it is not set. Nothing is fetched.
   */
  remoteHead(repo: string, remote: string): Promise<GitResult<string | undefined>>;
  /** `rev-parse --show-toplevel`: the folder git treats as the work tree of `repo`. */
  topLevel(repo: string): Promise<GitResult<string>>;
  /** `init -q -b <branch>`: a new repo in `repo`, which must exist. */
  init(repo: string, branch: string): Promise<GitResult<void>>;
  /**
   * `add -A`, except that every nested repo already in the index (mode 160000) stays as the index
   * has it: its pointer is not moved and git does not enter it. A new nested repo (untracked) is
   * still recorded; the caller refuses it first.
   */
  addAll(repo: string): Promise<GitResult<void>>;
  /**
   * `ls-files -v -z`, the paths whose index entry carries the skip-worktree flag (`sparse-checkout`
   * sets it, so does `update-index --skip-worktree`) or the assume-unchanged flag. `add` leaves such
   * a path as the index has it, whatever the file on disk holds. Relative to `repo`, "/" separators,
   * each once. The same call lists the nested repos (mode 160000) of the index as `gitlinks`, so
   * asking for them costs no process.
   */
  indexBits(repo: string): Promise<GitResult<{ paths: string[]; gitlinks: string[] }>>;
  /**
   * What is in the folder of each listed nested repo of `repo`, without running git inside it (its
   * index, config and objects are what an agent can write). A filled folder gets a digest of every
   * file in it that git does not ignore, and of each repo nested deeper (50 at most): the files are
   * hashed from the outer worktree with an empty scratch index and a scratch object folder, so the
   * digest does not depend on the folder's own index flags (assume-unchanged), and nothing from the
   * folder reaches the real object folder. Files that an ignore rule matches, tracked or not, are not in the digest.
   */
  submoduleStates(repo: string, paths: readonly string[]): Promise<GitResult<SubmoduleState[]>>;
  /** `indexBits` for the skip-worktree flag alone: the paths a sparse checkout leaves out. An assume-unchanged path is not listed. */
  skipWorktreePaths(repo: string): Promise<GitResult<string[]>>;
  /** `diff --cached --numstat -z --no-renames`. */
  diffCachedNumstat(repo: string): Promise<GitResult<NumstatEntry[]>>;
  /** `diff-tree -r -z --raw --no-abbrev --no-renames <from> <to>`: every path that differs, with blob ids. `raw` holds the bytes of a path that is not UTF-8. */
  diffTreeRaw(repo: string, from: string, to: string): Promise<GitResult<TreeChange[]>>;
  /**
   * `diffTreeRaw` for the commit `from` and the tree `to`, and a check that every object the diff
   * between them reads has content that hashes to its id: the two commits' trees, each tree and blob
   * on both sides, and the `.gitattributes` of `from` on the way to a changed path (see `planObjects`).
   * `changes` is the list `diffTreeRaw` gives; `forged` is empty when the check passes. Two git
   * processes. Nothing is repaired.
   * With `readView`, every object that hashed to its id is also written to a private folder, and
   * when nothing is forged `readView` gets the diff calls on that folder alone (`GitView`): the diff
   * it makes is computed from the bytes that were hashed, whatever else the repo's object folder
   * holds (a second copy of an object in another pack, say). The folder is removed when it returns;
   * `read` is its value. An object the check did not plan is unreadable there, so a call that needs
   * one fails.
   */
  diffTreeChecked<T = never>(repo: string, from: string, to: string, readView?: (view: GitView) => Promise<T>): Promise<GitResult<{ readonly changes: TreeChange[]; readonly forged: ForgedObject[]; readonly read?: T }>>;
  /** Unified diff from one tree (or commit) to another; no rename detection. On git 2.41 or newer attributes come from `from` only. */
  diffTrees(repo: string, from: string, to: string): Promise<GitResult<string>>;
  /**
   * `diff --raw -z -M` and `diff --numstat -z -M` from one tree (or commit) to another: every path
   * that differs, renames found, in git's order, with line counts. On git 2.41 or newer attributes come from `from` only.
   */
  diffFiles(repo: string, from: string, to: string): Promise<GitResult<DiffEntry[]>>;
  /**
   * Unified diff from one tree to another with renames found, in the order of `diffFiles`, with
   * "a/" and "b/" prefixes and quoted paths whatever the repo config says. Only the first
   * `maxBytes` are read; `cut` says there was more. With `paths` only those files are diffed (a
   * renamed file needs both its names, or git shows it as added); the order stays git's;
   * an empty list gives an empty patch. On git 2.41 or newer attributes come from `from` only.
   */
  diffPatch(repo: string, from: string, to: string, maxBytes: number, paths?: readonly string[]): Promise<GitResult<{ readonly text: string; readonly cut: boolean }>>;
  /**
   * The content of the file at `path` in the tree or commit `rev` (`cat-file blob`: no filter,
   * no textconv), the first `maxBytes` of it; `cut` says there was more. A path that is not in
   * `rev` is an error.
   */
  catBlob(repo: string, rev: string, path: string, maxBytes: number): Promise<GitResult<{ readonly text: string; readonly cut: boolean }>>;
  /** Unified diff of the worktree against the index, or of the index against HEAD with `cached`. */
  diff(repo: string, options?: { readonly cached?: boolean }): Promise<GitResult<string>>;
  /**
   * `clean -ffdX` at the top of a linked worktree: removes ignored files and folders (installed
   * dependencies too, nested repos included), so a check cannot run a tool an agent swapped in
   * there. Refused unless `repo` is the top of a linked worktree, so a missing or replaced `.git`
   * file can never point the clean at the main repo.
   */
  cleanIgnored(repo: string): Promise<GitResult<void>>;
  /**
   * Whether the worktree holds a file that git ignores (`ls-files --others --ignored --exclude-standard
   * --directory`: a folder counts as one entry). `status` and the staged tree never show such a file,
   * so this is the check that nothing an agent wrote is left before a worktree is removed.
   */
  hasIgnored(repo: string): Promise<GitResult<boolean>>;
  /** `write-tree`: the tree id of the index. */
  writeTree(repo: string): Promise<GitResult<string>>;
  /**
   * `reset -q`: the index takes the content of HEAD; no file and no ref changes. A path flagged
   * skip-worktree stays flagged, so a sparse checkout stays sparse.
   */
  resetIndex(repo: string): Promise<GitResult<void>>;
  /**
   * The tree that `add -A` gives for the files on disk now, built in a new index file in a temp
   * folder that is removed afterwards: the index of `repo` is never read or written. The new index
   * starts from the tree of `baseCommit`, and its entries hold no file stat data, so `add` hashes
   * every file again and no stat match (same size, same second, a forged or edited index) can keep
   * old content. `skipWorktree` names tracked paths with no file on disk, such as the files outside a
   * sparse checkout: they stay in the tree as `baseCommit` has them, instead of counting as deleted.
   * A nested repo already in `baseCommit` stays as it is, as in `addAll`. A new nested repo is not
   * staged: its paths come back as `embedded` (each ends with "/").
   */
  stageTree(repo: string, baseCommit: string, skipWorktree: readonly string[]): Promise<GitResult<StagedTree>>;
  /**
   * The tree `tree` with each listed path taken back to the side the change calls old (its old
   * mode and blob; removed when it had none), built in a new index in a temp folder: no file, no
   * index of `repo` and no ref changes. The changes are `diffTreeRaw` entries from the old tree to `tree`.
   */
  undoChanges(repo: string, tree: string, changes: readonly TreeChange[]): Promise<GitResult<string>>;
  /**
   * Puts the worktree's files back to the tree `wanted` when they are as the tree `current` has them
   * (`current` is what `stageTree` made of them just now): added files go, edited and deleted
   * files come back. Ignored files are not touched. The worktree's own index file is not used or changed.
   */
  restoreTree(repo: string, current: string, wanted: string): Promise<GitResult<void>>;
  /**
   * The tree `add -A` then `write-tree` would give, uncommitted and untracked files included,
   * built in a copy of the index in a temp folder: the repo's own index is never written. An
   * untracked file over `limits.fileBytes`, or past `limits.files` files or `limits.totalBytes`,
   * is left out of the tree and reported in `skipped`, so no untracked file over the limits is
   * hashed. Tracked files that changed are still hashed (`add -u`).
   */
  snapshotTree(repo: string, limits?: SnapshotLimits): Promise<GitResult<{ tree: string; skipped: SnapshotSkips }>>;
  /** `commit -q --no-verify -m <message>` of the index; returns the new commit id. */
  commit(repo: string, message: string): Promise<GitResult<string>>;
  /**
   * `var GIT_AUTHOR_IDENT` and `var GIT_COMMITTER_IDENT`: whether git can name who commits in this
   * repo, with the repo's own, the global and the system config as git reads them. Fails with
   * git's own text (see `isIdentityMessage`) when it cannot; nothing is written.
   */
  identity(repo: string): Promise<GitResult<void>>;
  /**
   * `commit-tree <tree> -p <parent>... -m <message>`: a commit of exactly `tree` (two parents for a
   * merge commit); returns its id. No ref moves.
   */
  commitTree(repo: string, tree: string, parent: string | readonly string[], message: string): Promise<GitResult<string>>;
  /** `update-ref <ref> <newId> <oldId>`: moves `ref` (under refs/) only if it still points at `oldId`. */
  updateRef(repo: string, ref: string, newId: string, oldId: string): Promise<GitResult<void>>;
  /** `symbolic-ref -q HEAD`: the full ref the checkout is on, e.g. refs/heads/main; undefined when HEAD is detached. */
  currentRef(repo: string): Promise<GitResult<string | undefined>>;
  /** `merge-base --is-ancestor <ancestor> <descendant>`. */
  isAncestor(repo: string, ancestor: string, descendant: string): Promise<GitResult<boolean>>;
  /**
   * `merge-tree --write-tree` of two commits, in the object store only: no checkout, index or
   * working tree is touched. A clean merge gives its tree; a conflicted one the conflicted paths.
   * With `base` the merge is made on that commit (`--merge-base`, git 2.40 or newer) and the
   * commits are not looked up first: the caller has them already.
   */
  mergeTree(repo: string, ours: string, theirs: string, base?: string): Promise<GitResult<MergeTreeResult>>;
  /**
   * The merge of the commits `ours` and `theirs` on `base`, made twice: in a private object folder
   * that holds only objects whose content was hashed to their ids, and in the repo's own object folder
   * (see `MergeChecked`). Three git processes before the merges (two `diff-tree`, one `cat-file`), the
   * two merges, and one more `cat-file` that hashes, in the repo's own folder, the trees and files the
   * merge made (git does not write an object that is stored already, so another content stored under
   * the id of one would stay). Nothing is repaired and no ref moves; the merge writes its new trees
   * and blobs into the object folders only.
   */
  mergeTreeChecked(repo: string, base: string, ours: string, theirs: string): Promise<GitResult<MergeChecked>>;
  /**
   * `merge --ff-only --no-edit <commit>` in the checkout at `repo`: moves its branch and working
   * tree forward. git refuses, and changes nothing, when local changes or untracked files would be
   * overwritten.
   */
  mergeFastForward(repo: string, commit: string): Promise<GitResult<void>>;
  /**
   * Every URL a push to `remote` goes to, as written: all `remote.<name>.pushurl` values, else all
   * `remote.<name>.url` values (git pushes to each), before any `insteadOf` rewrite. Empty when
   * the remote has none.
   */
  remotePushUrls(repo: string, remote: string): Promise<GitResult<string[]>>;
  /** `remote get-url --push <remote>`: where a push really goes (the first URL), after `insteadOf` and `pushInsteadOf`. */
  remoteResolvedPushUrl(repo: string, remote: string): Promise<GitResult<string>>;
  /**
   * `push --no-verify --porcelain <target> <commit>:refs/heads/<branch>`: no force. `target` is a
   * remote name or a URL. `sshAuthSock` passes the SSH agent socket to this push only (an SSH
   * remote); no other git call gets it.
   */
  push(repo: string, target: string, commit: string, branch: string, options?: { readonly sshAuthSock?: string }): Promise<GitResult<void>>;
  /**
   * `check-attr -z filter` and `config --get-regexp ^filter\.`: the listed paths whose `filter` attribute names a driver that
   * the user's global or system config defines. Such a driver runs (the repo's own are switched off), so git writes the
   * path through a program. Reads attribute files and config only; no filter runs.
   */
  filteredPaths(repo: string, paths: readonly string[]): Promise<GitResult<string[]>>;
  /**
   * `hash-object --stdin-paths`: the blob id of each file as git would store it, after the conversions its attributes and
   * config ask for (line ends, `ident`, `working-tree-encoding`); nothing is written. A path that cannot be sent on a
   * line (it holds a line break or starts with a quote) has no entry. Paths relative to `repo`.
   */
  hashFiles(repo: string, paths: readonly string[]): Promise<GitResult<Map<string, string>>>;
  /**
   * `check-attr -z eol text crlf`: the listed paths that git writes with CRLF for every line end, also from a blob that holds CRLF
   * and a lone LF. That is `eol=crlf` with `text` set, or with `text` and the legacy `crlf` both not given (`-crlf` is binary), and
   * `text` set with no `eol` when `crlfByConfig` (see `crlfFromConfig`). `text=auto`, `-text` and `eol=lf` leave such a blob as it is,
   * as does an unset `text` with no `eol`. Reads attribute files only.
   */
  eolCrlfPaths(repo: string, paths: readonly string[], crlfByConfig: boolean): Promise<GitResult<string[]>>;
  /**
   * `config -z --show-origin --get-regexp` for `core.(autocrlf|eol|attributesfile)`, `include.path` and `includeIf.*.path`: `crlf` says whether config makes git write CRLF for a path with
   * `text` set: `core.autocrlf` is true, or `core.eol` is `crlf` and `core.autocrlf` is not `input`. Values are compared whole, as git does.
   * `attributesFile` is the absolute path of `core.attributesFile` as git reads it (`~/` is `$HOME`; a relative path is taken against
   * `repo`, as git does from the top of the checkout; a `:(optional)` prefix is dropped); when it is not set, `$HOME/.config/git/attributes`.
   * `included` lists the files the values came from and the files an include names (resolved against the folder of the file that holds
   * the include). A path that cannot be resolved here (`~user/`, `%(prefix)/`, `~/` with no `$HOME`) is an error. Config can include a tracked file that a merge
   * rewrites, so read it before the merge writes the checkout, not after.
   */
  crlfFromConfig(repo: string): Promise<GitResult<CrlfConfig>>;
  /** `config --type=bool --get core.symlinks`: false when git writes a link as a plain file (a file system without links). Unset is true. */
  symlinksEnabled(repo: string): Promise<GitResult<boolean>>;
  /**
   * `cat-file blob <id>`, hashed in Node: the bytes of the blob, or undefined when they do not hash to `id` or are longer than
   * `maxBytes`. git does not check an object against its id when it reads it, so a forged copy comes back as undefined.
   */
  verifiedBlob(repo: string, id: string, maxBytes: number): Promise<GitResult<Buffer | undefined>>;
  /**
   * Whether `descendant` is a commit that reaches `ancestor` through parent lines that were hashed. `rev-list --ancestry-path
   * <ancestor>..<descendant>` names the commits between them, each is hashed to its id with one `cat-file --batch`, and the
   * hashed parent lines are followed from `descendant` to `ancestor`. Two git processes; none when they are the same commit.
   */
  ancestryProven(repo: string, ancestor: string, descendant: string): Promise<GitResult<AncestryChecked>>;
  /** `diff --name-only -z --no-renames <from> <to>`: every path that differs between two commits. */
  diffNames(repo: string, from: string, to: string): Promise<GitResult<string[]>>;
  /** `rev-list --count <from>..<to>`: how many commits `to` has that `from` does not. */
  revListCount(repo: string, from: string, to: string): Promise<GitResult<number>>;
  /** `rev-parse --verify <rev>`: the object id `rev` names. */
  revParse(repo: string, rev: string): Promise<GitResult<string>>;
  /**
   * `worktree add --no-checkout -b <branch> <path> <startPoint>`, then `reset --hard` inside the
   * new worktree, so the filter overrides come from the config that worktree sees (includeIf
   * gitdir, config.worktree). `beforeCheckout` runs between the two, on the worktree with nothing
   * checked out: a push block made there is in place before the first command that reads files,
   * and that command probes the config once, with the block in it. A failure of it is returned and
   * no checkout is made; the worktree stays for the caller to remove.
   */
  worktreeAdd(repo: string, path: string, branch: string, startPoint: string, beforeCheckout?: () => Promise<GitResult<void>>): Promise<GitResult<void>>;
  /**
   * Makes a `git push` run inside the worktree fail, for every remote of the repo and for a push to a URL
   * typed out, so a script an agent runs there cannot push by the plain command. It sets
   * `extensions.worktreeConfig` in the repo and, in the worktree's own config, an unusable
   * `remote.<name>.pushurl` for each remote and an unusable `pushInsteadOf` for each kind of URL; a push URL
   * the repo's config lists is rewritten to the same unusable one (so a fetch from that same URL fails in the
   * worktree too). Pushes run from the repo's own folder, Tokama's included, are not changed. It does not
   * stop `git -C <another folder> push`, a clone elsewhere, or `gh api`. The worktree's config is written in one go and read
   * back; anything but exactly the entries written is an error. A repo with `core.bare` or
   * `core.worktree` set (a bare clone with worktrees, a submodule checkout) is left as it is, with no block:
   * the extension would apply those keys to every worktree.
   */
  blockPush(repo: string, worktree: string): Promise<GitResult<void>>;
  /**
   * Whether the worktree has an index file. `worktreeAdd` writes it last, in its checkout, so a worktree
   * without one is a start that stopped before the checkout (and maybe before the push block).
   */
  hasIndex(worktree: string): Promise<GitResult<boolean>>;
  /**
   * `worktree add --no-checkout --detach <path> <commit>`, then `reset --hard` inside the new
   * worktree, as `worktreeAdd` does; no branch is made. `commit` is a full object id.
   */
  worktreeAddDetached(repo: string, path: string, commit: string): Promise<GitResult<void>>;
  /**
   * Without `force`: refuses a worktree with changes or untracked files (checked by `status`
   * inside it) or with a checked-out nested repo. Then `worktree remove --force <path>`; a locked worktree is still refused.
   */
  worktreeRemove(repo: string, path: string, options?: { readonly force?: boolean }): Promise<GitResult<void>>;
  /** `worktree list --porcelain -z`. */
  worktreeList(repo: string): Promise<GitResult<WorktreeEntry[]>>;
  /** `worktree prune`: drops entries whose folder is gone. */
  worktreePrune(repo: string): Promise<GitResult<void>>;
  /** `branch -D <branch>`: deletes a local branch, merged or not. */
  branchDelete(repo: string, branch: string): Promise<GitResult<void>>;
  /** `ls-tree -r -z --name-only --full-tree <rev>`: every file path in the tree of `rev`. */
  lsTree(repo: string, rev: string): Promise<GitResult<string[]>>;
  /** `ls-tree -z --name-only --full-tree <rev>`: the names of the entries at the root of the tree of `rev`, files and folders alike, with no walk below. */
  lsRoot(repo: string, rev: string): Promise<GitResult<string[]>>;
  /**
   * Absolute paths of the repo's git dir and of its common dir. In a linked worktree the git dir
   * is `<common>/worktrees/<name>`; in the main worktree both are the same.
   */
  gitDirs(repo: string): Promise<GitResult<GitDirs>>;
  /**
   * `config --file <file> --list -z`: the entries of one config file, in file order, as git
   * reads them. Each record is `key` alone (a key with no value) or `key\nvalue`; section and key
   * names come lowercased. Includes are not followed. `file` must be absolute.
   */
  configList(file: string): Promise<GitResult<string[]>>;
  /** `git --version`, refused below MIN_GIT_VERSION. The engine calls it once at startup. */
  checkGitVersion(): Promise<GitResult<string>>;
  /**
   * Whether the repo is a partial clone: `extensions.partialclone` is set, or a remote is marked
   * `promisor`. Only such a repo can fetch objects by itself.
   */
  partialClone(repo: string): Promise<GitResult<boolean>>;
}

export type MergeTreeResult = { readonly clean: true; readonly tree: string } | { readonly clean: false; readonly conflicts: readonly string[] };

/**
 * What `Git.mergeTreeChecked` found:
 * - `unsupported`: git is older than 2.40; nothing was read.
 * - `forged`: an object the merge reads does not hash to its id, or is gone.
 * - `other-parent`: `theirs` does not have `base` as its only parent.
 * - `differs`: the two merges did not give the same answer (a clean tree and another tree, a conflict and a clean merge, or one of them failed).
 * - `merged` and `conflict`: both merges gave this answer; the conflicted paths are the private merge's.
 */
export type MergeChecked =
  | { readonly kind: "unsupported" }
  | { readonly kind: "forged"; readonly forged: readonly ForgedObject[] }
  | { readonly kind: "other-parent" }
  | { readonly kind: "differs" }
  | { readonly kind: "merged"; readonly tree: string }
  | { readonly kind: "conflict"; readonly conflicts: readonly string[] };

/**
 * What `Git.ancestryProven` found: `proved`; `broken` (the hashed parent lines do not lead from the descendant to the ancestor);
 * or `forged` (a commit between them does not hash to its id, or is gone).
 */
export type AncestryChecked = { readonly kind: "proved" } | { readonly kind: "broken" } | { readonly kind: "forged"; readonly forged: readonly ForgedObject[] };

export interface GitDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

export interface GitOptions {
  readonly runner: ProcessRunner;
  /** Default: "git", found on the allowlisted PATH. */
  readonly gitPath?: string;
  /** Per git call. Default: 120 s. */
  readonly timeoutMs?: number;
  /** Ages the cached config probe. Default: the system clock. */
  readonly clock?: Clock;
}

const STDERR_CAP = 4_000;

/**
 * The bytes of the files that decide what the config probe finds, read in-process: the `.git`
 * pointer (when `.git` is a file), `<gitDir>/commondir`, `<commonDir>/config` and
 * `<gitDir>/config.worktree`. An absent file is a value of its own. Two fingerprints are equal when
 * the bytes are, never by mtime or size. `undefined` when the layout is not plain (a symlink, a
 * file that is not a regular file, one over the size limit, no `.git` under `repo`, a pointer or
 * `commondir` that git could read as another folder than the text says, see `gitFileTarget`): such a
 * repo is never cached. The folders are found as git finds them, on disk (`realGitPath`).
 */
async function configFingerprint(repo: string): Promise<string | undefined> {
  const parts: string[] = [];
  /** The bytes of a regular file; null for a missing file; undefined for one that is not plain. */
  const read = async (path: string): Promise<Buffer | null | undefined> => {
    const stat = await lstat(path).catch((cause: unknown) => (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR") ? null : undefined));
    if (stat === null) return null;
    if (stat === undefined || !stat.isFile() || stat.size > PROBE_FILE_MAX_BYTES) return undefined;
    const bytes = await readFile(path).catch(() => undefined);
    // A file that grew after the stat is as unfit as one that was big.
    return bytes === undefined || bytes.length > PROBE_FILE_MAX_BYTES ? undefined : bytes;
  };
  /** A value for the fingerprint: the bytes as a lossless string, or "absent" (no file starts with "=", so the two never match). */
  const value = (bytes: Buffer | null): string => (bytes === null ? "absent" : `=${bytes.length}:${bytes.toString("latin1")}`);
  const dotGit = `${repo}/.git`;
  const top = await lstat(dotGit).catch(() => undefined);
  if (top === undefined || top.isSymbolicLink()) return undefined;
  let gitDir: string | undefined = dotGit;
  if (top.isFile()) {
    const pointer = await read(dotGit);
    const target = pointer === null || pointer === undefined ? undefined : gitFileTarget(decodeUtf8(pointer) ?? "", GITDIR_PREFIX);
    if (pointer === null || pointer === undefined || target === undefined) return undefined;
    parts.push(value(pointer));
    gitDir = await realGitPath(repo, target);
  } else if (top.isDirectory()) {
    parts.push("dir");
  } else {
    return undefined;
  }
  if (gitDir === undefined) return undefined;
  const commondir = await read(`${gitDir}/commondir`);
  if (commondir === undefined) return undefined;
  parts.push(value(commondir));
  let commonDir: string | undefined = gitDir;
  if (commondir !== null) {
    const target = gitFileTarget(decodeUtf8(commondir) ?? "", "");
    commonDir = target === undefined ? undefined : await realGitPath(gitDir, target);
  }
  if (commonDir === undefined) return undefined;
  for (const path of [`${commonDir}/config`, `${gitDir}/config.worktree`]) {
    const bytes = await read(path);
    if (bytes === undefined) return undefined;
    parts.push(value(bytes));
  }
  return parts.join("\0");
}

/** What the config probe found for a repo, as read at `at` from config that had the bytes `fingerprint`. */
interface ProbeEntry {
  readonly fingerprint: string;
  readonly at: number;
  readonly overrides: { config: string[]; required: string[] };
}

/**
 * The untracked `paths` (relative to `repo`) to take into a snapshot, and what is left out. A
 * file's size is read only while it can still be taken or named, so past the limits files cost a
 * count each. A file that is gone by now is neither.
 */
async function withinLimits(repo: string, paths: readonly string[], limits: SnapshotLimits): Promise<{ keep: string[]; skipped: SnapshotSkips }> {
  const keep: string[] = [];
  const listed: SnapshotSkip[] = [];
  let count = 0;
  let total = 0;
  for (const path of paths) {
    if ((keep.length >= limits.files || total >= limits.totalBytes) && listed.length >= SNAPSHOT_LISTED) {
      count++;
      continue;
    }
    // Only a file that is gone is left out silently. One that cannot be read (a path too long
    // for the OS, or a name that is not UTF-8, which reads back as U+FFFD) is still in the
    // worktree, and a commit would take it: it is reported.
    const stat = await lstat(join(repo, path)).catch((cause: unknown) => (hasCode(cause, "ENOENT") && !path.includes("�") ? undefined : null));
    if (stat === undefined) continue;
    const why = stat === null ? "unread" : stat.size > limits.fileBytes ? "big" : keep.length >= limits.files || total + stat.size > limits.totalBytes ? "many" : undefined;
    if (why === undefined) {
      keep.push(path);
      total += stat!.size;
      continue;
    }
    count++;
    if (listed.length < SNAPSHOT_LISTED) listed.push({ path, bytes: stat?.size ?? 0, why });
  }
  return { keep, skipped: { listed, count } };
}

/** What a wrapper and the views made from it share: the answer to `git --version` and the config probes. */
interface Shared {
  version?: Promise<GitResult<string>>;
  attrSource?: Promise<boolean>;
  mergeBase?: Promise<boolean>;
  readonly probes: Map<string, ProbeEntry>;
}

export function createGit(options: GitOptions): Git {
  return build(options, {}, { probes: new Map() });
}

/** `fixedEnv` is set on every call, over anything a call asks for: a view's object folder. */
function build(options: GitOptions, fixedEnv: Readonly<Record<string, string>>, shared: Shared): Git {
  const gitPath = options.gitPath ?? "git";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const clock = options.clock ?? systemClock;
  const safe = (config: readonly string[]) => config.flatMap((setting) => ["-c", setting]);

  /** The answer to `git --version`, read once per wrapper. An unreadable version counts as older than every minimum. */
  const versionAtLeast = (min: { major: number; minor: number }) => (shared.version ??= raw(tmpdir(), ["--version"])).then((out) => out.ok && atLeast(out.value, min));
  /** Whether this git takes `--attr-source`. */
  const supportsAttrSource = () => (shared.attrSource ??= versionAtLeast(ATTR_SOURCE_GIT_VERSION));
  /** The top-level option that makes a tree diff read attributes from `from`, or nothing on a git that lacks it. */
  const attributesFrom = async (from: string): Promise<string[]> => ((await supportsAttrSource()) ? [`--attr-source=${from}`] : []);
  const supportsMergeBase = () => (shared.mergeBase ??= versionAtLeast(MERGE_BASE_GIT_VERSION));

  /** Runs git with the safe config plus `extraConfig`; stdout comes back whole, through a temp file. */
  async function raw(repo: string, args: readonly string[], extraConfig: readonly string[] = [], extraEnv: Readonly<Record<string, string>> = {}): Promise<GitResult<string>> {
    return map(capped(repo, args, extraConfig, Infinity, extraEnv), (out) => out.text);
  }

  /** As `raw`, but only the first `maxBytes` of stdout are read. */
  async function capped(
    repo: string,
    args: readonly string[],
    extraConfig: readonly string[],
    maxBytes: number,
    extraEnv: Readonly<Record<string, string>> = {},
    stdin?: string,
    /** Reads the stdout file in place of `maxBytes`, while it exists. For output that is bytes, not text. It must not throw. */
    readStdout?: (file: string) => Promise<{ text: string; cut: boolean }>,
  ): Promise<GitResult<{ text: string; cut: boolean }>> {
    const dir = await mkdtemp(join(tmpdir(), "tokama-git-"));
    try {
      const stdoutFile = join(dir, "stdout");
      const stderr: string[] = [];
      let stderrLength = 0;
      const result = await options.runner.run({
        command: { argv: [gitPath, "--no-pager", ...safe(GIT_SAFE_CONFIG), ...safe(args[0] === "push" ? [] : [NO_TRANSPORT]), ...safe(extraConfig), ...args] },
        cwd: repo,
        env: { ...GIT_ENV, ...(args[0] === "push" ? {} : NO_TRANSPORT_ENV), ...extraEnv, ...fixedEnv },
        ...(stdin !== undefined && { stdin }),
        timeoutMs,
        stdout: { file: stdoutFile },
        stderr: {
          onLine: (line) => {
            if (stderrLength >= STDERR_CAP) return;
            stderr.push(line);
            stderrLength += line.length + 1;
          },
        },
      });
      const failure = (reason: GitErrorReason, exitCode: number | null, message: string, stdout?: string): GitResult<never> =>
        err({ reason, args, exitCode, message, ...(stdout !== undefined && { stdout: stdout.slice(0, STDERR_CAP) }) });
      if (result.kind === "not-started") return failure("spawn-error", null, result.message);
      let stdout: { text: string; cut: boolean };
      try {
        stdout = readStdout !== undefined ? await readStdout(stdoutFile) : Number.isFinite(maxBytes) ? await readPrefix(stdoutFile, maxBytes) : { text: await readFile(stdoutFile, "utf8"), cut: false };
      } catch (error) {
        // An I/O error on the temp file (disk full, a removed folder) is a result, not a rejection.
        return failure("failed", result.exitCode, `cannot read the output of git ${args[0] ?? ""}: ${errnoCode(error) ?? (error instanceof Error ? error.message : String(error))}`);
      }
      // Some failures are reported on stdout only (commit: "nothing to commit").
      const message = (stderr.length > 0 ? stderr.join("\n") : stdout.text).slice(0, STDERR_CAP);
      if (result.timedOut) return failure("timed-out", result.exitCode, message);
      if (result.exitCode !== 0) return failure("failed", result.exitCode, message, stdout.text);
      return ok(stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Settings that disable every filter driver and merge driver the repo itself configures (local
   * or worktree scope, includes too). A clean or smudge filter is a command named by config and
   * chosen by .gitattributes or .git/info/attributes, so `add`, `status`, `diff` and `worktree add`
   * would run it; a merge driver (`merge.<x>.driver`) runs in `merge-tree` and `merge`. With its
   * command emptied, git reports the file as conflicted instead. Drivers only in the user's global
   * or system config (e.g. git-lfs) stay on.
   * `required` is left as configured: git then fails on a required driver (e.g. encryption)
   * instead of storing the plain content.
   */
  async function filterOverrides(
    repo: string,
    args: readonly string[],
  ): Promise<GitResult<{ config: string[]; required: string[]; includes: boolean }>> {
    const listed = await raw(repo, ["config", "-z", "--show-scope", "--name-only", "--get-regexp", "^(filter|merge|hook|include|includeif)\\."]);
    if (!listed.ok) {
      // Exit 1: no filter configured.
      if (listed.error.reason === "failed" && listed.error.exitCode === 1) return ok({ config: [], required: [], includes: false });
      return err({ ...listed.error, args });
    }
    const fields = listed.value.split("\0");
    const drivers = new Set<string>();
    const mergeDrivers = new Set<string>();
    const hooks = new Set<string>();
    const required = new Set<string>();
    // An `include.path` or `includeif.*.path` in the repo's own config pulls in a file that the
    // fingerprint does not cover, so such a result is not reused. One in the global or system
    // config is the engineer's own and does not count.
    let includes = false;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const scope = fields[i] ?? "";
      const name = fields[i + 1] ?? "";
      if (name.startsWith("include.") || name.startsWith("includeif.")) {
        if (scope !== "global" && scope !== "system") includes = true;
        continue;
      }
      const dot = name.lastIndexOf(".");
      if (name.startsWith("hook.")) {
        // A hook that config defines (git 2.54) runs whatever `core.hooksPath` says, from any scope.
        // `hook.jobs` has no name part: a setting, not a hook.
        if (dot === "hook".length) continue;
        const hook = name.slice("hook.".length, dot);
        if (hook === "" || hook.includes("=") || hook.includes("\n")) {
          return err({ reason: "unsafe-config", args, exitCode: null, message: `config hook name cannot be disabled safely: ${JSON.stringify(hook)}` });
        }
        hooks.add(hook);
        continue;
      }
      const merge = name.startsWith("merge.");
      // Two-part merge keys (merge.ff, merge.conflictstyle) are settings, not drivers.
      if (merge && (dot === "merge".length || name.slice(dot + 1) !== "driver")) continue;
      const driver = name.slice((merge ? "merge." : "filter.").length, dot);
      if (name.slice(dot + 1) === "required") required.add(driver);
      if (scope === "global" || scope === "system") continue;
      // `-c` splits at the first "="; git also ignores a `-c` override of the empty name. Such a
      // driver cannot be disabled, so nothing runs.
      if (driver === "" || driver.includes("=") || driver.includes("\n")) {
        return err({
          reason: "unsafe-config",
          args,
          exitCode: null,
          message: `${merge ? "merge" : "filter"} driver name cannot be disabled safely: ${JSON.stringify(driver)}`,
        });
      }
      (merge ? mergeDrivers : drivers).add(driver);
    }
    return ok({
      config: [
        ...[...drivers].flatMap((driver) => FILTER_KEYS.map((key) => `filter.${driver}.${key}=`)),
        ...[...mergeDrivers].map((driver) => `merge.${driver}.driver=`),
        // Not `command=`: git then aborts the ref update instead of skipping the hook.
        ...[...hooks].flatMap((hook) => [`hook.${hook}.enabled=false`, `hook.${hook}.event=`]),
      ],
      required: [...drivers].filter((driver) => required.has(driver)),
      includes,
    });
  }

  /** Per repo path: the last probe result that may be reused (see `ProbeEntry`). */
  const { probes } = shared;

  /**
   * The overrides for a call in `repo`. A probe result is reused only if the bytes of the repo's
   * config files, read just now, equal the ones it was read from; its config has no include; it
   * was found within PROBE_MAX_AGE_MS; and the files did not change while it was being found.
   * An error is never stored.
   */
  async function overridesFor(repo: string, args: readonly string[]): Promise<GitResult<{ config: string[]; required: string[] }>> {
    const before = await configFingerprint(repo);
    const cached = probes.get(repo);
    const age = cached === undefined ? 0 : clock.now() - cached.at;
    if (before !== undefined && cached !== undefined && cached.fingerprint === before && age >= 0 && age <= PROBE_MAX_AGE_MS) return ok(cached.overrides);
    probes.delete(repo);
    const at = clock.now();
    const probed = await filterOverrides(repo, args);
    if (!probed.ok) return probed;
    const { includes, ...overrides } = probed.value;
    if (before !== undefined && !includes && (await configFingerprint(repo)) === before) {
      probes.set(repo, { fingerprint: before, at, overrides });
      if (probes.size > PROBE_CACHE_SIZE) probes.delete(probes.keys().next().value!);
    }
    return ok(overrides);
  }

  async function git(repo: string, args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}, stdin?: string): Promise<GitResult<string>> {
    return map(gitCapped(repo, args, Infinity, extraEnv, stdin), (out) => out.text);
  }

  async function gitCapped(
    repo: string,
    args: readonly string[],
    maxBytes: number,
    extraEnv: Readonly<Record<string, string>> = {},
    stdin?: string,
    readStdout?: (file: string) => Promise<{ text: string; cut: boolean }>,
  ): Promise<GitResult<{ text: string; cut: boolean }>> {
    const overrides = NO_DRIVER_COMMANDS.has(args[0] ?? "") ? ok({ config: [], required: [] }) : await overridesFor(repo, args);
    if (!overrides.ok) return overrides;
    const result = await capped(repo, args, overrides.value.config, maxBytes, extraEnv, stdin, readStdout);
    const { required } = overrides.value;
    const refusedRequired =
      !result.ok &&
      result.error.reason === "failed" &&
      required.length > 0 &&
      /filter '.*' failed/.test(result.error.message);
    if (refusedRequired) {
      const names = required.map((driver) => JSON.stringify(driver)).join(", ");
      return err({
        ...result.error,
        reason: "unsafe-config",
        message: `the repo requires filter driver(s) ${names}, which Tokama does not run; git refused: ${result.error.message}`,
      });
    }
    return result;
  }

  const refuseOption = (args: readonly string[], ...values: string[]): GitResult<never> | undefined => {
    const bad = values.find((value) => value === "" || value.startsWith("-"));
    return bad === undefined
      ? undefined
      : err({ reason: "invalid-argument", args, exitCode: null, message: `refused argument: ${JSON.stringify(bad)}` });
  };
  const map = async <A, T>(result: Promise<GitResult<A>>, parse: (out: A) => T): Promise<GitResult<T>> => {
    const settled = await result;
    return settled.ok ? ok(parse(settled.value)) : settled;
  };
  const none = () => undefined;
  const trimmed = (out: string) => out.trim();

  /**
   * Every nested-repo entry (mode 160000) of the index, whether or not its folder holds a repo
   * now: an agent can put the `.git` entry back between a check and `add`. Paths are relative to
   * `repo`, "/" separators.
   */
  async function gitlinks(repo: string, env: Readonly<Record<string, string>> = {}): Promise<GitResult<string[]>> {
    const staged = await git(repo, ["ls-files", "--stage", "-z"], env);
    if (!staged.ok) return staged;
    return ok(staged.value.split("\0").flatMap((entry) => /^160000 [0-9a-f]+ 0\t(.+)$/s.exec(entry)?.[1] ?? []));
  }

  /** The folders that hold the paths: the root (""), and every folder on the way to a path. */
  const foldersOf = (paths: Iterable<string>, into = new Set<string>([""])): Set<string> => {
    for (const path of paths) {
      for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) into.add(path.slice(0, slash));
    }
    return into;
  };

  /** What `stageTree` reads of the base tree with one `ls-files --stage`: its nested repos, its folders, and its `.gitattributes` files. */
  interface BaseListing {
    readonly links: string[];
    readonly folders: ReadonlySet<string>;
    /** Each `.gitattributes` path of the tree with its mode and blob id. */
    readonly attributes: ReadonlyMap<string, { readonly mode: string; readonly id: string }>;
  }

  const isAttributesPath = (path: string) => path === ".gitattributes" || path.endsWith("/.gitattributes");

  async function baseListing(repo: string, env: Readonly<Record<string, string>>): Promise<GitResult<BaseListing>> {
    const staged = await git(repo, ["ls-files", "--stage", "-z"], env);
    if (!staged.ok) return staged;
    const links: string[] = [];
    const paths: string[] = [];
    const attributes = new Map<string, { mode: string; id: string }>();
    for (const entry of staged.value.split("\0")) {
      const found = /^(\d+) ([0-9a-f]+) 0\t(.+)$/s.exec(entry);
      if (found === null) continue;
      const [, mode, id, path] = found as unknown as [string, string, string, string];
      if (mode === "160000") links.push(path);
      else {
        paths.push(path);
        if (isAttributesPath(path)) attributes.set(path, { mode, id });
      }
    }
    return ok({ links, folders: foldersOf(paths), attributes });
  }

  /**
   * Whether the folder of a listed `.gitattributes` name holds one on disk, for a name with U+FFFD in it. The listing is decoded as
   * UTF-8, so a folder named with bytes that are not UTF-8 reads back with U+FFFD, and `lstat` of that name finds nothing. Each
   * segment with U+FFFD is matched to the raw entries of its parent that decode to it (more than one can), and the raw name is asked.
   */
  async function holdsRawAttributes(repo: string, name: string): Promise<boolean | GitError> {
    const absent = (cause: unknown) => hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR");
    try {
      let dirs: Buffer[] = [Buffer.from(repo)];
      for (const segment of name.split("/").slice(0, -1)) {
        if (!segment.includes("�")) {
          dirs = dirs.map((dir) => Buffer.concat([dir, Buffer.from(`/${segment}`)]));
          continue;
        }
        const next: Buffer[] = [];
        for (const dir of dirs) {
          for (const entry of await readdir(dir, { encoding: "buffer" })) {
            if (entry.toString("utf8") === segment) next.push(Buffer.concat([dir, Buffer.from("/"), entry]));
          }
        }
        dirs = next;
      }
      for (const dir of dirs) {
        if (await lstat(Buffer.concat([dir, Buffer.from("/.gitattributes")])).then(() => true, (cause: unknown) => (absent(cause) ? false : Promise.reject(cause)))) return true;
      }
      return false;
    } catch (cause) {
      if (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR")) return false;
      return { reason: "failed", args: ["lstat"], exitCode: null, message: `cannot read ${name}: ${cause instanceof Error ? cause.message : String(cause)}` };
    }
  }

  /** The name a folder holds for `.gitattributes` on disk, which differs in case on a disk that ignores it. */
  async function spelledOnDisk(repo: string, name: string): Promise<string> {
    const slash = name.lastIndexOf("/");
    const folder = slash === -1 ? "" : name.slice(0, slash);
    try {
      const found = (await readdir(join(repo, ...(folder === "" ? [] : folder.split("/"))))).find((entry) => entry.toLowerCase() === ".gitattributes");
      return found === undefined ? name : folder === "" ? found : `${folder}/${found}`;
    } catch {
      return name;
    }
  }

  /**
   * The `.gitattributes` files that git reads differently when it stages and at Finish: a file that the staged tree will not hold
   * (ignored, or flagged skip-worktree), and a symbolic link. `add` does not read a link (it falls back to the index copy), but a
   * checkout reads the link text of an index entry as attribute lines. A link is fine only when it is the base tree's own entry with
   * the same link text, so staging and Finish read the same blob. Only the folders that hold a staged path matter (the base tree's
   * and the untracked files'), and each is asked with `lstat` on the name git opens, so a case variant on a case-insensitive disk is
   * found too; it is reported as spelled on disk. A tracked file the worktree lacks was taken out of the scratch index before `add -A`.
   */
  async function hiddenAttributes(repo: string, base: BaseListing, untracked: readonly string[], skipWorktree: readonly string[]): Promise<GitResult<string[]>> {
    const staged = new Set([...base.attributes.keys(), ...untracked.filter(isAttributesPath)]);
    for (const path of skipWorktree) staged.delete(path);
    const names = [...foldersOf(untracked, new Set(base.folders))].map((folder) => (folder === "" ? ".gitattributes" : `${folder}/.gitattributes`));
    /** Whether git reads this name differently at the two moments: "no" when absent or the same, an error when it cannot be read. */
    const differs = async (name: string): Promise<boolean | GitError> => {
      // A folder not named in UTF-8: its name cannot be asked as a string, and any `.gitattributes` it holds is refused, tracked or not.
      if (name.includes("�")) return holdsRawAttributes(repo, name);
      const path = join(repo, ...name.split("/"));
      try {
        const info = await lstat(path);
        if (!info.isSymbolicLink()) return !staged.has(name);
        const entry = base.attributes.get(name);
        if (entry === undefined || entry.mode !== "120000" || skipWorktree.includes(name)) return true;
        const text = await readlink(path, { encoding: "buffer" });
        return blobHasher(entry.id, text.length).update(text).digest("hex") !== entry.id;
      } catch (cause) {
        if (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR")) return false;
        return { reason: "failed", args: ["lstat"], exitCode: null, message: `cannot read ${name}: ${cause instanceof Error ? cause.message : String(cause)}` };
      }
    };
    const hidden: string[] = [];
    for (let at = 0; at < names.length; at += 64) {
      const chunk = names.slice(at, at + 64);
      const answers = await Promise.all(chunk.map(differs));
      for (const [i, answer] of answers.entries()) {
        if (answer === true) hidden.push(await spelledOnDisk(repo, chunk[i]!));
        else if (answer !== false) return err(answer);
      }
    }
    return ok(hidden);
  }

  /**
   * Pathspecs for `add -A` and `add -u`: they enter a nested repo of the index and run its own
   * filter drivers (`add` has no `--ignore-submodules`), so every such entry is left out and
   * stays as the index has it.
   */
  const leaveGitlinks = (paths: readonly string[]) => ["--", ".", ...paths.map((path) => `:(exclude,literal)${path}`)];

  /** The most nested repos of one submodule folder that `folderState` digests; names past it count in the digest by name only. */
  const NESTED_DIGEST_LIMIT = 50;

  /** Missing or no entry: `empty`; a folder inside the worktree: `filled`; anything else (a file, a link, a folder that leads out): `other`. */
  async function folderKind(repo: string, folder: string): Promise<"empty" | "filled" | "other"> {
    const info = await lstat(folder).catch((cause: unknown) => (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR") ? null : undefined));
    if (info === null) return "empty";
    if (info === undefined || !info.isDirectory()) return "other";
    try {
      const [real, top] = await Promise.all([realpath(folder), realpath(repo)]);
      if (real !== top && !real.startsWith(top.endsWith(sep) ? top : top + sep)) return "other";
      return (await readdir(folder)).length === 0 ? "empty" : "filled";
    } catch {
      return "other";
    }
  }

  /**
   * The tree of the files in `work`, which is a folder inside `repo`'s worktree: an empty scratch
   * index in `scratch`, the files hashed (`--info-only`: no blob is written), the trees written to
   * the scratch object folder. Also the nested repos git lists in it (names that end in "/").
   */
  async function folderTree(repo: string, work: string, scratch: string): Promise<GitResult<{ tree: string; nested: string[] }>> {
    const env = { GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: join(scratch, "objects") };
    await rm(env.GIT_INDEX_FILE, { force: true });
    const inWork = ["--work-tree", work, "-c", "core.sparseCheckout=false"];
    const listed = await git(repo, [...inWork, "ls-files", "--others", "--exclude-standard", "-z"], env);
    if (!listed.ok) return listed;
    const entries = listed.value.split("\0").filter((entry) => entry !== "");
    const files = entries.filter((entry) => !entry.endsWith("/"));
    if (files.length > 0) {
      const added = await git(repo, [...inWork, "update-index", "--add", "--info-only", "-z", "--stdin"], env, files.map((file) => `${file}\0`).join(""));
      if (!added.ok) return added;
    }
    const tree = await git(repo, [...inWork, "write-tree", "--missing-ok"], env);
    if (!tree.ok) return tree;
    return ok({ tree: tree.value.trim(), nested: entries.filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1)) });
  }

  /** The state of one submodule folder (see `SubmoduleState`): a digest over the sorted `path\0tree` lines of the folder and of the repos nested in it. */
  async function folderState(repo: string, path: string): Promise<GitResult<string>> {
    const top = join(repo, ...path.split("/"));
    const kind = await folderKind(repo, top);
    if (kind !== "filled") return ok(kind);
    const scratch = await mkdtemp(join(tmpdir(), "tokama-folder-"));
    try {
      await mkdir(join(scratch, "objects"));
      const lines: string[] = [];
      const queue = [""];
      let queued = 0;
      for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
        const work = at === "" ? top : join(top, ...at.split("/"));
        // A nested folder that became a link since git listed it is not read.
        if (at !== "" && (await folderKind(repo, work)) !== "filled") {
          lines.push(`${at}\0other`);
          continue;
        }
        const digest = await folderTree(repo, work, scratch);
        if (!digest.ok) return digest;
        lines.push(`${at}\0${digest.value.tree}`);
        for (const name of digest.value.nested) {
          const child = at === "" ? name : `${at}/${name}`;
          if (queued < NESTED_DIGEST_LIMIT) {
            queued++;
            queue.push(child);
          } else {
            lines.push(`${child}\0unread`);
          }
        }
      }
      return ok(sha256Hex(lines.sort().join("\n")));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function submoduleStates(repo: string, paths: readonly string[]): Promise<GitResult<SubmoduleState[]>> {
    const states: SubmoduleState[] = [];
    for (const path of paths) {
      const state = await folderState(repo, path);
      if (!state.ok) return state;
      states.push({ path, state: state.value });
    }
    return ok(states);
  }

  /** Per repo folder and `<full commit id>^{tree}`: the tree id git found. */
  const treeIds = new Map<string, string>();
  /** Per repo folder and full base commit id: the nested repos (mode 160000), folders and `.gitattributes` files of its tree, for `stageTree`. */
  const baseGitlinks = new Map<string, BaseListing>();

  /** The records of one config file, as `configList` returns them. Outside any repo: only the named file is read. */
  const configRecords = (file: string): Promise<GitResult<string[]>> =>
    map(raw(tmpdir(), ["config", "--file", file, "--list", "-z"]), (out) => out.split("\0").filter((record) => record !== ""));

  /**
   * The diff calls on the commit `from` and the tree `to` of `repo`, with git's object folder set to
   * `store`: git reads no object that is not there, and no alternate. A call about another repo or
   * another pair is refused, so a diff cannot reach back to the real object folder.
   */
  const viewOf = (repo: string, from: string, to: string, store: string): GitView => {
    const inner = build(options, { GIT_OBJECT_DIRECTORY: store, GIT_ALTERNATE_OBJECT_DIRECTORIES: "" }, shared);
    const refused = (what: string): GitResult<never> => err({ reason: "invalid-argument", args: [], exitCode: null, message: `refused: ${what} is not what this view holds` });
    const pair = (r: string, f: string, t: string) => r === repo && f === from && t === to;
    const within = (rev: string) => [from, to].some((id) => rev === id || rev === `${id}^{tree}` || rev.startsWith(`${id}:`));
    return {
      diffFiles: async (r, f, t) => (pair(r, f, t) ? inner.diffFiles(r, f, t) : refused("this comparison")),
      diffPatch: async (r, f, t, maxBytes, paths) => (pair(r, f, t) ? inner.diffPatch(r, f, t, maxBytes, paths) : refused("this comparison")),
      diffTrees: async (r, f, t) => (pair(r, f, t) ? inner.diffTrees(r, f, t) : refused("this comparison")),
      catBlob: async (r, rev, path, maxBytes) => (r === repo && within(rev) ? inner.catBlob(r, rev, path, maxBytes) : refused("this revision")),
      revParse: async (r, rev) => (r === repo && within(rev) ? inner.revParse(r, rev) : refused("this revision")),
      // Only the commit or tree the view holds, as is, never `<id>:<path>` or another name for it.
      lsRoot: async (r, rev) => (r === repo && (rev === from || rev === to) ? inner.lsRoot(r, rev) : refused("this revision")),
    };
  };

  /** Asks git for every object of the plan with one `cat-file --batch` and hashes the replies; with `store`, what hashed to its id is kept there. */
  const hashObjects = async (repo: string, plan: ObjectPlan, store?: string): Promise<GitResult<ObjectReading[]>> => {
    const read: { readings?: ObjectReading[]; problem?: string } = {};
    const batch = ["cat-file", "--batch", "-z"];
    const asked = await gitCapped(repo, batch, 0, {}, plan.stdin, async (file) => {
      try {
        read.readings = await readObjects(createReadStream(file, { highWaterMark: 256 * 1024 }), plan.requests, plan.nonce, store);
      } catch (cause) {
        read.problem = cause instanceof Error ? cause.message : String(cause);
      }
      return { text: "", cut: false };
    });
    if (!asked.ok) return asked;
    if (read.readings === undefined) return err({ reason: "failed", args: batch, exitCode: 0, message: `cannot read the objects of the change: ${read.problem ?? "no output"}` });
    return ok(read.readings);
  };

  /** The ids of the loose objects in an object folder (`ab/cdef…` is the id `abcdef…`). */
  const looseIds = async (dir: string): Promise<Set<string>> => {
    const ids = new Set<string>();
    for (const fanOut of await readdir(dir)) {
      if (!/^[0-9a-f]{2}$/.test(fanOut)) continue;
      for (const rest of await readdir(join(dir, fanOut))) if (/^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(rest)) ids.add(`${fanOut}${rest}`);
    }
    return ids;
  };

  const mergeTree: Git["mergeTree"] = async (repo, ours, theirs, base) => {
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ...(base === undefined ? [] : [`--merge-base=${base}`]), ours, theirs];
    const refused = refuseOption(args, ours, theirs, ...(base === undefined ? [] : [base]));
    if (refused !== undefined) return refused;
    // git exits 1 both on a conflict and on some errors (an unknown rev): both commits are
    // checked first, and a conflict is told by its output, a tree id and the paths.
    for (const rev of base === undefined ? [ours, theirs] : []) {
      const known = await git(repo, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
      if (!known.ok) return known;
    }
    const out = await git(repo, args);
    if (out.ok) return ok({ clean: true, tree: out.value.split("\0")[0]!.trim() });
    // A conflict comes on stdout; stderr may hold other notes (a disabled merge driver).
    const [tree = "", ...paths] = (out.error.stdout ?? "").split("\0");
    if (out.error.reason === "failed" && out.error.exitCode === 1 && /^[0-9a-f]{40,64}$/.test(tree)) {
      return ok({ clean: false, conflicts: [...new Set(paths.filter((path) => path !== ""))] });
    }
    return out;
  };

  return {
    status: (repo, statusOptions = {}) =>
      map(git(repo, ["status", "--porcelain", "-z", "--untracked-files=all", ...(statusOptions.withSubmodules === true ? [] : [NO_SUBMODULES])]), parseStatus),
    branches: (repo) =>
      map(git(repo, ["for-each-ref", "--format=%(refname)", "refs/heads"]), (out) =>
        out
          .split("\n")
          .filter((ref) => ref.startsWith("refs/heads/"))
          .map((ref) => ref.slice("refs/heads/".length)),
      ),
    refs: (repo) =>
      map(git(repo, ["for-each-ref", "--format=%(objectname) %(symref) %(refname)", "refs/heads", "refs/tags"]), (out) => {
        const refs = new Map<string, string>();
        // Names have no space: object id, the ref a link points to (empty when it is no link), name.
        for (const line of out.split("\n")) {
          const [id = "", target = "", name = ""] = line.split(" ");
          if (name !== "") refs.set(name, target === "" ? id : `${id} -> ${target}`);
        }
        return refs;
      }),
    replaceRefs: (repo) =>
      // `repo` is the shared git dir itself: named by GIT_DIR, because git 2.38 to 2.43 refuse it as a working folder under `safe.bareRepository=explicit`.
      map(git(repo, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/replace"], { GIT_DIR: repo }), (out) => {
        const refs = new Map<string, string>();
        for (const line of out.split("\n")) {
          const [target = "", name = ""] = line.split(" ");
          if (name.startsWith("refs/replace/") && target !== "") refs.set(name.slice("refs/replace/".length), target);
        }
        return refs;
      }),
    async remoteHead(repo, remote) {
      const args = ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`];
      const refused = refuseOption(args, remote);
      if (refused !== undefined) return refused;
      const out = await git(repo, args);
      // Exit 1: not set, or not a symbolic ref.
      if (!out.ok && out.error.reason === "failed") return ok(undefined);
      if (!out.ok) return out;
      const prefix = `refs/remotes/${remote}/`;
      const target = out.value.trim();
      return ok(target.startsWith(prefix) ? target.slice(prefix.length) : undefined);
    },
    topLevel: (repo) => map(git(repo, ["rev-parse", "--show-toplevel"]), trimmed),
    async init(repo, branch) {
      const args = ["init", "-q", "-b", branch];
      return refuseOption(args, branch) ?? map(git(repo, args), none);
    },
    async addAll(repo) {
      const links = await gitlinks(repo);
      if (!links.ok) return links;
      // The folder is named on the command line, so a `core.worktree` or sparse-checkout setting in the worktree's own config cannot change what is staged.
      return map(git(repo, ["--work-tree", repo, "-c", "core.sparseCheckout=false", "add", "-A", ...leaveGitlinks(links.value)]), none);
    },
    skipWorktreePaths: (repo) =>
      // Sparse checkout off, as in `indexBits`; `S` is skip-worktree, `s` skip-worktree on top of assume-unchanged.
      map(git(repo, ["-c", "core.sparseCheckout=false", "ls-files", "-v", "-z"]), (out) => [...new Set(out.split("\0").flatMap((entry) => (/^[Ss] /.test(entry) ? [entry.slice(2)] : [])))]),
    indexBits: (repo) =>
      // Sparse checkout off, as in `addAll`: with it on, git drops the skip-worktree flag of a path that has a file, in memory, and so would not list the very paths `add` then leaves alone.
      map(git(repo, ["-c", "core.sparseCheckout=false", "ls-files", "-v", "--stage", "-z"]), (out) => {
        // "<tag> <mode> <blob> <stage>\t<path>": `S` is skip-worktree; a lowercase tag is assume-unchanged (also on top of another tag).
        const entries = out.split("\0").flatMap((entry) => /^(\S) (\d+) [0-9a-f]+ \d\t(.+)$/s.exec(entry)?.slice(1) ?? []);
        const paths: string[] = [];
        const gitlinks: string[] = [];
        for (let i = 0; i < entries.length; i += 3) {
          if (/^(?:S|[a-z])$/.test(entries[i]!)) paths.push(entries[i + 2]!);
          if (entries[i + 1] === "160000") gitlinks.push(entries[i + 2]!);
        }
        return { paths: [...new Set(paths)], gitlinks: [...new Set(gitlinks)] };
      }),
    submoduleStates,
    diffCachedNumstat: (repo) =>
      map(git(repo, ["diff", "--cached", "--numstat", "-z", "--no-renames", ...DIFF_SAFE]), parseNumstat),
    async diffTreeRaw(repo, from, to) {
      const args = ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", WITH_SUBMODULES, from, to, "--"];
      const refused = refuseOption(args, from, to);
      if (refused !== undefined) return refused;
      // Read as latin1 (one char per byte) so that a path keeps its exact bytes; the fields before the path are ASCII.
      let unread: unknown;
      const listed = await gitCapped(repo, args, Infinity, {}, undefined, async (file) => {
        try {
          return { text: (await readFile(file)).toString("latin1"), cut: false };
        } catch (cause) {
          unread = cause;
          return { text: "", cut: false };
        }
      });
      if (!listed.ok) return listed;
      if (unread !== undefined) return err({ reason: "failed", args, exitCode: 0, message: `cannot read the listing: ${unread instanceof Error ? unread.message : String(unread)}` });
      return ok(parseDiffTreeRaw(listed.value.text, true));
    },
    async diffTreeChecked<T>(repo: string, from: string, to: string, readView?: (view: GitView) => Promise<T>) {
      // `-t` lists the trees on the way too; the changes a caller sees are the files, as `diffTreeRaw` lists them.
      const args = ["diff-tree", "-r", "-t", "-z", "--raw", "--no-abbrev", "--no-renames", WITH_SUBMODULES, from, to, "--"];
      const refused = refuseOption(args, from, to);
      if (refused !== undefined) return refused;
      const listed = await git(repo, args);
      if (!listed.ok) return listed;
      const entries = parseDiffTreeRaw(listed.value);
      const plan = planObjects(from, to, entries);
      // With a reader, every object that hashes to its id is also kept in a private folder (mkdtemp makes it 0700), for the reader's diffs to use.
      const store = readView === undefined ? undefined : await mkdtemp(join(tmpdir(), "tokama-objects-"));
      try {
        const readings = await hashObjects(repo, plan, store);
        if (!readings.ok) return readings;
        const forged = forgedObjects(readings.value);
        const changes = entries.filter((entry) => entry.oldMode !== TREE_MODE && entry.newMode !== TREE_MODE);
        if (readView === undefined || store === undefined || forged.length > 0) return ok({ changes, forged });
        return ok({ changes, forged, read: await readView(viewOf(repo, from, to, store)) });
      } finally {
        if (store !== undefined) await rm(store, { recursive: true, force: true });
      }
    },
    async diffFiles(repo, from, to) {
      const attrs = await attributesFrom(from);
      // One call: with both formats git writes every `--raw` record first and then every `--numstat` record.
      const args = [...attrs, "diff", "--raw", "--numstat", "-z", "--no-abbrev", ...RENAMES, ...DIFF_SAFE, WITH_SUBMODULES, from, to, "--"];
      const refused = refuseOption(args, from, to);
      if (refused !== undefined) return refused;
      const listed = await git(repo, args);
      if (!listed.ok) return listed;
      const { raw: rawRecords, numstat } = splitRawAndNumstat(listed.value);
      const counts = new Map(parseNumstatRenames(numstat).map((entry) => [entry.path, entry]));
      return ok(
        parseDiffRaw(rawRecords).map((entry) => {
          const count = counts.get(entry.path);
          return { ...entry, added: count?.added ?? null, removed: count?.removed ?? null };
        }),
      );
    },
    async diffPatch(repo, from, to, maxBytes, paths) {
      // No files asked for is no patch: git would read an empty pathspec as every file.
      if (paths?.length === 0) return ok({ text: "", cut: false });
      // A blank context line is always written with its leading space, so a reader can count lines.
      const limit = paths === undefined ? [] : paths.map((path) => `:(literal)${path}`);
      const args = [...(await attributesFrom(from)), "-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false", "diff", "--patch", "--src-prefix=a/", "--dst-prefix=b/", ...RENAMES, ...DIFF_SAFE, WITH_SUBMODULES, from, to, "--", ...limit];
      return refuseOption(args, from, to) ?? gitCapped(repo, args, maxBytes);
    },
    async catBlob(repo, rev, path, maxBytes) {
      const args = ["cat-file", "blob", `${rev}:${path}`];
      return refuseOption(args, rev) ?? gitCapped(repo, args, maxBytes);
    },
    async diffTrees(repo, from, to) {
      const args = [...(await attributesFrom(from)), "diff", "--no-renames", ...DIFF_SAFE, WITH_SUBMODULES, from, to, "--"];
      return refuseOption(args, from, to) ?? git(repo, args);
    },
    // Uncached: `dirty` still shows a changed nested-repo pointer, but git runs no `status` inside the nested repo.
    diff: (repo, diffOptions = {}) => git(repo, ["diff", ...(diffOptions.cached === true ? ["--cached"] : ["--ignore-submodules=dirty"]), ...DIFF_SAFE]),
    async cleanIgnored(repo) {
      const args = ["clean", "-ffdX"];
      const where = await git(repo, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
      if (!where.ok) return where;
      const [top, gitDir, commonDir] = where.value.split("\n");
      const [realTop, realRepo] = await Promise.all([realpath(top ?? "").catch(() => ""), realpath(repo).catch(() => repo)]);
      if (realTop !== realRepo || gitDir === commonDir) {
        return err({ reason: "invalid-argument", args, exitCode: null, message: `refused: ${repo} is not the top of a linked worktree` });
      }
      return map(git(repo, args), none);
    },
    hasIgnored: (repo) => map(git(repo, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"]), (out) => out.split("\0").some((path) => path !== "")),
    writeTree: (repo) => map(git(repo, ["write-tree"]), trimmed),
    resetIndex: (repo) => map(git(repo, ["reset", "-q"]), none),
    async stageTree(repo, baseCommit, skipWorktree) {
      const readArgs = ["read-tree", `${baseCommit}^{tree}`];
      const refused = refuseOption(readArgs, baseCommit);
      if (refused !== undefined) return refused;
      const dir = await mkdtemp(join(tmpdir(), "tokama-stage-"));
      try {
        // No split index: with `core.splitIndex` and `index.skipHash` both set, git 2.54 loses every entry when it writes the new index a second time, and the tree comes out empty.
        // Set in the environment so all calls on the new index get it, `gitlinks` too.
        const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.splitIndex", GIT_CONFIG_VALUE_0: "false" };
        // The folder is named on the command line and sparse checkout is off, as in `addAll`.
        const inTree = ["--work-tree", repo, "-c", "core.sparseCheckout=false"];
        const read = await git(repo, readArgs, env);
        if (!read.ok) return read;
        if (skipWorktree.length > 0) {
          // `update-index` fails on a path the tree does not have (a file that was staged and flagged at Start, then removed).
          const tracked = await git(repo, ["ls-files", "-z"], env);
          if (!tracked.ok) return tracked;
          const known = new Set(tracked.value.split("\0"));
          const marking = skipWorktree.filter((path) => known.has(path));
          // On stdin, not argv: a sparse repo can have more paths than a command line holds.
          const marked =
            marking.length === 0 ? ok("") : await git(repo, ["update-index", "--skip-worktree", "-z", "--stdin"], env, marking.map((path) => `${path}\0`).join(""));
          if (!marked.ok) return marked;
        }
        // A new repo inside the worktree shows as an untracked folder ("name/"); `add -A` would record it as a bare pointer and enter it.
        const untracked = await git(repo, [...inTree, "ls-files", "--others", "--exclude-standard", "-z"], env);
        if (!untracked.ok) return untracked;
        const embedded = untracked.value.split("\0").filter((path) => path.endsWith("/"));
        if (embedded.length > 0) return ok({ kind: "embedded", paths: embedded });
        // The nested repos of the scratch index are those of the base tree (the flags set above change no mode), and a full commit id never changes: asked once per repo folder and commit.
        const linksKey = FULL_COMMIT_ID.test(baseCommit) ? `${repo}\0${baseCommit}` : undefined;
        const knownLinks = linksKey === undefined ? undefined : baseGitlinks.get(linksKey);
        const listing = knownLinks !== undefined ? ok(knownLinks) : await baseListing(repo, env);
        if (!listing.ok) return listing;
        if (linksKey !== undefined && knownLinks === undefined) {
          baseGitlinks.set(linksKey, listing.value);
          if (baseGitlinks.size > OBJECT_CACHE_SIZE) baseGitlinks.delete(baseGitlinks.keys().next().value!);
        }
        const links = listing.value.links;
        // A tracked `.gitattributes` that the worktree lacks: while `add -A` stages an earlier path, git reads the scratch index's copy of it and keeps those attributes for the rest of the run, though the tree will not hold the file. It leaves the index first.
        const gone: string[] = [];
        // One in a folder not named in UTF-8 cannot be taken out: `update-index` gets the name decoded with U+FFFD, finds no such entry, and exits 0. It is refused whether the worktree has it or not.
        const undecodable = [...listing.value.attributes.keys()].filter((name) => name.includes("�") && !skipWorktree.includes(name));
        if (undecodable.length > 0) return ok({ kind: "ignored-attributes", paths: undecodable });
        for (const name of listing.value.attributes.keys()) {
          if (skipWorktree.includes(name)) continue;
          const kept = await lstat(join(repo, ...name.split("/"))).then(
            () => true,
            (cause: unknown) => (hasCode(cause, "ENOENT") || hasCode(cause, "ENOTDIR") ? false : cause),
          );
          if (kept === false) gone.push(name);
          else if (kept !== true) return err({ reason: "failed", args: ["lstat"], exitCode: null, message: `cannot read ${name}: ${kept instanceof Error ? kept.message : String(kept)}` });
        }
        if (gone.length > 0) {
          const removed = await git(repo, ["update-index", "--force-remove", "-z", "--stdin"], env, gone.map((name) => `${name}\0`).join(""));
          if (!removed.ok) return removed;
        }
        const added = await git(repo, [...inTree, "add", "-A", ...leaveGitlinks(links)], env);
        if (!added.ok) return added;
        // `add` read the attributes from the worktree. A `.gitattributes` there that the tree will not hold would apply now and not at Finish.
        const hidden = await hiddenAttributes(repo, listing.value, untracked.value.split("\0").filter((path) => path !== ""), skipWorktree);
        if (!hidden.ok) return hidden;
        if (hidden.value.length > 0) return ok({ kind: "ignored-attributes", paths: hidden.value });
        // After `add`, which leaves these folders alone: the state is read from the files, never by running git in them. Nothing is spawned when the base tree has no nested repo.
        const nested = await submoduleStates(repo, links);
        if (!nested.ok) return nested;
        return await map(git(repo, ["write-tree"], env), (out): StagedTree => ({ kind: "staged", tree: out.trim(), nested: nested.value }));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async undoChanges(repo, tree, changes) {
      const readArgs = ["read-tree", tree];
      const refused = refuseOption(readArgs, tree);
      if (refused !== undefined) return refused;
      if (changes.length === 0) return ok(tree);
      const dir = await mkdtemp(join(tmpdir(), "tokama-undo-"));
      try {
        const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.splitIndex", GIT_CONFIG_VALUE_0: "false" };
        const read = await git(repo, readArgs, env);
        if (!read.ok) return read;
        // `--index-info` with mode 0 removes an entry; any other line sets it. The path is read up to its NUL.
        const lines = changes.map((c) => `${c.oldBlob === null ? "0" : c.oldMode} ${c.oldBlob ?? "0".repeat(tree.length)}\t${c.path}\0`).join("");
        const set = await git(repo, ["update-index", "-z", "--index-info"], env, lines);
        if (!set.ok) return set;
        return await map(git(repo, ["write-tree"], env), trimmed);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async restoreTree(repo, current, wanted) {
      const readCurrent = ["read-tree", current];
      // No submodule recursion: with `submodule.recurse=true` git would try to reset a submodule that is not populated in the worktree.
      const reset = ["read-tree", "--reset", "-u", "--no-recurse-submodules", wanted];
      const refused = refuseOption(readCurrent, current) ?? refuseOption(reset, wanted);
      if (refused !== undefined) return refused;
      const dir = await mkdtemp(join(tmpdir(), "tokama-restore-"));
      try {
        // A scratch index that holds what the worktree has now: a file the agent added is in it, so `-u` removes it.
        const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.splitIndex", GIT_CONFIG_VALUE_0: "false" };
        const read = await git(repo, readCurrent, env);
        if (!read.ok) return read;
        return await map(git(repo, ["--work-tree", repo, "-c", "core.sparseCheckout=false", ...reset], env), none);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async snapshotTree(repo, limits = SNAPSHOT_LIMITS) {
      const index = await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      if (!index.ok) return index;
      const dir = await mkdtemp(join(tmpdir(), "tokama-index-"));
      try {
        const env = { GIT_INDEX_FILE: join(dir, "index") };
        // Without the copy git would hash every file again; a repo with no index yet starts empty.
        await copyFile(index.value.trim(), env.GIT_INDEX_FILE).catch((cause: unknown) => {
          if (!hasCode(cause, "ENOENT")) throw cause;
        });
        // `add -A` would hash every untracked file, of any size and count: tracked changes go in
        // with `add -u`, and only the untracked files within the limits are named to `add`.
        // A file that vanishes between the listing and `add` (an editor's temp file) fails the
        // whole `add`: the listing is made again once.
        let staged: GitResult<SnapshotSkips> = err({ reason: "failed", args: [], exitCode: null, message: "not staged" });
        for (let tries = 0; tries < 2 && !staged.ok; tries++) {
          const untracked = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"], env);
          if (!untracked.ok) return untracked;
          const { keep, skipped } = await withinLimits(repo, untracked.value.split("\0").filter((path) => path !== ""), limits);
          const links = await gitlinks(repo, env);
          if (!links.ok) return links;
          const updated = await git(repo, ["add", "-u", ...leaveGitlinks(links.value)], env);
          if (!updated.ok) return updated;
          if (keep.length === 0) {
            staged = ok(skipped);
            continue;
          }
          const list = join(dir, "paths");
          await writeFile(list, keep.join("\0"));
          const added = await git(repo, ["add", `--pathspec-from-file=${list}`, "--pathspec-file-nul"], { ...env, GIT_LITERAL_PATHSPECS: "1" });
          staged = added.ok ? ok(skipped) : added;
        }
        if (!staged.ok) return staged;
        const { value: skipped } = staged;
        return await map(git(repo, ["write-tree"], env), (out) => ({ tree: out.trim(), skipped }));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async commit(repo, message) {
      const committed = await git(repo, ["commit", "-q", "--no-verify", "-m", message]);
      if (!committed.ok) return committed;
      return map(git(repo, ["rev-parse", "--verify", "HEAD"]), trimmed);
    },
    async identity(repo) {
      for (const who of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
        const found = await git(repo, ["var", who]);
        if (!found.ok) return found;
      }
      return ok(undefined);
    },
    async commitTree(repo, tree, parent, message) {
      const parents = typeof parent === "string" ? [parent] : [...parent];
      const args = ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message];
      return refuseOption(args, tree, ...parents) ?? map(git(repo, args), trimmed);
    },
    async currentRef(repo) {
      const args = ["symbolic-ref", "-q", "HEAD"];
      const out = await git(repo, args);
      // Exit 1: HEAD is detached.
      if (!out.ok && out.error.reason === "failed" && out.error.exitCode === 1) return ok(undefined);
      return out.ok ? ok(out.value.trim()) : out;
    },
    async isAncestor(repo, ancestor, descendant) {
      const args = ["merge-base", "--is-ancestor", ancestor, descendant];
      const refused = refuseOption(args, ancestor, descendant);
      if (refused !== undefined) return refused;
      const out = await git(repo, args);
      if (!out.ok && out.error.reason === "failed" && out.error.exitCode === 1) return ok(false);
      return out.ok ? ok(true) : out;
    },
    mergeTree,
    async mergeTreeChecked(repo, base, ours, theirs) {
      if (!(await supportsMergeBase())) return ok({ kind: "unsupported" });
      // `-t` lists the trees on the way too, as in `diffTreeChecked`; `theirs` and `ours` are commits, which diff-tree peels.
      const listing = (to: string) => ["diff-tree", "-r", "-t", "-z", "--raw", "--no-abbrev", "--no-renames", WITH_SUBMODULES, base, to, "--"];
      const refused = refuseOption(listing(ours), base, ours, theirs);
      if (refused !== undefined) return refused;
      const [oursListed, theirsListed] = await Promise.all([git(repo, listing(ours)), git(repo, listing(theirs))]);
      if (!oursListed.ok) return oursListed;
      if (!theirsListed.ok) return theirsListed;
      const plan = planMerge(base, ours, theirs, parseDiffTreeRaw(oursListed.value), parseDiffTreeRaw(theirsListed.value));
      const store = await mkdtemp(join(tmpdir(), "tokama-objects-"));
      try {
        const readings = await hashObjects(repo, plan, store);
        if (!readings.ok) return readings;
        const forged = forgedObjects(readings.value);
        if (forged.length > 0) return ok({ kind: "forged", forged });
        // The item's commit, as it hashed: one parent, the commit the item started from.
        const commitOf = (id: string) => readings.value.find((reading) => reading.request.kind === "commit" && reading.request.name === id);
        const parents = commitParents(commitOf(theirs));
        if (parents?.length !== 1 || parents[0] !== commitOf(base)?.id) return ok({ kind: "other-parent" });
        // The same merge in the private folder (it holds what hashed to its ids and nothing else, so a merge that reads another object fails) and in the repo's own.
        const inner = build(options, { GIT_OBJECT_DIRECTORY: store, GIT_ALTERNATE_OBJECT_DIRECTORIES: "" }, shared);
        const hashed = await looseIds(store);
        const [verified, real] = await Promise.all([inner.mergeTree(repo, ours, theirs, base), mergeTree(repo, ours, theirs, base)]);
        if (!verified.ok && !real.ok) return real;
        if (!verified.ok || !real.ok) return ok({ kind: "differs" });
        if (!verified.value.clean && !real.value.clean) return ok({ kind: "conflict", conflicts: verified.value.conflicts });
        if (!verified.value.clean || !real.value.clean || verified.value.tree !== real.value.tree) return ok({ kind: "differs" });
        // Git does not write an object that is stored already, so the repo's own folder may hold other content under the id of
        // a tree or file the merge made. The private folder got the real ones: the objects it gained are hashed in the repo's folder.
        const written = [...(await looseIds(store))].filter((id) => !hashed.has(id));
        if (written.length > 0) {
          const again = await hashObjects(repo, planWritten(written, verified.value.tree));
          if (!again.ok) return again;
          const forgedResult = forgedObjects(again.value);
          if (forgedResult.length > 0) return ok({ kind: "forged", forged: forgedResult });
        }
        return ok({ kind: "merged", tree: verified.value.tree });
      } finally {
        await rm(store, { recursive: true, force: true });
      }
    },
    async mergeFastForward(repo, commit) {
      const args = ["merge", "--ff-only", "--no-edit", "--no-verify", "-q", commit];
      return refuseOption(args, commit) ?? map(git(repo, args), none);
    },
    async remotePushUrls(repo, remote) {
      const refused = refuseOption(["config", "-z", "--get-all", `remote.${remote}.url`], remote);
      if (refused !== undefined) return refused;
      // One listing of both keys: the push URLs when the remote has any, else its URLs.
      const out = await git(repo, ["config", "-z", "--get-regexp", `^remote\\.${remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(pushurl|url)$`]);
      if (!out.ok) {
        // Exit 1: neither key is set.
        return out.error.reason === "failed" && out.error.exitCode === 1 ? ok([]) : out;
      }
      const urls: Record<"pushurl" | "url", string[] | undefined> = { pushurl: undefined, url: undefined };
      for (const record of out.value.split("\0")) {
        const newline = record.indexOf("\n");
        const key = newline < 0 ? record : record.slice(0, newline);
        // The key is read back exactly: the pattern above only narrows the listing.
        const name = key === `remote.${remote}.pushurl` ? "pushurl" : key === `remote.${remote}.url` ? "url" : undefined;
        if (name !== undefined) (urls[name] ??= []).push(newline < 0 ? "" : record.slice(newline + 1));
      }
      return ok((urls.pushurl ?? urls.url ?? []).filter((value) => value !== ""));
    },
    async filteredPaths(repo, paths) {
      if (paths.length === 0) return ok([]);
      const configured = await git(repo, ["config", "-z", "--show-scope", "--name-only", "--get-regexp", "^filter\\."]);
      // Exit 1: no filter is configured anywhere.
      if (!configured.ok && configured.error.reason === "failed" && configured.error.exitCode === 1) return ok([]);
      if (!configured.ok) return configured;
      const drivers = new Set<string>();
      const fields = configured.value.split("\0");
      for (let at = 0; at + 1 < fields.length; at += 2) {
        const name = fields[at + 1]!;
        if ((fields[at] === "global" || fields[at] === "system") && name.lastIndexOf(".") > "filter.".length - 1) drivers.add(name.slice("filter.".length, name.lastIndexOf(".")));
      }
      if (drivers.size === 0) return ok([]);
      return map(git(repo, ["check-attr", "-z", "filter", "--", ...paths]), (out) => {
        const attrs = out.split("\0");
        const found = new Set<string>();
        for (let at = 0; at + 2 < attrs.length; at += 3) if (drivers.has(attrs[at + 2]!)) found.add(attrs[at]!);
        return [...found];
      });
    },
    async hashFiles(repo, paths) {
      const sendable = paths.filter((path) => !path.includes("\n") && !path.startsWith('"'));
      if (sendable.length === 0) return ok(new Map());
      const out = await git(repo, ["hash-object", "--stdin-paths"], {}, `${sendable.join("\n")}\n`);
      if (!out.ok) return out;
      const ids = out.value.split("\n").filter((line) => line !== "");
      if (ids.length !== sendable.length) return err({ reason: "failed", args: ["hash-object", "--stdin-paths"], exitCode: 0, message: "hash-object answered for another number of files" });
      return ok(new Map(sendable.map((path, at) => [path, ids[at]!])));
    },
    async eolCrlfPaths(repo, paths, crlfByConfig) {
      if (paths.length === 0) return ok([]);
      const checked = await git(repo, ["check-attr", "-z", "eol", "text", "crlf", "--", ...paths]);
      if (!checked.ok) return checked;
      const attrs = checked.value.split("\0");
      const seen = new Map<string, { eol?: string; text?: string; crlf?: string }>();
      for (let at = 0; at + 2 < attrs.length; at += 3) {
        const found = seen.get(attrs[at]!) ?? {};
        if (attrs[at + 1] === "eol") found.eol = attrs[at + 2]!;
        else if (attrs[at + 1] === "text") found.text = attrs[at + 2]!;
        else if (attrs[at + 1] === "crlf") found.crlf = attrs[at + 2]!;
        seen.set(attrs[at]!, found);
      }
      const byAttribute: string[] = [];
      const byConfig: string[] = [];
      for (const [path, found] of seen) {
        // With `text` not given, git reads the legacy `crlf` attribute: `-crlf` is binary and `eol=crlf` does nothing.
        if (found.eol === "crlf" && (found.text === "set" || (found.text === "unspecified" && found.crlf === "unspecified"))) byAttribute.push(path);
        else if (found.eol === "unspecified" && found.text === "set") byConfig.push(path);
      }
      return ok(crlfByConfig ? [...byAttribute, ...byConfig] : byAttribute);
    },
    async crlfFromConfig(repo) {
      const config = await git(repo, ["config", "-z", "--show-origin", "--get-regexp", "^(core\\.(autocrlf|eol|attributesfile)|include\\.path|includeif\\..*\\.path)$"]);
      // Exit 1: no key is set anywhere.
      if (!config.ok && !(config.error.reason === "failed" && config.error.exitCode === 1)) return config;
      const unresolved = (message: string) => err({ reason: "failed" as const, args: ["config", "core.attributesFile"], exitCode: 0, message });
      const home = process.env["HOME"];
      /** A path value of config as git reads it, against `folder` when relative; undefined when it cannot be resolved here. */
      const resolvePath = (value: string, folder: string): string | undefined => {
        if (value === "~" || value.startsWith("~/")) return home === undefined || home === "" ? undefined : resolve(home, value.slice(2));
        return value.startsWith("~") || value.startsWith("%(") ? undefined : resolve(folder, value);
      };
      // Records are `file:<origin>\0<key>\n<value>\0`; the last value wins, as in git. A key with no `=` is true and has no value after its name.
      const values = new Map<string, string>();
      const included: string[] = [];
      const fields = config.ok ? config.value.split("\0") : [];
      for (let at = 0; at + 1 < fields.length; at += 2) {
        const origin = fields[at]!;
        const field = fields[at + 1]!;
        const split = field.indexOf("\n");
        const key = split < 0 ? field : field.slice(0, split);
        const value = split < 0 ? "true" : field.slice(split + 1);
        // Every file a value comes from, and every file an include names, may be a tracked file that a merge rewrites.
        const originFile = origin.startsWith("file:") ? resolve(repo, origin.slice("file:".length)) : undefined;
        if (originFile !== undefined) included.push(originFile);
        if (key === "include.path" || /^includeif\..*\.path$/.test(key)) {
          const target = originFile === undefined || split < 0 ? undefined : resolvePath(value, dirname(originFile));
          if (target === undefined) return unresolved(`${key} names a path that Tokama cannot resolve`);
          included.push(target);
        } else values.set(key, value);
      }
      // Values are compared whole, as git does: `"crlf "` is not `crlf` (git then leaves core.eol unset).
      const autocrlf = (values.get("core.autocrlf") ?? "").toLowerCase();
      // Only a plain true counts: an odd value leaves the file reported (git itself refuses most of them).
      const autocrlfTrue = autocrlf === "true" || autocrlf === "yes" || autocrlf === "on" || /^\+?0*[1-9]\d*$/.test(autocrlf);
      const crlf = autocrlf !== "input" && (autocrlfTrue || (values.get("core.eol") ?? "").toLowerCase() === "crlf");
      const named = values.get("core.attributesfile");
      if (named === undefined) {
        // Unset: git reads $XDG_CONFIG_HOME/git/attributes. The git Tokama runs gets no XDG_CONFIG_HOME, so it reads the one under HOME.
        return ok({ crlf, attributesFile: home === undefined || home === "" ? undefined : join(home, ".config", "git", "attributes"), included });
      }
      const attributesFile = resolvePath(named.startsWith(OPTIONAL_PATH) ? named.slice(OPTIONAL_PATH.length) : named, repo);
      return attributesFile === undefined ? unresolved("core.attributesFile names a path that Tokama cannot resolve") : ok({ crlf, attributesFile, included });
    },
    async symlinksEnabled(repo) {
      const out = await git(repo, ["config", "--type=bool", "--get", "core.symlinks"]);
      // Exit 1: the key is not set, which means links are written as links.
      if (!out.ok && out.error.reason === "failed" && out.error.exitCode === 1) return ok(true);
      return map(Promise.resolve(out), (value) => value.trim() !== "false");
    },
    async verifiedBlob(repo, id, maxBytes) {
      const args = ["cat-file", "blob", id];
      const refused = refuseOption(args, id);
      if (refused !== undefined) return refused;
      const read: { blob?: Buffer } = {};
      const asked = await gitCapped(repo, args, 0, {}, undefined, async (file) => {
        try {
          if ((await lstat(file)).size <= maxBytes) {
            const bytes = await readFile(file);
            if (blobHasher(id, bytes.length).update(bytes).digest("hex") === id) read.blob = bytes;
          }
        } catch {
          // No bytes: the caller sees undefined.
        }
        return { text: "", cut: false };
      });
      return asked.ok ? ok(read.blob) : asked;
    },
    async ancestryProven(repo, ancestor, descendant) {
      if (ancestor === descendant) return ok({ kind: "proved" });
      const args = ["rev-list", "--ancestry-path", `${ancestor}..${descendant}`, "--"];
      const refused = refuseOption(args, ancestor, descendant);
      if (refused !== undefined) return refused;
      const listed = await git(repo, args);
      if (!listed.ok) return listed;
      const between = listed.value.split("\n").filter((line) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line));
      const readings = await hashObjects(repo, planCommits(between));
      if (!readings.ok) return readings;
      const forged = forgedObjects(readings.value);
      if (forged.length > 0) return ok({ kind: "forged", forged });
      const parentsOf = new Map(readings.value.map((reading) => [reading.id, commitParents(reading)] as const));
      const seen = new Set<string>();
      const queue = [descendant];
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (id === ancestor) return ok({ kind: "proved" });
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push(...(parentsOf.get(id) ?? []));
      }
      return ok({ kind: "broken" });
    },
    async diffNames(repo, from, to) {
      const args = ["diff", "--name-only", "-z", "--no-renames", ...DIFF_SAFE, WITH_SUBMODULES, from, to, "--"];
      return refuseOption(args, from, to) ?? map(git(repo, args), (out) => out.split("\0").filter((path) => path !== ""));
    },
    async revListCount(repo, from, to) {
      const args = ["rev-list", "--count", `${from}..${to}`, "--"];
      const refused = refuseOption(args, from, to);
      if (refused !== undefined) return refused;
      const out = await git(repo, args);
      if (!out.ok) return out;
      const count = Number.parseInt(out.value.trim(), 10);
      return Number.isNaN(count) ? err({ reason: "failed", args, exitCode: null, message: `unexpected rev-list output: ${JSON.stringify(out.value.slice(0, 40))}` }) : ok(count);
    },
    async remoteResolvedPushUrl(repo, remote) {
      const args = ["remote", "get-url", "--push", remote];
      return refuseOption(args, remote) ?? map(git(repo, args), trimmed);
    },
    async push(repo, target, commit, branch, pushOptions = {}) {
      const args = ["push", "--no-verify", "--porcelain", target, `${commit}:refs/heads/${branch}`];
      const refused = refuseOption(args, target, commit, branch);
      if (refused !== undefined) return refused;
      if (!/^[0-9a-f]{40,64}$/.test(commit)) return err({ reason: "invalid-argument", args, exitCode: null, message: `refused commit: ${JSON.stringify(commit)}` });
      const sock = pushOptions.sshAuthSock;
      return map(git(repo, args, sock === undefined || sock === "" ? {} : { SSH_AUTH_SOCK: sock }), none);
    },
    async updateRef(repo, ref, newId, oldId) {
      // No deref: a ref that was turned into a link to another branch is not followed to it.
      const args = ["update-ref", "--no-deref", ref, newId, oldId];
      const refused = refuseOption(args, ref, newId, oldId);
      if (refused !== undefined) return refused;
      if (!ref.startsWith("refs/")) {
        return err({ reason: "invalid-argument", args, exitCode: null, message: `refused ref outside refs/: ${JSON.stringify(ref)}` });
      }
      return map(git(repo, args), none);
    },
    async revParse(repo, rev) {
      const args = ["rev-parse", "--verify", rev];
      const refused = refuseOption(args, rev);
      if (refused !== undefined) return refused;
      // `<full commit id>^{tree}` is asked at many places of an attempt and its answer cannot change: the id is a hash of the commit, tree included.
      // Only a found tree is kept; a name (`HEAD`, a branch) moves and is always asked.
      const key = FULL_ID_TREE.test(rev) ? `${repo}\0${rev}` : undefined;
      const known = key === undefined ? undefined : treeIds.get(key);
      if (known !== undefined) return ok(known);
      const found = await map(git(repo, args), trimmed);
      if (key !== undefined && found.ok) {
        treeIds.set(key, found.value);
        if (treeIds.size > OBJECT_CACHE_SIZE) treeIds.delete(treeIds.keys().next().value!);
      }
      return found;
    },
    async worktreeAdd(repo, path, branch, startPoint, beforeCheckout) {
      const args = ["worktree", "add", "-q", "--no-checkout", "-b", branch, "--", path, startPoint];
      const refused = refuseOption(args, path, branch, startPoint);
      if (refused !== undefined) return refused;
      const added = await git(repo, args);
      if (!added.ok) return added;
      if (beforeCheckout !== undefined) {
        const prepared = await beforeCheckout();
        if (!prepared.ok) return prepared;
      }
      // The checkout runs in the new worktree, with overrides for the config it sees. Like `worktree add`, it does not recurse into
      // submodules: with `submodule.recurse=true` a bare `reset --hard` fails on a submodule that is not populated.
      return map(git(path, ["reset", "-q", "--hard", "--no-recurse-submodules"]), none);
    },
    async hasIndex(worktree) {
      const index = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      if (!index.ok) return index;
      return ok(await lstat(index.value.trim()).then(() => true, () => false));
    },
    async blockPush(repo, worktree) {
      const remotes = await git(repo, ["remote"]);
      if (!remotes.ok) return remotes;
      const names = remotes.value.split("\n").filter((name) => name !== "");
      // One listing of every setting, in all scopes and includes followed as `--get-all` does, instead of one call per key.
      const listed = await git(repo, ["config", "-z", "--list"]);
      if (!listed.ok) return listed;
      const settings = new Map<string, string[]>();
      for (const record of listed.value.split("\0")) {
        if (record === "") continue;
        const newline = record.indexOf("\n");
        const key = newline < 0 ? record : record.slice(0, newline);
        settings.set(key, [...(settings.get(key) ?? []), newline < 0 ? "" : record.slice(newline + 1)]);
      }
      const values = (key: string): string[] => (settings.get(key) ?? []).filter((value) => value !== "");
      // `core.bare` and `core.worktree` of the shared config describe the main checkout. With
      // `extensions.worktreeConfig` git applies them to every linked worktree, so a bare clone with
      // worktrees (`core.bare`) and a submodule checkout (`core.worktree`) would break for the person
      // in every worktree. Git moves the two keys itself before it sets the extension; Tokama leaves
      // such a repo as it is: the block is a guard, not a reason to change a layout.
      // `git init` writes `core.bare = false`, which is no reason to ask: any other value (or text) is read by git itself, and a value it cannot read is an error.
      if ((settings.get("core.bare") ?? []).some((value) => value !== "false")) {
        const bare = await git(repo, ["config", "--local", "--type=bool", "--get", "core.bare"]);
        if (bare.ok) {
          if (bare.value.trim() === "true") return ok(undefined);
        } else if (!(bare.error.reason === "failed" && bare.error.exitCode === 1)) {
          // Exit 1 is "not set in the local config"; anything else is a git that cannot be read.
          return bare;
        }
      }
      if (values("core.worktree").length > 0) return ok(undefined);
      const enabled = await git(repo, ["config", "extensions.worktreeConfig", "true"]);
      if (!enabled.ok) return enabled;
      const remoteUrls: string[] = [];
      // What goes into the worktree's own config, in file order: `remote.<name>.pushurl`, then the `insteadOf` and `pushInsteadOf` URLs.
      const pushUrlRecords: string[] = [];
      const rewrittenPushUrls = new Set<string>();
      for (const name of names) {
        // The key is `remote.<name>.pushurl`: a name with a dot or a dash is a subsection, never an option.
        const pushUrls = values(`remote.${name}.pushurl`);
        const urls = values(`remote.${name}.url`);
        remoteUrls.push(...urls);
        // The URL after the person's own `url.<x>.insteadOf` rewrites: an agent can type that one too (`git push gh-work:org/orders-api.git`).
        // Only a remote the repo has a URL for: one that has a section only in the person's global config is no remote to `get-url` (it exits 2).
        if (urls.length > 0) {
          const rewritten = await git(repo, ["remote", "get-url", "--all", name]);
          if (!rewritten.ok) return rewritten;
          remoteUrls.push(...rewritten.value.split("\n").filter((url) => url !== ""));
        }
        pushUrlRecords.push(`remote.${name}.pushurl\n${BLOCKED_PUSH_URL}`);
        for (const url of pushUrls) rewrittenPushUrls.add(url);
      }
      // `git push <url>` names no remote: every kind of URL a push can go to is sent to the blocked one, and so is each remote's own URL
      // as written and as `git remote -v` shows it (an ssh alias such as `gh-work:org/orders-api.git` starts with none of the prefixes). A fetch is not a push.
      // Written for a repo with no remote too.
      // An scp-like URL (`gh-work:org/orders-api.git`) is also typed without `.git` or without the user: its `host:` is a prefix too.
      const hostPrefixes = remoteUrls.flatMap((url) => {
        const scp = /^(?:([^@/:]+)@)?([^@/:]+:)(?!\/\/)/.exec(url);
        return scp === null ? [] : [`${scp[1] === undefined ? "" : `${scp[1]}@`}${scp[2]}`, scp[2]!];
      });
      const pushPrefixes = new Set([...PUSH_URL_PREFIXES, ...remoteUrls, ...hostPrefixes]);
      // All entries go into the worktree's own config file in one write, not one `git config --worktree` call each. Then git lists that file
      // alone (`config --file`, includes not followed) and the entries written must come last in it, as written; an earlier push URL must be one the block rewrites.
      // It does not see config that git reads only in the worktree (an include in a copied file, an `insteadOf` back to the real URL): that takes a write to the repo's git folder, which allows a push anyway.
      const located = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "config.worktree"]);
      if (!located.ok) return located;
      const file = located.value.replace(/\n$/, "");
      const expected = [
        ...pushUrlRecords,
        ...[...rewrittenPushUrls].map((url) => `url.${BLOCKED_PUSH_URL}.insteadof\n${url}`),
        ...[...pushPrefixes].map((prefix) => `url.${BLOCKED_PUSH_URL}.pushinsteadof\n${prefix}`),
      ];
      const text = [
        ...names.map((name) => `[remote ${configSubsection(name)}]\n\tpushurl = ${configValue(BLOCKED_PUSH_URL)}\n`),
        `[url ${configSubsection(BLOCKED_PUSH_URL)}]\n`,
        ...[...rewrittenPushUrls].map((url) => `\tinsteadOf = ${configValue(url)}\n`),
        ...[...pushPrefixes].map((prefix) => `\tpushInsteadOf = ${configValue(prefix)}\n`),
      ].join("");
      const args = ["config", "--file", file, "--list", "-z"];
      try {
        // Appended, never followed through a link; the leading line break ends a last line that has none.
        const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
        try {
          await handle.writeFile(`\n${text}`);
        } finally {
          await handle.close();
        }
      } catch (cause) {
        return err({ reason: "failed", args, exitCode: null, message: `cannot write the worktree's config: ${(cause as Error).message}` });
      }
      const written = await configRecords(file);
      if (!written.ok) return written;
      const head = written.value.slice(0, written.value.length - expected.length);
      const tail = written.value.slice(written.value.length - expected.length);
      if (written.value.length < expected.length || tail.some((record, i) => record !== expected[i])) {
        return err({ reason: "failed", args, exitCode: null, message: "the worktree's config does not read back as the push block that was written" });
      }
      // A push URL that was in the file before (git copies the main checkout's `config.worktree` into a new worktree) is pushed to as well: pushes go to
      // every value of `pushurl`. It is harmless only when it is one of the URLs that `insteadOf` sends to the blocked one.
      const pushUrlKeys = new Set(pushUrlRecords.map((record) => record.slice(0, record.indexOf("\n"))));
      const unblocked = head.find((record) => {
        const key = record.split("\n", 1)[0]!;
        return pushUrlKeys.has(key) && !rewrittenPushUrls.has(record.slice(key.length + 1));
      });
      if (unblocked !== undefined) {
        return err({ reason: "failed", args, exitCode: null, message: `the worktree's config already holds a push URL that is not blocked: ${unblocked.split("\n", 1)[0]}` });
      }
      return ok(undefined);
    },
    async worktreeAddDetached(repo, path, commit) {
      const args = ["worktree", "add", "-q", "--no-checkout", "--detach", "--", path, commit];
      const refused = refuseOption(args, path, commit);
      if (refused !== undefined) return refused;
      if (!/^[0-9a-f]{40,64}$/.test(commit)) return err({ reason: "invalid-argument", args, exitCode: null, message: `refused commit: ${JSON.stringify(commit)}` });
      const added = await git(repo, args);
      if (!added.ok) return added;
      // The checkout runs in the new worktree, with overrides for the config it sees; no submodule recursion, as in `worktreeAdd`.
      return map(git(path, ["reset", "-q", "--hard", "--no-recurse-submodules"]), none);
    },
    async worktreeRemove(repo, path, removeOptions = {}) {
      const args = ["worktree", "remove", "--force", "--", path];
      const refused = refuseOption(args, path);
      if (refused !== undefined) return refused;
      if (removeOptions.force !== true) {
        // git's own clean check runs `status` in the worktree with the main repo's overrides.
        const statusArgs = ["status", "--porcelain", "-z", "--untracked-files=all", NO_SUBMODULES];
        const status = await git(path, statusArgs);
        if (!status.ok) return status;
        if (status.value !== "") {
          return err({ reason: "failed", args, exitCode: null, message: `worktree has changes or untracked files: ${path}` });
        }
        // A checked-out nested repo (submodule) is refused as plain `worktree remove` refuses it:
        // its work (an untracked file, a commit on another branch, a stash) lives in its own git
        // data, which `status` here may not show (ignore settings, a global status config) and
        // which the removal deletes. Discarding it needs `force`.
        const links = await gitlinks(path);
        if (!links.ok) return links;
        for (const nested of links.value) {
          if (await lstat(join(path, ...nested.split("/"), ".git")).then(() => true, () => false)) {
            return err({ reason: "failed", args, exitCode: null, message: `worktree has a nested repo with its own git data: ${nested}` });
          }
        }
      }
      // One --force skips the clean check done above; a locked worktree still needs two.
      return map(git(repo, args), none);
    },
    worktreeList: (repo) => map(git(repo, ["worktree", "list", "--porcelain", "-z"]), parseWorktreeList),
    worktreePrune: (repo) => map(git(repo, ["worktree", "prune"]), none),
    async branchDelete(repo, branch) {
      const args = ["branch", "-D", branch];
      return refuseOption(args, branch) ?? map(git(repo, args), none);
    },
    async lsTree(repo, rev) {
      const args = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", rev];
      return refuseOption(args, rev) ?? map(git(repo, args), (out) => out.split("\0").filter((path) => path !== ""));
    },
    async lsRoot(repo, rev) {
      const args = ["ls-tree", "-z", "--name-only", "--full-tree", rev];
      return refuseOption(args, rev) ?? map(git(repo, args), (out) => out.split("\0").filter((name) => name !== ""));
    },
    gitDirs: (repo) =>
      map(git(repo, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]), (out) => {
        const [gitDir = "", commonDir = ""] = out.split("\n");
        return { gitDir, commonDir };
      }),
    async configList(file) {
      const args = ["config", "--file", file, "--list", "-z"];
      if (!isAbsolute(file)) return err({ reason: "invalid-argument", args, exitCode: null, message: `refused relative path: ${JSON.stringify(file)}` });
      return configRecords(file);
    },
    async checkGitVersion() {
      const args = ["--version"];
      const out = await raw(tmpdir(), args);
      if (!out.ok) return out;
      if (!atLeast(out.value, MIN_GIT_VERSION)) {
        return err({
          reason: "unsupported-version",
          args,
          exitCode: 0,
          message: `git ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor} or newer is required; found: ${out.value.trim()}`,
          found: out.value.trim(),
        });
      }
      return ok(out.value.trim());
    },
    async partialClone(repo) {
      // A remote with a partial-clone filter is a promisor remote to git even without `promisor`.
      const out = await git(repo, ["config", "-z", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$"]);
      // Exit 1: neither is set.
      if (!out.ok) return out.error.reason === "failed" && out.error.exitCode === 1 ? ok(false) : out;
      return ok(
        out.value
          .split("\0")
          .filter((record) => record !== "")
          .some((record) => {
            const [key = "", ...rest] = record.split("\n");
            // Any extensions.partialclone or partialclonefilter value counts; a promisor flag is a git boolean.
            return !key.endsWith(".promisor") || gitTrue(rest.length === 0 ? undefined : rest.join("\n"));
          }),
      );
    },
  };
}

/** A config value as a quoted string: `\`, `"`, line break and tab escaped as git reads them. */
function configValue(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

/** A config subsection name (`[remote "<name>"]`) as written in a file. */
const configSubsection = (name: string): string => `"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * A git boolean, read to fail closed: a key with no value is true; only "false", "no", "off", an
 * empty value and a zero (git also reads 0x0 and 0k) are false. Any other text counts as true.
 */
function gitTrue(value: string | undefined): boolean {
  if (value === undefined) return true;
  const text = value.trim().toLowerCase();
  return !(text === "" || text === "false" || text === "no" || text === "off" || /^[+-]?(0x)?0+[kmg]?$/.test(text));
}

/** The first `maxBytes` of a file as UTF-8, and whether the file has more. */
async function readPrefix(path: string, maxBytes: number): Promise<{ text: string; cut: boolean }> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), cut: size > maxBytes };
  } finally {
    await handle.close();
  }
}

/** Reads major and minor from `git --version` ("git version 2.54.0 (Apple Git-157)"). */
export function parseGitVersion(out: string): { major: number; minor: number } | undefined {
  const match = /^git version (\d+)\.(\d+)/.exec(out.trim());
  return match === null ? undefined : { major: Number(match[1]), minor: Number(match[2]) };
}

/** Whether `git --version` output names a version of at least `min`. Output that cannot be read is not. */
function atLeast(versionText: string, min: { major: number; minor: number }): boolean {
  const version = parseGitVersion(versionText);
  return version !== undefined && (version.major > min.major || (version.major === min.major && version.minor >= min.minor));
}

/**
 * Whether this git honours GIT_NO_LAZY_FETCH (2.44 or newer). False when the version cannot be
 * read.
 */
export function supportsNoLazyFetch(versionText: string): boolean {
  return atLeast(versionText, NO_LAZY_FETCH_GIT_VERSION);
}

/** Parses `status --porcelain -z` (v1): "XY path\0", plus "orig\0" after a rename or copy in either column. */
export function parseStatus(out: string): StatusEntry[] {
  const fields = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const index = field.charAt(0);
    const worktree = field.charAt(1);
    const path = field.slice(3);
    if ("RC".includes(index) || "RC".includes(worktree)) {
      const origPath = fields[++i] ?? "";
      entries.push({ index, worktree, path, origPath });
    } else {
      entries.push({ index, worktree, path });
    }
  }
  return entries;
}

/** Parses `diff --numstat -z --no-renames`: "added\tremoved\tpath\0"; "-" counts mean binary. */
export function parseNumstat(out: string): NumstatEntry[] {
  const count = (value: string) => (value === "-" ? null : Number(value));
  return out
    .split("\0")
    .filter((field) => field !== "")
    .map((field) => {
      const [added = "", removed = "", ...path] = field.split("\t");
      return { path: path.join("\t"), added: count(added), removed: count(removed) };
    });
}

/**
 * Parses `diff --raw -z` with renames: `:<mode> <mode> <blob> <blob> <status>` then the path, or
 * for a rename or copy (status R or C with a score) the old path and then the new one.
 */
export function parseDiffRaw(out: string): { status: string; path: string; oldPath?: string }[] {
  const fields = out.split("\0");
  const entries: { status: string; path: string; oldPath?: string }[] = [];
  for (let i = 0; i + 1 < fields.length; ) {
    const meta = fields[i]!;
    if (!meta.startsWith(":")) {
      i++;
      continue;
    }
    const status = (meta.split(" ")[4] ?? "").slice(0, 1);
    if (status === "R" || status === "C") {
      entries.push({ status, oldPath: fields[i + 1]!, path: fields[i + 2] ?? "" });
      i += 3;
    } else {
      entries.push({ status, path: fields[i + 1]! });
      i += 2;
    }
  }
  return entries;
}

/**
 * Splits the output of `diff --raw --numstat -z` into its two parts. The raw records come first:
 * each is a `:<modes> <blobs> <status>` field followed by one path (two after a rename or copy), so
 * the parts are told apart by walking the records, never by looking at the paths. A numstat record
 * starts with a count or `-`, never with `:`.
 */
export function splitRawAndNumstat(out: string): { raw: string; numstat: string } {
  const fields = out.split("\0");
  let end = 0;
  while (end < fields.length && fields[end]!.startsWith(":")) {
    const status = (fields[end]!.split(" ")[4] ?? "").slice(0, 1);
    end += status === "R" || status === "C" ? 3 : 2;
  }
  return { raw: fields.slice(0, end).map((field) => `${field}\0`).join(""), numstat: fields.slice(end).join("\0") };
}

/**
 * Parses `diff --numstat -z` with renames: "added\tremoved\tpath\0", or for a rename
 * "added\tremoved\t\0old\0new\0"; "-" counts mean binary. Keyed by the new path.
 */
export function parseNumstatRenames(out: string): NumstatEntry[] {
  const count = (value: string) => (value === "-" ? null : Number(value));
  const fields = out.split("\0");
  const entries: NumstatEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field === "") continue;
    const [added = "", removed = "", ...rest] = field.split("\t");
    let path = rest.join("\t");
    if (path === "") {
      path = fields[i + 2] ?? "";
      i += 2;
    }
    entries.push({ path, added: count(added), removed: count(removed) });
  }
  return entries;
}

const NO_BLOB = /^0+$/;

/** Parses `diff-tree -r -z --raw`: `:<mode> <mode> <blob> <blob> <status>` then the path, NUL-separated. */
export function parseDiffTreeRaw(out: string, latin1 = false): TreeChange[] {
  const fields = out.split("\0");
  const changes: TreeChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i]!;
    if (!meta.startsWith(":")) continue;
    const [oldMode = "", newMode = "", oldBlob = "", newBlob = "", status = ""] = meta.slice(1).split(" ");
    // With `latin1` each char of the field is one byte of the name.
    const bytes = latin1 ? Buffer.from(fields[i + 1]!, "latin1") : undefined;
    const path = bytes === undefined ? fields[i + 1]! : bytes.toString("utf8");
    changes.push({
      path,
      ...(bytes !== undefined && !bytes.equals(Buffer.from(path)) && { raw: bytes }),
      status: status.slice(0, 1),
      oldMode,
      newMode,
      oldBlob: NO_BLOB.test(oldBlob) ? null : oldBlob,
      newBlob: NO_BLOB.test(newBlob) ? null : newBlob,
    });
  }
  return changes;
}

/** Parses `worktree list --porcelain -z`: attribute fields, each worktree ended by an empty field. */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: { path: string; head?: string; branch?: string; detached: boolean; bare: boolean } | undefined;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (current !== undefined) entries.push(current);
      current = undefined;
      continue;
    }
    const space = field.indexOf(" ");
    const key = space === -1 ? field : field.slice(0, space);
    const value = space === -1 ? "" : field.slice(space + 1);
    if (key === "worktree") current = { path: value, detached: false, bare: false };
    else if (current === undefined) continue;
    else if (key === "HEAD") current.head = value;
    else if (key === "branch") current.branch = value;
    else if (key === "detached") current.detached = true;
    else if (key === "bare") current.bare = true;
  }
  if (current !== undefined) entries.push(current);
  return entries;
}
