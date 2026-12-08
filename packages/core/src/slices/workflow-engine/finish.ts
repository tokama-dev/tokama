// Finish actions on a done item: merge its commit into the base branch, open a pull request, or
// discard its worktree and branch. Each is a change outside the worktree, so it runs only on the
// engineer's own command, and Tokama runs it itself, never inside an agent call.
//
// The log is the state: `finish_started` is written before anything is touched, and a result
// event (merged, pr_opened, discarded or finish_failed) after; Open PR writes branch_pushed
// between its push and gh. Later the engineer's open drawer reads the pull request's state again
// (`refreshPullRequest`); a change is recorded as pr_state_changed. A start that finds an action
// recorded as running (the engine stopped during it) records it as interrupted; every action can
// simply run again. Actions on one repo run one at a time, since a merge moves the engineer's
// checkout. Details never hold this machine's paths or a remote's user info.
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Clock, systemClock } from "../../kernel/clock/index.js";
import { isThere, readTextFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import type { Git } from "../../kernel/git/index.js";
import type { ProcessRunner } from "../../kernel/process/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { type CommandErrorCode, type FinishAction, type FinishRefusal, type GitChange, type ItemEventBody, type ItemId, type RepoId, type StoredItem, workHeadline } from "../../kernel/schemas/index.js";
import { cutText, scrubPaths } from "../../kernel/text/index.js";
import type { RemovedRepo, Repo } from "../config/index.js";
import { REPLACE_REFS_LISTED, sharedGitHashes, sharedGitSettings, type GitSetting, type ReplaceRefs, type TamperChange } from "../integrity/index.js";
import type { ItemStore } from "../items/index.js";
import { digestOf, sharedEntries, steeringChanges, steeringEntries, type SteeringEntry } from "./protect.js";
import { branchRef } from "./moved-refs.js";
import { readSetupFiles, SETUP_FILES_FILE } from "./setup-files.js";
import { removeScratchFolder, discardRemovedWorktree, discardWorktree, ghStatus, hostedRepo, mergeItem, openPullRequest, pushItem, pushTarget, readCopyPath, readPullRequestState, removeItemFolder, removeReadCopy, withoutUserInfo, worktreePath, type ItemWorktree } from "../worktrees/index.js";

export interface FinishDeps {
  readonly store: ItemStore;
  readonly git: Git;
  /** Runs gh. */
  readonly runner: ProcessRunner;
  readonly repo: (id: RepoId) => Repo | undefined;
  /** A repo removed from Tokama, as it was when removed: its items can still be discarded, and nothing else is done for them. */
  readonly removedRepo?: (id: RepoId) => RemovedRepo | undefined;
  /** Where the scratch folders of items with no repo are. Absent: such an item cannot be discarded here. */
  readonly scratchRoot?: string;
  /** Where a note about something Discard left behind goes. */
  readonly log?: (message: string) => void;
  /** argv that starts gh. Default: `["gh"]`. */
  readonly ghCommand?: readonly [string, ...string[]];
  /** The SSH agent socket, given to a push to an SSH remote and to nothing else. */
  readonly sshAuthSock?: string;
  /** Runs a merge or discard that writes these refs, so a step running on the repo is not blamed for them. */
  readonly aroundRefs: <T>(repoPath: string, refs: readonly string[], write: () => Promise<T>) => Promise<T>;
  /** Local-only mode: nothing leaves the machine, so the pull request state is not read. */
  readonly localOnly?: boolean;
  /** A repo whose data stays on this machine: the pull request state of its items is not read. Default: none is. */
  readonly repoLocalOnly?: (id: RepoId) => boolean;
  /** Spaces the state reads of one item. Default: the system clock. */
  readonly clock?: Clock;
}

export interface FinishError {
  readonly code: CommandErrorCode;
  readonly message: string;
}

export interface Finisher {
  /** Records the start (with the id of the key that signed it, when there is one) and runs the action in the background; its result comes as item events. */
  start(itemId: ItemId, action: FinishAction, approver?: string): Result<null, FinishError>;
  /** Takes the git config and hooks a Finish action was refused for as the item's new baseline. */
  acceptGitChanges(itemId: ItemId): Promise<Result<null, FinishError>>;
  /**
   * Reads the state of the item's pull request from the code host and records it when it changed.
   * Says nothing when gh cannot answer: the last known state stays. One read at a time per item,
   * and none within 30 s of the last one. In local-only mode, and for a repo set to local-only, it reads nothing.
   */
  refreshPullRequest(itemId: ItemId): Promise<Result<null, FinishError>>;
  /** For a restart: actions recorded as running, on items this host owns, end as interrupted. */
  recover(): void;
  /** Settles once the item's action has ended. */
  settled(itemId: ItemId): Promise<void>;
  /** Refuses new actions and waits for the running ones. */
  close(): Promise<void>;
}

const DETAIL_MAX = 500;
/** The steering baseline the run loop writes beside the item's log at Start, and the git settings kept with it. */
const BASELINE_FILE = "baseline.json";
export const GIT_SETTINGS_FILE = "baseline-git.json";
const VALUE_MAX = 160;
const CHANGES_MAX = 30;
/** The pause after a pull request state read before the same item is read again. */
const STATE_READ_GAP_MS = 30_000;

/** `replaceRefs` is absent from a record kept by an older engine. */
export type GitSettings = { readonly settings: readonly GitSetting[]; readonly hooks: Readonly<Record<string, string>>; readonly replaceRefs?: ReplaceRefs };

/** Changes that redirect which objects git reads: listed first, so a long list of other changes cannot cut them. */
const REDIRECT_PATHS: ReadonlySet<string> = new Set(["refs/replace", "info/grafts", "objects/info/alternates"]);
/** The most replace refs named one by one; the rest are said by count. */
const REPLACE_LINES_MAX = 10;
/** A name below `refs/replace/` that is not an object id is shown cut to this many characters. */
const REF_NAME_SHOWN = 40;
/** The characters of a name that is safe to print in a command the engineer copies. */
const COMMAND_SAFE_NAME = /^[0-9a-fA-F/._-]{1,100}$/;

/**
 * The object a replace ref redirects, the way git reads the name: the part after the last `/`, a
 * hex prefix as long as the repo's object ids (the length of the target id), either case, any text
 * after it. Undefined when git does not use the name.
 */
function redirectedId(name: string, hashLength: number): string | undefined {
  const prefix = name.slice(name.lastIndexOf("/") + 1).slice(0, hashLength);
  return prefix.length === hashLength && /^[0-9a-fA-F]+$/.test(prefix) ? prefix.toLowerCase() : undefined;
}

/**
 * The replace refs that differ between two records, one line each, the ones git uses first. A name
 * is the agent's text: `git replace -d` is given only for exactly `refs/replace/<lower-case id>`;
 * another name git uses gets `git update-ref -d` when it is safe to print, else no command. When
 * either side holds more refs than were kept, only the count is said.
 */
function describeReplaceRefs(before: GitSettings | undefined, after: GitSettings | undefined): GitChange[] {
  const was = before?.replaceRefs;
  const now = after?.replaceRefs;
  if (was === undefined || now === undefined || was.total > REPLACE_REFS_LISTED || now.total > REPLACE_REFS_LISTED) {
    const counts = was !== undefined && now !== undefined ? ` (${now.total} now, ${was.total} at Start)` : "";
    return [{ what: `replace refs changed${counts} · list them with: git replace -l` }];
  }
  // Maps, not objects: a name such as `__proto__` or `toString` is a plain key here.
  const wasListed = new Map(Object.entries(was.listed));
  const nowListed = new Map(Object.entries(now.listed));
  const lines: { used: boolean; change: GitChange }[] = [];
  for (const name of [...new Set([...wasListed.keys(), ...nowListed.keys()])].sort()) {
    const a = wasListed.get(name);
    const b = nowListed.get(name);
    if (a === b) continue;
    const kind = a === undefined ? "added" : b === undefined ? "removed" : "modified";
    const redirected = redirectedId(name, (b ?? a)!.length);
    let what: string;
    if (redirected === undefined) {
      what = `replace ref ${cutText(name.replace(/\p{Cf}/gu, ""), REF_NAME_SHOWN)} ${kind} (not an object id; git ignores it)`;
    } else {
      const command = kind === "removed" ? "" : name === redirected ? ` · remove it with: git replace -d ${name}` : COMMAND_SAFE_NAME.test(name) ? ` · remove it with: git update-ref -d refs/replace/${name}` : " · list it with: git replace -l";
      what = `replace ref ${redirected.slice(0, 12)} ${kind}${name === redirected ? "" : " (unusual name)"}${command}`;
    }
    lines.push({ used: redirected !== undefined, change: { what, ...(a !== undefined && { before: a.slice(0, 12) }), ...(b !== undefined && { after: b.slice(0, 12) }) } });
  }
  if (lines.length === 0) return [{ what: "replace refs changed" }];
  // A ref git uses is never pushed out of the list by names it ignores.
  const sorted = [...lines.filter((l) => l.used), ...lines.filter((l) => !l.used)].map((l) => l.change);
  return sorted.length > REPLACE_LINES_MAX ? [...sorted.slice(0, REPLACE_LINES_MAX), { what: `and ${sorted.length - REPLACE_LINES_MAX} more replace refs changed` }] : sorted;
}
interface SteeringRefusal {
  readonly detail: string;
  readonly reason?: FinishRefusal;
  readonly changes?: GitChange[];
  readonly gitDigest?: string;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const read = await readTextFile(path, { maxBytes: 4 * 1024 * 1024 });
  if (!read.ok) return undefined;
  try {
    return JSON.parse(read.value) as T;
  } catch {
    return undefined;
  }
}

/** A value on one line, cut to fit. */
const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return cutText(line, VALUE_MAX);
};

/**
 * What changed, setting by setting and hook by hook when the settings from the baseline were kept;
 * otherwise by file. Values are text, on one line, cut to fit.
 */
export function describeGitChanges(changed: readonly TamperChange[], before: GitSettings | undefined, after: GitSettings | undefined): GitChange[] {
  const out: GitChange[] = [];
  const settingsOf = (snapshot: GitSettings, file: string) => {
    const map = new Map<string, string[]>();
    for (const s of snapshot.settings) if (s.file === file) map.set(s.key, [...(map.get(s.key) ?? []), s.value ?? "true"]);
    return map;
  };
  const ordered = [...changed].sort((a, b) => Number(REDIRECT_PATHS.has(b.path)) - Number(REDIRECT_PATHS.has(a.path)));
  for (const change of ordered) {
    const file = change.path;
    if (file === "refs/replace") {
      out.push(...describeReplaceRefs(before, after));
      continue;
    }
    if (before !== undefined && after !== undefined && (file === "config" || file === "config.worktree")) {
      const was = settingsOf(before, file);
      const now = settingsOf(after, file);
      const listed = out.length;
      for (const key of [...new Set([...was.keys(), ...now.keys()])].sort()) {
        const a = was.get(key)?.join(", ");
        const b = now.get(key)?.join(", ");
        if (a === b) continue;
        out.push({ what: `setting ${key}${file === "config" ? "" : ` in ${file}`}`, ...(a !== undefined && { before: oneLine(a) }), ...(b !== undefined && { after: oneLine(b) }) });
      }
      // A change only in a file the config includes.
      if (out.length === listed) out.push({ what: `${file} (a file it includes)` });
      continue;
    }
    if (file.startsWith("hooks/")) {
      const a = before?.hooks[file];
      const b = after?.hooks[file];
      out.push({ what: `hook ${file.slice("hooks/".length)} ${change.change}`, ...(a !== undefined && { before: oneLine(a) }), ...(b !== undefined && { after: oneLine(b) }) });
      continue;
    }
    out.push({ what: `${file} ${change.change}` });
  }
  return out.length > CHANGES_MAX ? [...out.slice(0, CHANGES_MAX - 1), { what: `and ${out.length - CHANGES_MAX + 1} more changes` }] : out;
}

/** A listed change with this machine's folders and any password in a URL taken out, so it can be written to the log. */
export function scrubGitChanges(changes: readonly GitChange[], repo: Repo): GitChange[] {
  const roots: [string, string][] = [[repo.path, `<repo ${repo.id}>`], [tmpdir(), "<tmp>"], [homedir(), "~"]];
  const clean = (text: string) => scrubPaths(withoutUserInfo(text), { roots });
  return changes.map((c) => ({ what: c.what, ...(c.before !== undefined && { before: clean(c.before) }), ...(c.after !== undefined && { after: clean(c.after) }) }));
}

const LABEL: Record<FinishAction, string> = { merge: "Merge", pull_request: "Open PR", discard: "Discard" };

export function createFinisher(deps: FinishDeps): Finisher {
  const { store, git } = deps;
  const running = new Map<ItemId, Promise<void>>();
  const repoChains = new Map<RepoId, Promise<void>>();
  /** Items whose pull request state is being read now. */
  const checking = new Set<ItemId>();
  /** When each item's last state read ended, in the clock's milliseconds. */
  const lastRead = new Map<ItemId, number>();
  const clock = deps.clock ?? systemClock;
  let closing = false;

  const fail = (code: CommandErrorCode, message: string): Result<never, FinishError> => err({ code, message });

  const scrub = (text: string, repo: Pick<Repo, "id" | "path"> | undefined): string => {
    const roots: [string, string][] = [...(repo === undefined ? [] : [[repo.path, `<repo ${repo.id}>`] as [string, string]]), [tmpdir(), "<tmp>"], [homedir(), "~"]];
    const out = scrubPaths(withoutUserInfo(text), { roots });
    const line = out.replace(/\s+/g, " ").trim() || "(no detail)";
    return cutText(line, DETAIL_MAX);
  };

  const append = (itemId: ItemId, events: readonly ItemEventBody[]) => {
    const appended = store.append(itemId, events);
    if (!appended.ok) throw new Error(`cannot record ${events.map((e) => e.type).join(", ")}: ${appended.error.message}`);
  };

  /** Why the action can't start now, in plain words; undefined when it can. */
  const refusal = (item: StoredItem, action: FinishAction, repo: Repo | undefined, removed: boolean): Result<never, FinishError> | undefined => {
    // An item that ended on an answer with no change has no commit; its unused worktree can still be discarded.
    // Only one that ended by Finish on a no-change answer: another no_action_needed item may hold changes.
    const ended = item.outcome?.kind;
    const answered = ended === "no_action_needed" && item.decisions.some((d) => d.proposes === "no_change" && d.resolved?.choice === "no_action_needed");
    // A stopped or failed item keeps its worktree and read copies; Discard is the only way out.
    const leftover = ended === "stopped" || ended === "failed";
    if (action !== "discard" && ended !== "done") return fail("invalid_state", "Only a done item can be merged or opened as a pull request.");
    if (ended !== "done" && !answered && !leftover) return fail("invalid_state", "Only a done, stopped or failed item can be discarded.");
    if (item.worktrees[0] === undefined) return fail("invalid_state", "The item has no worktree.");
    const finish = item.finish;
    if (finish?.running !== undefined) return fail("invalid_state", `${LABEL[finish.running]} is still running.`);
    // A read copy a Discard left is still on disk: Discard may run again for it.
    const copiesLeft = action === "discard" && (finish?.readCopiesLeft?.length ?? 0) > 0;
    if (finish?.worktreeRemoved === true && !copiesLeft) return fail("invalid_state", "The item's worktree and branch are gone already.");
    if (action !== "discard") {
      if ((item.outcome?.commits?.length ?? 0) === 0) return fail("invalid_state", "The item made no commit, so there is nothing to merge or push.");
      if (finish?.merged !== undefined) return fail("invalid_state", "The item is merged already.");
      if (finish?.pullRequest !== undefined) return fail("invalid_state", "The item has a pull request already.");
    }
    // A repo that was removed from Tokama can still have its item discarded, and nothing more.
    if (repo === undefined && !(action === "discard" && removed)) return fail("not_found", `Repo ${item.repoIds[0] ?? "(none)"} is not set up on this machine. Add it, then try again.`);
    if (action === "pull_request") {
      const pushUrl = item.worktrees[0].pushUrl;
      if (pushUrl === undefined || hostedRepo(pushUrl) === undefined) {
        return fail("invalid_request", "When the item started, the repo had no origin remote on a code host, so Tokama has nowhere to push it.");
      }
    }
    return undefined;
  };

  /** The item's baseline: the steering entries the log's digest names, and the git settings kept with them. */
  const loadBaseline = async (item: StoredItem): Promise<{ entries: SteeringEntry[]; settings: GitSettings | undefined } | undefined> => {
    const digest = item.worktrees[0]?.protectedDigest;
    if (digest === undefined) return undefined;
    const dir = store.itemDir(item.id);
    // At Start the run loop writes baseline.json; each accepted change adds files named by digest.
    for (const [file, settingsFile] of [[BASELINE_FILE, GIT_SETTINGS_FILE], [`baseline-${digest}.json`, `baseline-git-${digest}.json`]] as const) {
      const entries = await readJson<SteeringEntry[]>(join(dir, file));
      if (!Array.isArray(entries) || digestOf(entries) !== digest) continue;
      return { entries, settings: await readJson<GitSettings>(join(dir, settingsFile)) };
    }
    return undefined;
  };

  /**
   * Why git's own config or hooks can't be trusted now: they differ from the item's baseline (with
   * what changed), or the baseline can't be read. Undefined when they match.
   */
  const steeringChanged = async (item: StoredItem, repo: Repo, worktree: ItemWorktree): Promise<SteeringRefusal | undefined> => {
    const baseline = await loadBaseline(item);
    if (baseline === undefined) {
      return { detail: "Tokama has no readable record of the repo's git config, hooks and object redirects from when the item started, so it does not merge or push it." };
    }
    const hashes = await sharedGitHashes(git, repo.path);
    if (!hashes.ok) return { detail: `Cannot read the repo's git config, hooks and object redirects: ${hashes.error.message}` };
    const now = sharedEntries(steeringEntries(hashes.value, worktree.branch));
    const changed = steeringChanges(sharedEntries(baseline.entries), now);
    if (changed.length === 0) return undefined;
    const settings = await sharedGitSettings(git, repo.path);
    const changes = describeGitChanges(changed, baseline.settings, settings.ok ? settings.value : undefined);
    // What the repo's own setup command changed when the item started is among them: said, so it is not taken for the agent's.
    // Only a change with the same value counts: the agent that sets the same key to another value, or rewrites a hook setup wrote, made that change itself.
    const key = (c: GitChange) => JSON.stringify([c.what, c.before, c.after]);
    const bySetup = new Set(item.setupWrote?.git.map(key));
    const setupMade = scrubGitChanges(changes, repo).filter((c) => bySetup.has(key(c))).length;
    return {
      detail: `The repo's git config, hooks or object redirects changed since the item started (a step's install can do this, for example husky). Tokama merges or pushes only with the ones it started with, or with changes you say you made.${setupMade === 0 ? "" : ` The repo's setup command made ${setupMade === changes.length ? "all of them" : `${setupMade} of them`} when the item started.`}`,
      reason: "steering_changed",
      changes,
      gitDigest: digestOf(now),
    };
  };

  const asWorktree = (recorded: StoredItem["worktrees"][number]): ItemWorktree => ({ branch: recorded.branch, folder: recorded.dir, baseCommit: recorded.baseCommit ?? "" });

  /** The action itself; its result as the one event that ends it. */
  const perform = async (item: StoredItem, action: FinishAction, repo: Repo): Promise<ItemEventBody> => {
    const recorded = item.worktrees[0]!;
    const worktree = asWorktree(recorded);
    const commit = item.outcome?.commits?.find((c) => c.repoId === repo.id)?.commit ?? item.outcome?.commits?.[0]?.commit;
    const failed = (detail: string, reason?: FinishRefusal, extra: { changes?: GitChange[]; gitDigest?: string } = {}): ItemEventBody => ({
      type: "finish_failed",
      action,
      detail: scrub(detail, repo),
      ...(reason !== undefined && { reason }),
      ...(extra.changes !== undefined && { changes: scrubGitChanges(extra.changes, repo) }),
      ...(extra.gitDigest !== undefined && { gitDigest: extra.gitDigest }),
    });
    if (action !== "discard") {
      const changed = await steeringChanged(item, repo, worktree);
      if (changed !== undefined) {
        return failed(changed.detail, changed.reason, {
          ...(changed.changes !== undefined && { changes: changed.changes }),
          ...(changed.gitDigest !== undefined && { gitDigest: changed.gitDigest }),
        });
      }
    }
    switch (action) {
      case "merge": {
        const setupFiles = await readSetupFiles(join(store.itemDir(item.id), SETUP_FILES_FILE), (text) => deps.log?.(`item ${item.id}: ${text}`));
        const write = () => mergeItem(git, repo, worktree, { id: item.id, title: workHeadline(item) ?? item.title, commit: commit! }, setupFiles);
        const merged = await deps.aroundRefs(repo.path, [branchRef(repo.baseBranch), branchRef(worktree.branch)], write);
        if (!merged.ok) return failed(merged.error.message, merged.error.reason);
        const { detail, warning } = merged.value;
        return {
          type: "merged",
          repoId: repo.id,
          baseBranch: repo.baseBranch,
          commit: merged.value.commit,
          worktreeRemoved: merged.value.worktreeRemoved,
          ...(detail !== undefined && { detail: scrub(detail, repo) }),
          ...(warning !== undefined && { warning: scrub(warning, repo) }),
        };
      }
      case "pull_request": {
        const pushUrl = recorded.pushUrl!;
        const hosted = hostedRepo(pushUrl)!;
        const gh = { runner: deps.runner, ...(deps.ghCommand !== undefined && { command: deps.ghCommand }) };
        // Nothing is pushed unless gh can open the pull request on that host afterwards.
        const ready = await ghStatus(gh, hosted.host);
        if (!ready.loggedIn) return failed(`Nothing was pushed. ${ready.message ?? "gh cannot open pull requests now."}`);
        const pushed = await pushItem(git, repo.path, {
          commit: commit!,
          branch: worktree.branch,
          pushUrl,
          ...(deps.sshAuthSock !== undefined && { sshAuthSock: deps.sshAuthSock }),
        });
        if (!pushed.ok) return failed(pushed.error);
        // The branch is out now, whatever gh says next: the item's record says so. A record that
        // cannot be written does not stop the pull request; it is said if gh fails too.
        const pushRecord = store.append(item.id, [{ type: "branch_pushed", repoId: repo.id }]);
        const opened = await openPullRequest(gh, { repo: hosted, itemId: item.id, title: workHeadline(item) ?? item.title, head: worktree.branch, base: repo.baseBranch });
        if (opened.ok) return { type: "pr_opened", repoId: repo.id, url: opened.value };
        return failed(pushRecord.ok ? opened.error : `${opened.error} The branch was pushed to ${pushTarget(hosted)}, but Tokama could not record it: ${pushRecord.error.message}`);
      }
      case "discard":
        return discard(item, repo, worktree);
    }
  };

  /**
   * Discard: the worktree, its branch and the read copies. `removed` is set for an item of a repo
   * that was removed from Tokama: the repo's folder is then used only as far as it still is that repo.
   */
  const discard = async (item: StoredItem, repo: Pick<Repo, "id" | "path">, worktree: ItemWorktree, gone?: RemovedRepo): Promise<ItemEventBody> => {
    // The worktree and branch go first: when they cannot be removed, nothing else is touched.
    // The worktree may be gone already (the engineer removed it): then only the copies are left to remove.
    const write = () => (gone === undefined ? discardWorktree(git, repo.path, worktree) : discardRemovedWorktree(git, gone, worktree));
    const discarded = await deps.aroundRefs(repo.path, [branchRef(worktree.branch)], write);
    if (!discarded.ok) {
      // The refusals for a removed repo already say that nothing was removed, and end with what to do.
      const detail = gone === undefined ? `Cannot remove the worktree and branch: ${discarded.error.message.replace(/[.\s]+$/, "")}. Nothing else was removed.` : `Cannot discard: ${discarded.error.message}`;
      return { type: "finish_failed", action: "discard", detail: scrub(detail, repo) };
    }
    // An item that read several repos worked in its own folder. Its read-only copies go next,
    // one the agent changed too: the engineer decided, so nothing is kept as evidence now.
    const folder = dirname(worktreePath(repo.path, worktree));
    let removed = 0;
    const left: RepoId[] = [];
    for (const read of item.reads ?? []) {
      // A repo that cannot be reached must not keep the engineer from discarding the item: the
      // copy then stays, and so does the folder, and the event names it. The next engine start with the repo back removes both.
      const other = deps.repo(read.repoId);
      if (other === undefined) {
        deps.log?.(`item ${item.id}: the read-only copy of ${read.repoId} stays: the repo is not set up`);
        if (isThere(readCopyPath(folder, read.repoId))) left.push(read.repoId);
        continue;
      }
      const path = readCopyPath(folder, read.repoId);
      const existed = isThere(path);
      // The engineer confirmed: a copy the agent switched to a branch goes too.
      const removedCopy = await removeReadCopy(git, { repoPath: other.path, path }, { onBranch: true });
      // Counted as removed only when it is gone: git may have had no entry for the folder. A
      // removal that failed on a copy that is gone is not a failure: the release of the ended
      // item removes the copies too, and git refuses the one that comes second.
      if (isThere(path)) {
        deps.log?.(`item ${item.id}: the read-only copy of ${read.repoId} stays: ${removedCopy.ok ? "its folder is still there" : cutText(removedCopy.error.message, 200)}`);
        left.push(read.repoId);
      } else if (existed) removed += 1;
    }
    // The folder goes once nothing else is in it.
    if (item.reads !== undefined) await removeItemFolder(folder);
    return { type: "discarded", repoId: repo.id, readCopiesRemoved: removed, ...(left.length > 0 && { readCopiesLeft: left }) };
  };

  /**
   * An item with no repo changes nothing to merge or push: Discard is its only action, and it
   * removes the item's scratch folder with whatever the agent wrote there. Actions of such items
   * are not queued per repo: each has its own folder.
   */
  const startScratchDiscard = (item: StoredItem, action: FinishAction, approver: string | undefined): Result<null, FinishError> => {
    if (action !== "discard") return fail("invalid_state", "An item with no repo has no commit: it cannot be merged or opened as a pull request.");
    const ended = item.outcome?.kind;
    if (ended !== "done" && ended !== "stopped" && ended !== "failed" && ended !== "no_action_needed") return fail("invalid_state", "Only a done, stopped or failed item can be discarded.");
    if (item.finish?.running !== undefined) return fail("invalid_state", `${LABEL[item.finish.running]} is still running.`);
    if (item.finish?.worktreeRemoved === true) return fail("invalid_state", "The item's scratch folder is gone already.");
    if (deps.scratchRoot === undefined) return fail("invalid_state", "This engine has no scratch folder set up.");
    const root = deps.scratchRoot;
    const started = store.append(item.id, [{ type: "finish_started", action, ...(approver !== undefined && { approver }) }]);
    if (!started.ok) return fail("invalid_state", started.error.message);
    const work = (async () => {
      let result: ItemEventBody;
      try {
        const removed = closing ? undefined : await removeScratchFolder(root, item.id);
        if (removed === undefined) result = { type: "finish_failed", action, detail: `The engine stopped before ${LABEL[action]} ran; nothing was done. Try again.` };
        else if (!removed.ok) result = { type: "finish_failed", action, detail: scrub(`Cannot remove the scratch folder: ${removed.error.message}`, undefined) };
        else result = { type: "discarded", readCopiesRemoved: 0 };
      } catch (error) {
        result = { type: "finish_failed", action, detail: scrub(`Tokama hit an error: ${error instanceof Error ? error.message : String(error)}`, undefined) };
      }
      try {
        append(item.id, [result]);
      } catch (error) {
        store.append(item.id, [{ type: "finish_failed", action, detail: scrub(`Tokama could not record the result of ${LABEL[action]}: ${error instanceof Error ? error.message : String(error)}`, undefined) }]);
      }
    })();
    running.set(item.id, work);
    void work.finally(() => {
      if (running.get(item.id) === work) running.delete(item.id);
    });
    return ok(null);
  };

  return {
    start(itemId, action, approver) {
      if (closing) return fail("invalid_state", "The engine is shutting down.");
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return fail("not_found", `No item ${itemId}.`);
      if (item.workFolder === "scratch") return startScratchDiscard(item, action, approver);
      const repoId = item.repoIds[0];
      const repo = repoId === undefined ? undefined : deps.repo(repoId);
      // Only a repo the engine has no record of is "not set up" for Discard; one removed on purpose is used as far as it still is that repo.
      const gone = repo === undefined && repoId !== undefined ? deps.removedRepo?.(repoId) : undefined;
      const refused = refusal(item, action, repo, gone !== undefined);
      if (refused !== undefined) return refused;
      const started = store.append(itemId, [{ type: "finish_started", action, ...(approver !== undefined && { approver }) }]);
      if (!started.ok) return fail("invalid_state", started.error.message);
      // `refusal` passed: the repo is set up, or it was removed and the action is Discard.
      const target: Pick<Repo, "id" | "path"> = repo ?? { id: repoId!, path: gone!.path };
      const chain = (repoChains.get(target.id) ?? Promise.resolve()).then(async () => {
        let result: ItemEventBody;
        try {
          // An action still queued behind another when the engine shuts down does not start.
          if (closing) result = { type: "finish_failed", action, detail: `The engine stopped before ${LABEL[action]} ran; nothing was done. Try again.` };
          else if (repo !== undefined) result = await perform(started.value, action, repo);
          else result = await discard(started.value, target, asWorktree(started.value.worktrees[0]!), gone);
        } catch (error) {
          result = { type: "finish_failed", action, detail: scrub(`Tokama hit an error: ${error instanceof Error ? error.message : String(error)}`, target) };
        }
        try {
          append(itemId, [result]);
        } catch (error) {
          // The result did not fit or could not be written: end the action as failed, so the item
          // does not stay "running". If even that fails, the next start records it as interrupted.
          const detail = scrub(`Tokama could not record the result of ${LABEL[action]}: ${error instanceof Error ? error.message : String(error)}`, target);
          store.append(itemId, [{ type: "finish_failed", action, detail }]);
        }
      });
      repoChains.set(target.id, chain);
      running.set(itemId, chain);
      void chain.finally(() => {
        if (running.get(itemId) === chain) running.delete(itemId);
        if (repoChains.get(target.id) === chain) repoChains.delete(target.id);
      });
      return ok(null);
    },

    async acceptGitChanges(itemId) {
      if (closing) return fail("invalid_state", "The engine is shutting down.");
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return fail("not_found", `No item ${itemId}.`);
      const failure = item.finish?.failed;
      if (item.finish?.running !== undefined) return fail("invalid_state", `${LABEL[item.finish.running]} is still running.`);
      if (failure?.reason !== "steering_changed" || failure.gitDigest === undefined) return fail("invalid_state", "No Finish action was refused for changed git config, hooks or object redirects.");
      const recorded = item.worktrees[0];
      const repo = item.repoIds[0] === undefined ? undefined : deps.repo(item.repoIds[0]);
      if (recorded === undefined || repo === undefined) return fail("not_found", `Repo ${item.repoIds[0] ?? "(none)"} is not set up on this machine.`);
      const [baseline, hashes, settings] = await Promise.all([loadBaseline(item), sharedGitHashes(git, repo.path), sharedGitSettings(git, repo.path)]);
      if (baseline === undefined) return fail("invalid_state", "Tokama has no readable record of the item's baseline.");
      if (!hashes.ok || !settings.ok) return fail("invalid_state", `Cannot read the repo's git config, hooks and object redirects: ${(hashes.ok ? (settings as { error: { message: string } }).error : hashes.error).message}`);
      const now = sharedEntries(steeringEntries(hashes.value, recorded.branch));
      // What the engineer saw is what they accept: a later change is listed first.
      if (digestOf(now) !== failure.gitDigest) return fail("stale_decision", "The git config, hooks or object redirects changed again since Tokama listed them. Try the action again to see what changed.");
      const sharedKeys = new Set(sharedEntries(baseline.entries).map((e) => e.key));
      const entries = [...baseline.entries.filter((e) => !sharedKeys.has(e.key)), ...now].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const digest = digestOf(entries);
      const dir = store.itemDir(itemId);
      // Written before the event that names them, under their digest: nothing is rewritten.
      for (const [name, value] of [[`baseline-${digest}.json`, entries], [`baseline-git-${digest}.json`, settings.value]] as const) {
        const written = replaceTextSync(join(dir, name), `${JSON.stringify(value)}\n`, 0o600);
        if (!written.ok) throw new Error(written.error.message);
      }
      const appended = store.append(itemId, [{ type: "git_changes_accepted", repoId: recorded.repoId, protectedDigest: digest }]);
      return appended.ok ? ok(null) : fail("invalid_state", appended.error.message);
    },

    async refreshPullRequest(itemId) {
      const item = store.get(itemId);
      if (item === undefined || item.deleted) return fail("not_found", `No item ${itemId}.`);
      const known = item.finish?.pullRequest;
      if (known === undefined) return fail("invalid_state", "The item has no pull request.");
      const number = /\/pull\/(\d+)$/.exec(known.url)?.[1];
      const pushUrl = item.worktrees[0]?.pushUrl;
      const hosted = pushUrl === undefined ? undefined : hostedRepo(pushUrl);
      // A merged pull request stays merged, and one read at a time is enough for an item.
      if (number === undefined || hosted === undefined || known.state === "merged" || checking.has(itemId)) return ok(null);
      const repoId = item.repoIds[0];
      if (deps.localOnly === true || (repoId !== undefined && deps.repoLocalOnly?.(repoId) === true)) return ok(null);
      const last = lastRead.get(itemId);
      if (last !== undefined && clock.now() - last < STATE_READ_GAP_MS) return ok(null);
      checking.add(itemId);
      try {
        const state = await readPullRequestState({ runner: deps.runner, ...(deps.ghCommand !== undefined && { command: deps.ghCommand }) }, { repo: hosted, number: Number(number) });
        // The record may have changed while gh ran.
        if (state !== undefined && !closing && store.get(itemId)?.finish?.pullRequest?.state !== state) {
          const appended = store.append(itemId, [{ type: "pr_state_changed", state }]);
          if (!appended.ok) deps.log?.(`item ${itemId}: cannot record the pull request state: ${appended.error.message}`);
        }
      } finally {
        checking.delete(itemId);
        lastRead.set(itemId, clock.now());
      }
      return ok(null);
    },

    recover() {
      for (const item of store.list()) {
        const action = item.finish?.running;
        if (action === undefined || item.deleted || item.hostId !== store.hostId) continue;
        append(item.id, [
          { type: "finish_failed", action, detail: `The engine stopped while ${LABEL[action]} ran. It may have done part of it; try again to finish it.` },
        ]);
      }
    },

    async settled(itemId) {
      await running.get(itemId);
    },

    async close() {
      closing = true;
      await Promise.allSettled([...running.values()]);
    },
  };
}
