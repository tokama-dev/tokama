// What the drawer's Finish section and the list say about a done item's worktree: the three ways
// to finish (Merge, Open PR, Discard), why one is refused or not available, and how the item
// ended. Pure functions, tested without React. Every state has a symbol and a word, so colour is
// never the only signal.
import type { FinishAction, FinishRefusal, GitChange, ItemRecord, PullRequestState, Setup } from "@tokama/core";
import { answeredNoChange } from "../../shared/item-said.js";
import { clock } from "../format/time.js";
import { type Mark, markOf } from "../ui/status.js";

/** Text with code parts (paths, branches, commands), shown in the mono font. */
export type Rich = readonly (string | { readonly code: string })[];

export interface FinishButton {
  readonly label: string;
  /** What the button sends; Discard first asks in place; `accept_git_changes` takes the listed changes. */
  readonly action: FinishAction | "accept_git_changes";
  readonly tone: "primary" | "plain" | "danger";
  readonly disabled?: boolean;
}

export interface FinishRow {
  readonly action: FinishAction;
  readonly title: string;
  readonly text: Rich;
  readonly button: FinishButton;
  /** A refusal or failure of this action, said in place. */
  readonly notice?: { readonly headline: string; readonly body: string; readonly changes?: readonly GitChange[] };
  /** Why the action is off now, and how to fix it; `recheck` when checking again can help. */
  readonly off?: { readonly status: Rich; readonly recheck: boolean };
}

export type FinishView =
  | {
      readonly kind: "offer";
      readonly branch: string;
      /** "1 commit ahead of main", or undefined without a commit. */
      readonly ahead?: string;
      /**
       * The one Finish button: Merge, or what a refusal asks for instead (try again, open a PR,
       * take the engineer's git changes); only Discard… for an item with no commit.
       */
      readonly main: FinishButton;
      /** The ways to finish, each with its refusal or why it is off; the button and its menu are drawn from them. */
      readonly rows: readonly FinishRow[];
      /** The running action, e.g. "Merging into main". */
      readonly running?: string;
    }
  | {
      readonly kind: "ended";
      readonly mark: Mark;
      readonly title: string;
      /** The pull request page, as text. */
      readonly url?: string;
      readonly detail: Rich;
      /** The worktree is still there (after a PR, or kept after a merge): Remove worktree asks first. */
      readonly removable: boolean;
      /** After a merge: "Open in your editor ↗" opens the repo's checkout; this says so, in a few words. */
      readonly checkout?: string;
      /** The last failure, e.g. a Remove worktree that did not finish. */
      readonly failure?: string;
      /** After a merge: the checkout holds other content than the merge wrote. Shown with the warn mark; Remove worktree does not clear it. */
      readonly warning?: string;
      /** After Discard: the read copies that are still there, and why. */
      readonly left?: string;
      /** While a copy is still there: Discard… again for it (the repo may be set up now, or the copy writable). */
      readonly retry?: { readonly main: FinishButton; readonly question: Rich; readonly running?: string };
    }
  | {
      /** A stopped or failed item: what is still on disk, with Discard… for all of it. */
      readonly kind: "on_disk";
      readonly worktree?: { readonly branch: string; /** What it holds: "2 commits, 3 files not committed", or "no changes"; empty when unknown. */ readonly what: string };
      /** Each read copy Tokama kept. */
      readonly copies: readonly { readonly repoId: string; readonly text: string }[];
      /** "Why it is here". */
      readonly why: string;
      /** Discard…, danger, off while an action runs. */
      readonly main: FinishButton;
      /** What the question names: everything that goes. */
      readonly question: Rich;
      /** The running Discard, as one line. */
      readonly running?: string;
      /** The last Discard that did not finish. */
      readonly failure?: string;
    };

const ACTION_WORD: Record<FinishAction, string> = { merge: "Merge", pull_request: "Open PR", discard: "Discard" };

/**
 * The actions a done item offers now: core's `finishActions`, restated because the renderer may
 * import only types from core.
 */
export function finishActions(item: Pick<ItemRecord, "outcome" | "finish"> & Partial<Pick<ItemRecord, "steps">>): FinishAction[] {
  const { finish, outcome } = item;
  // An item that ended on a no-change answer whose unused worktree is still there (files appeared in it, or the removal failed) can be discarded.
  const answered = outcome?.kind === "no_action_needed" && item.steps !== undefined && answeredNoChange({ outcome, steps: item.steps });
  if ((outcome?.kind !== "done" && !answered) || finish === undefined || finish.running !== undefined || finish.worktreeRemoved) return [];
  const committed = (outcome.commits?.length ?? 0) > 0 && finish.merged === undefined && finish.pullRequest === undefined;
  return [...(committed ? (["merge", "pull_request"] as const) : []), "discard"];
}

/** The repo's base branch from the setup; "the base branch" when the setup does not list it. */
export const baseBranchOf = (item: Pick<ItemRecord, "repoIds">, setup: Setup | undefined): string =>
  setup?.repos.find((repo) => repo.id === item.repoIds[0])?.baseBranch ?? "the base branch";

const hasCommit = (item: Pick<ItemRecord, "outcome">): boolean => (item.outcome?.commits?.length ?? 0) > 0;

const branchOf = (item: Pick<ItemRecord, "outcome">): string => item.outcome?.commits?.[0]?.branch ?? "the item branch";

/** "PR #12" from its URL. */
export const prName = (url: string): string => `PR #${/\/pull\/(\d+)$/.exec(url)?.[1] ?? "?"}`;

/** "PR #12 merged" with its mark: ↗ open, ✓ merged, ⊘ closed. The word is in the text, so colour is never the only signal. */
export function prLine(pullRequest: { readonly url: string; readonly state: PullRequestState }): { readonly mark: Mark; readonly text: string } {
  const { state } = pullRequest;
  const mark = state === "merged" ? markOf("done", "merged") : state === "closed" ? markOf("discarded", "closed") : markOf("pull_request");
  return { mark, text: `${prName(pullRequest.url)} ${state}` };
}

const FAIL = markOf("failed").symbol;
const withTime = (text: string, at: number | undefined): string => (at === undefined ? text : `${text} · ${clock(at)}`);

/** Why Open PR is off: nowhere to push, or gh missing or logged out. */
function prOff(item: Pick<ItemRecord, "finish">, setup: Setup | undefined): { readonly why: string; readonly status: Rich; readonly recheck: boolean } | undefined {
  if (item.finish?.pushTarget === undefined) {
    return { why: "The repo had no GitHub remote named origin when the item started.", status: ["The repo has no remote, which is fine for local work. To open PRs from the next item, add one with ", { code: "git remote add origin …" }], recheck: false };
  }
  const gh = setup?.health.gh;
  if (gh !== undefined && !gh.installed) return { why: "Needs the GitHub CLI (gh). It was not found on your PATH.", status: [`${FAIL} gh not found · install it from cli.github.com`], recheck: true };
  if (gh !== undefined && !gh.loggedIn) return { why: "gh is installed but not logged in.", status: [`${FAIL} logged out · run `, { code: "gh auth login" }, " in a terminal"], recheck: true };
  return undefined;
}

const REFUSAL_HEADLINE: Record<FinishRefusal, (base: string) => string> = {
  dirty_checkout: () => "Your checkout has uncommitted changes.",
  other_branch: () => "Your checkout is on another branch.",
  conflict: (base) => `${base} has moved and the merge has conflicts.`,
  files_in_the_way: () => "Your checkout has files where the merge writes.",
  steering_changed: () => "The repo's git config, hooks or object redirects changed.",
};

const ACCEPT: FinishButton = { label: "I made this change", action: "accept_git_changes", tone: "plain" };

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What Discard on a stopped or failed item names, as the question says it: everything that goes. */
function leftoverQuestion(item: Pick<ItemRecord, "onDisk" | "reads">): Rich {
  const worktree = item.onDisk?.worktree;
  const commits = worktree?.commits ?? 0;
  const files = worktree?.uncommittedFiles ?? 0;
  const held = [...(commits > 0 ? [`its ${plural(commits, "commit", "commits")}`] : []), ...(files > 0 ? [`${plural(files, "file", "files")} that ${files === 1 ? "is" : "are"} not committed`] : [])];
  const changed = (item.onDisk?.readCopies ?? []).filter((copy) => copy.reason === "changed");
  const clause: Rich =
    changed.length === 0
      ? []
      : changed.length === 1
        ? [", also the one of ", { code: changed[0]!.repoId }, ` that was changed${changed[0]!.files === undefined ? "" : ` (${plural(changed[0]!.files, "file", "files")})`}`]
        : [", also the ones of ", ...changed.flatMap((copy, index) => (index === 0 ? [{ code: copy.repoId }] : [index === changed.length - 1 ? " and " : ", ", { code: copy.repoId }])), " that were changed"];
  return [
    "Removes the worktree and the branch ",
    { code: worktree?.branch ?? "the item branch" },
    ...(held.length === 0 ? [] : [` with ${held.join(" and ")}`]),
    ...(item.reads === undefined ? [", and the item's folder"] : [", the item's folder and every read copy", ...clause]),
    ". The item and its log stay. This can't be undone.",
  ];
}

/** How the screen says that Discard is removing things: the copies are named when there are some. */
const removingText = (item: Pick<ItemRecord, "onDisk">): string => {
  const copies = item.onDisk?.readCopies.length ?? 0;
  return copies === 0 ? "Removing the worktree and the branch" : `Removing the worktree, the branch and the ${copies === 1 ? "read copy" : "read copies"}…`;
};

/** A stopped or failed item: what is still on disk, or how Discard ended; undefined when nothing is left. */
function leftoverView(item: Pick<ItemRecord, "outcome" | "finish" | "onDisk" | "reads">): FinishView | undefined {
  const { finish, onDisk, outcome } = item;
  if (finish?.worktreeRemoved === true) {
    const removed = finish.readCopiesRemoved ?? 0;
    const left = finish.readCopiesLeft ?? [];
    const what = removed === 0 ? "Worktree and branch deleted" : `Worktree, branch and ${plural(removed, "read copy", "read copies")} deleted`;
    return {
      kind: "ended",
      mark: markOf("discarded"),
      title: "Discarded",
      detail: [`${withTime(what, finish.at)} · the log is kept`],
      removable: false,
      ...(left.length > 0 && {
        left: left.length === 1 ? `1 read copy of ${left[0]} is still there: the repo is not set up, or the copy could not be removed.` : `${left.length} read copies are still there, of ${left.join(", ")}: a repo is not set up, or a copy could not be removed.`,
        retry: {
          main: { label: "Discard…", action: "discard", tone: "danger", disabled: finish.running !== undefined },
          question: [
            `Removes the read ${left.length === 1 ? "copy" : "copies"} of `,
            ...left.flatMap((repoId, index) => (index === 0 ? [{ code: repoId }] : [index === left.length - 1 ? " and " : ", ", { code: repoId }])),
            " that the last Discard left, and the item's folder. The item and its log stay. This can't be undone.",
          ],
          ...(finish.running === "discard" && { running: `Removing the read ${left.length === 1 ? "copy" : "copies"}…` }),
        },
      }),
    };
  }
  if (onDisk === undefined) return undefined;
  const busy = finish?.running !== undefined;
  const worktree = onDisk.worktree;
  const held =
    worktree === undefined || (worktree.commits === undefined && worktree.uncommittedFiles === undefined)
      ? ""
      : [...(worktree.commits ? [plural(worktree.commits, "commit", "commits")] : []), ...(worktree.uncommittedFiles ? [`${plural(worktree.uncommittedFiles, "file", "files")} not committed`] : [])].join(", ") || "no changes";
  const copies = onDisk.readCopies.map((copy) => ({
    repoId: copy.repoId as string,
    text: copy.reason === "changed" ? `${copy.files === undefined ? "" : `${plural(copy.files, "file", "files")} `}changed during the run` : "could not be checked",
  }));
  const changed = onDisk.readCopies.filter((copy) => copy.reason === "changed").length;
  const why =
    changed === 1
      ? "The copy was read-only, and the agent changed it. It is the only record of what was written, so Tokama keeps it until you discard."
      : changed > 1
        ? "The copies were read-only, and the agent changed them. They are the only record of what was written, so Tokama keeps them until you discard."
        : `The item ${outcome?.kind === "stopped" ? "was stopped" : "failed"}, so nothing was merged. Tokama removes nothing by itself.`;
  return {
    kind: "on_disk",
    ...(worktree !== undefined && { worktree: { branch: worktree.branch, what: held } }),
    copies,
    why,
    main: { label: "Discard…", action: "discard", tone: "danger", disabled: busy },
    question: leftoverQuestion(item),
    ...(finish?.running === "discard" && { running: removingText(item) }),
    ...(finish?.failed?.action === "discard" && finish.running === undefined && { failure: `Discard did not finish: ${finish.failed.detail}` }),
  };
}

export function finishView(
  item: Pick<ItemRecord, "outcome" | "finish" | "repoIds" | "privacy"> & Partial<Pick<ItemRecord, "steps" | "onDisk" | "reads" | "commitsNothing">>,
  setup: Setup | undefined,
): FinishView | undefined {
  if (item.outcome?.kind === "stopped" || item.outcome?.kind === "failed") return leftoverView(item);
  const finish = item.finish;
  // An item that ended on an answer with no change is shown like a done one without a commit: how it ended once its unused worktree is removed, else Discard.
  const answered = item.outcome?.kind === "no_action_needed" && item.steps !== undefined && answeredNoChange({ outcome: item.outcome, steps: item.steps });
  if ((item.outcome?.kind !== "done" && !answered) || finish === undefined) return undefined;
  const base = baseBranchOf(item, setup);
  const branch = branchOf(item);
  const failure = finish.failed;

  if (finish.merged !== undefined || finish.pullRequest !== undefined || finish.worktreeRemoved) {
    const removable = !finish.worktreeRemoved && finish.running === undefined;
    const failed = failure === undefined ? {} : { failure: `${ACTION_WORD[failure.action]} did not finish: ${failure.detail}` };
    if (finish.merged !== undefined) {
      return {
        kind: "ended",
        mark: markOf("done", "merged"),
        title: withTime(`Merged into ${finish.merged.baseBranch} · ${finish.merged.commit.slice(0, 7)}`, finish.at),
        detail: [finish.worktreeRemoved ? "Worktree and branch removed" : (finish.detail ?? "The worktree is kept.")],
        removable,
        checkout: finish.worktreeRemoved ? "opens your checkout; the worktree is gone" : "opens your checkout",
        ...(finish.warning !== undefined && { warning: finish.warning }),
        ...failed,
      };
    }
    if (finish.pullRequest !== undefined) {
      const line = prLine(finish.pullRequest);
      return {
        kind: "ended",
        mark: line.mark,
        title: line.text,
        url: finish.pullRequest.url,
        detail: finish.worktreeRemoved
          ? [withTime("Worktree and branch removed", finish.at)]
          : finish.pullRequest.state === "open"
            ? ["Pushed ", { code: branch }, " · the worktree stays until the PR is merged or closed"]
            : ["Pushed ", { code: branch }, " · the worktree stays until you remove it"],
        removable,
        ...failed,
      };
    }
    // Without a commit there was no commit to lose: an Ask answer, or an item that changed nothing.
    if (!hasCommit(item)) return { kind: "ended", mark: markOf("done"), title: "Nothing committed", detail: [`${withTime("Worktree and branch removed", finish.at)} · the log is kept`], removable: false };
    return { kind: "ended", mark: markOf("discarded"), title: "Discarded", detail: [`${withTime("Worktree and branch deleted", finish.at)} · the log is kept`], removable: false };
  }

  const committed = hasCommit(item);
  const running = finish.running;
  const busy = running !== undefined;
  const repo = setup?.repos.find((entry) => entry.id === item.repoIds[0]);
  const notice = (action: FinishAction) => {
    if (failure?.action !== action) return undefined;
    const headline = failure.reason !== undefined ? REFUSAL_HEADLINE[failure.reason](base) : `${ACTION_WORD[action]} did not finish.`;
    return { notice: { headline, body: failure.detail, ...(failure.changes !== undefined && { changes: failure.changes }) } };
  };
  const off = prOff(item, setup);
  const rows: FinishRow[] = [];
  if (committed) {
    const conflict = failure?.action === "merge" && failure.reason === "conflict";
    const steering = failure?.reason === "steering_changed";
    rows.push({
      action: "merge",
      title: `Merge into ${base}`,
      text: ["Merges into your checkout", ...(repo?.path === undefined ? [] : [" at ", { code: repo.path }]), ", then removes the worktree and the branch."],
      button: steering && failure.action === "merge"
        ? { ...ACCEPT, disabled: busy }
        : conflict
        ? { label: "Open PR instead", action: "pull_request", tone: "plain", disabled: busy || off !== undefined }
        : failure?.action === "merge"
          ? { label: "Try again", action: "merge", tone: "plain", disabled: busy }
          : { label: `Merge into ${base}`, action: "merge", tone: "primary", disabled: busy },
      ...notice("merge"),
    });
    rows.push({
      action: "pull_request",
      title: "Open PR",
      text: off !== undefined ? [off.why] : ["Pushes ", { code: branch }, " to ", { code: finish.pushTarget ?? "origin" }, " and opens a pull request with gh. The worktree stays until the PR is merged."],
      button:
        steering && failure.action === "pull_request"
          ? { ...ACCEPT, disabled: busy }
          : { label: failure?.action === "pull_request" && off === undefined ? "Try again" : "Open PR", action: "pull_request", tone: "plain", disabled: busy || off !== undefined },
      ...(off !== undefined && { off: { status: off.status, recheck: off.recheck } }),
      ...notice("pull_request"),
    });
  }
  rows.push({
    action: "discard",
    title: "Discard",
    // The only copy of what such an agent wrote is in the worktree.
    text: [committed ? "Deletes the worktree and the branch. The commit is lost." : item.commitsNothing === true ? "Deletes the worktree and the branch. Files the agent wrote there are lost." : "Deletes the worktree and the branch."],
    button: { label: "Discard…", action: "discard", tone: "danger", disabled: busy },
    ...notice("discard"),
  });
  const runningText = running === undefined ? undefined : { merge: `Merging into ${base}`, pull_request: "Pushing the branch and opening a pull request", discard: removingText(item) }[running];
  return {
    kind: "offer",
    branch,
    ...(committed && { ahead: `1 commit ahead of ${base}` }),
    // Taking the git changes comes first, whichever way was refused; else the first way (Merge, or Discard… without a commit).
    main: rows.find((row) => row.button.action === "accept_git_changes")?.button ?? rows[0]!.button,
    rows,
    ...(runningText !== undefined && { running: runningText }),
  };
}

/** The drawer's state line after a finish: "merged", "PR open"; undefined before. */
export function finishState(item: Pick<ItemRecord, "finish">): string | undefined {
  const finish = item.finish;
  if (finish?.merged !== undefined) return "merged";
  if (finish?.pullRequest !== undefined) return `PR ${finish.pullRequest.state}`;
  return undefined;
}

/** A discarded item: its commit is gone, so it reads as discarded rather than done. An item that never had a commit lost no work. */
export const isDiscarded = (item: Pick<ItemRecord, "finish" | "outcome">): boolean =>
  item.finish !== undefined && item.finish.worktreeRemoved && item.finish.merged === undefined && item.finish.pullRequest === undefined && hasCommit(item);

/** A stopped or failed item whose worktree Discard removed: it keeps its state, and its Diff tab reads Discarded. */
export const isDiscardedLeftover = (item: Pick<ItemRecord, "finish" | "outcome">): boolean =>
  item.finish?.worktreeRemoved === true && (item.outcome?.kind === "stopped" || item.outcome?.kind === "failed");

/** How a finished row ends in the list, with its mark; undefined before any finish action ran. */
export function finishNote(item: Pick<ItemRecord, "finish" | "outcome">): { readonly mark: Mark; readonly text: string } | undefined {
  const finish = item.finish;
  if (finish === undefined) return undefined;
  if (finish.running !== undefined) return { mark: markOf("running"), text: `${ACTION_WORD[finish.running]} running` };
  if (finish.merged !== undefined) return { mark: markOf("done", "merged"), text: `Merged into ${finish.merged.baseBranch} · ${finish.merged.commit.slice(0, 7)}` };
  if (finish.pullRequest !== undefined) return prLine(finish.pullRequest);
  if (finish.worktreeRemoved) return hasCommit(item) ? { mark: markOf("discarded"), text: "Discarded" } : undefined;
  if (finish.failed !== undefined) return { mark: markOf("warning", "refused"), text: `${ACTION_WORD[finish.failed.action]} did not finish` };
  return undefined;
}

/** What Open PR does for this item, with where the branch goes: "Push tokama/00000011 to github.com/acme/orders-api and open a PR with gh". Undefined without a push target. */
export function prPushNote(item: Pick<ItemRecord, "outcome" | "finish">): string | undefined {
  const target = item.finish?.pushTarget;
  return target === undefined ? undefined : `Push ${branchOf(item)} to ${target} and open a PR with gh`;
}

/** Why Open PR is off for this item, for the list's menu; undefined when it can run. */
export const prUnavailable = (item: Pick<ItemRecord, "finish">, setup: Setup | undefined): string | undefined => prOff(item, setup)?.why;
