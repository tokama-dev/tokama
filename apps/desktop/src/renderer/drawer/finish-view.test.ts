import type { ItemRecord, Setup } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { clock } from "../format/time.js";
import { committed, finishable, noChangeDone, setup } from "../testing/drawer.js";
import { finishActions, finishNote, finishState, finishView, isDiscarded, prName, type FinishView } from "./finish-view.js";

const withFinish = (finish: Partial<NonNullable<ItemRecord["finish"]>>, extra: Partial<ItemRecord> = {}): ItemRecord => ({ ...finishable, ...extra, finish: { ...finishable.finish!, ...finish } });
const withGh = (gh: NonNullable<Setup["health"]["gh"]>) => ({ ...setup, health: { ...setup.health, gh } }) as Setup;
const offer = (view: FinishView | undefined) => {
  if (view?.kind !== "offer") throw new Error(`expected the offer, got ${JSON.stringify(view)}`);
  return view;
};
const ended = (view: FinishView | undefined) => {
  if (view?.kind !== "ended") throw new Error(`expected the end, got ${JSON.stringify(view)}`);
  return view;
};
const flat = (parts: readonly (string | { code: string })[]) => parts.map((part) => (typeof part === "string" ? part : part.code)).join("");
const AT = new Date(2026, 10, 25, 14, 58).getTime();

describe("finishView: a stopped or failed item", () => {
  const stopped = (onDisk: ItemRecord["onDisk"], extra: Partial<ItemRecord> = {}): ItemRecord => ({ ...finishable, outcome: { kind: "stopped" }, state: "stopped", finish: undefined, onDisk, ...extra }) as ItemRecord;
  const onDisk = (view: FinishView | undefined) => {
    if (view?.kind !== "on_disk") throw new Error(`expected what is on disk, got ${JSON.stringify(view)}`);
    return view;
  };
  const tree = (commits?: number, uncommittedFiles?: number) => ({ branch: "tokama/date-fns", ...(commits !== undefined && { commits }), ...(uncommittedFiles !== undefined && { uncommittedFiles }) });

  it("says what the worktree holds in words, and nothing when that is not known", () => {
    const what = (commits?: number, files?: number) => onDisk(finishView(stopped({ worktree: tree(commits, files), readCopies: [] }), setup)).worktree?.what;
    expect(what(2, 3)).toBe("2 commits, 3 files not committed");
    expect(what(1, 1)).toBe("1 commit, 1 file not committed");
    expect(what(0, 3)).toBe("3 files not committed");
    expect(what(0, 0)).toBe("no changes");
    expect(what()).toBe("");
  });

  it("names why it is there: failed, stopped, or a copy the agent changed", () => {
    const why = (kind: "failed" | "stopped", readCopies: NonNullable<ItemRecord["onDisk"]>["readCopies"] = []) => onDisk(finishView(stopped({ worktree: tree(0, 0), readCopies }, { outcome: { kind } as ItemRecord["outcome"] }), setup)).why;
    expect(why("failed")).toBe("The item failed, so nothing was merged. Tokama removes nothing by itself.");
    expect(why("stopped")).toBe("The item was stopped, so nothing was merged. Tokama removes nothing by itself.");
    expect(why("stopped", [{ repoId: "payments-api" as never, reason: "changed", files: 2 }])).toBe("The copy was read-only, and the agent changed it. It is the only record of what was written, so Tokama keeps it until you discard.");
    expect(why("stopped", [{ repoId: "payments-api" as never, reason: "changed" }, { repoId: "inventory-service" as never, reason: "changed", files: 1 }])).toMatch(/^The copies were read-only/);
    // A copy Tokama could not check is not said to be changed.
    expect(why("failed", [{ repoId: "payments-api" as never, reason: "unreadable" }])).toMatch(/^The item failed/);
  });

  it("lists each copy with its reason and puts only Discard… on offer: no Merge, no Open PR", () => {
    const view = onDisk(finishView(stopped({ worktree: tree(0, 0), readCopies: [{ repoId: "payments-api" as never, reason: "changed", files: 2 }, { repoId: "inventory-service" as never, reason: "unreadable" }] }), setup));
    expect(view.copies).toEqual([
      { repoId: "payments-api", text: "2 files changed during the run" },
      { repoId: "inventory-service", text: "could not be checked" },
    ]);
    expect(view.main).toEqual({ label: "Discard…", action: "discard", tone: "danger", disabled: false });
    expect(finishActions(stopped({ worktree: tree(0, 0), readCopies: [] }))).toEqual([]);
  });

  it("asks about everything that goes, singular and plural, with and without a changed copy", () => {
    const question = (disk: ItemRecord["onDisk"], reads?: ItemRecord["reads"]) => flat(onDisk(finishView(stopped(disk, reads === undefined ? {} : { reads }), setup)).question);
    const END = " The item and its log stay. This can't be undone.";
    expect(question({ worktree: tree(2, 3), readCopies: [] })).toBe(`Removes the worktree and the branch tokama/date-fns with its 2 commits and 3 files that are not committed, and the item's folder.${END}`);
    expect(question({ worktree: tree(1, 0), readCopies: [] })).toBe(`Removes the worktree and the branch tokama/date-fns with its 1 commit, and the item's folder.${END}`);
    expect(question({ worktree: tree(0, 1), readCopies: [] })).toBe(`Removes the worktree and the branch tokama/date-fns with 1 file that is not committed, and the item's folder.${END}`);
    expect(question({ worktree: tree(), readCopies: [] })).toBe(`Removes the worktree and the branch tokama/date-fns, and the item's folder.${END}`);
    const reads = [{ repoId: "orders-api", folder: "orders-api", role: "main" }, { repoId: "payments-api", folder: "payments-api", role: "also" }] as unknown as ItemRecord["reads"];
    expect(question({ worktree: tree(0, 0), readCopies: [{ repoId: "payments-api" as never, reason: "changed", files: 2 }] }, reads)).toBe(`Removes the worktree and the branch tokama/date-fns, the item's folder and every read copy, also the one of payments-api that was changed (2 files).${END}`);
    expect(question({ worktree: tree(0, 0), readCopies: [{ repoId: "payments-api" as never, reason: "changed", files: 1 }, { repoId: "inventory-service" as never, reason: "changed" }] }, reads)).toBe(
      `Removes the worktree and the branch tokama/date-fns, the item's folder and every read copy, also the ones of payments-api and inventory-service that were changed.${END}`,
    );
    expect(question({ worktree: tree(0, 0), readCopies: [{ repoId: "payments-api" as never, reason: "unreadable" }] }, reads)).toBe(`Removes the worktree and the branch tokama/date-fns, the item's folder and every read copy.${END}`);
  });

  it("runs as one line, and says a failed removal, keeping the button", () => {
    const base = { worktree: tree(0, 0), readCopies: [{ repoId: "payments-api" as never, reason: "changed" as const, files: 2 }] };
    expect(onDisk(finishView(stopped(base, { finish: { worktreeRemoved: false, running: "discard" } }), setup))).toMatchObject({ running: "Removing the worktree, the branch and the read copy…", main: { disabled: true } });
    const many = { ...base, readCopies: [...base.readCopies, { repoId: "inventory-service" as never, reason: "unreadable" as const }] };
    expect(onDisk(finishView(stopped(many, { finish: { worktreeRemoved: false, running: "discard" } }), setup)).running).toBe("Removing the worktree, the branch and the read copies…");
    expect(onDisk(finishView(stopped({ worktree: tree(0, 0), readCopies: [] }, { finish: { worktreeRemoved: false, running: "discard" } }), setup)).running).toBe("Removing the worktree and the branch");
    const failed = onDisk(finishView(stopped(base, { finish: { worktreeRemoved: false, failed: { action: "discard", detail: "the worktree is in use. Nothing else was removed." } } }), setup));
    expect(failed.failure).toBe("Discard did not finish: the worktree is in use. Nothing else was removed.");
    expect(failed.main.disabled).toBe(false);
  });

  it("says how Discard ended, with the copies it removed and the ones left", () => {
    const AT_TIME = AT;
    const discarded = (finish: Partial<NonNullable<ItemRecord["finish"]>>) => ended(finishView(stopped(undefined, { finish: { worktreeRemoved: true, at: AT_TIME, ...finish } }), setup));
    const none = discarded({ readCopiesRemoved: 0 });
    expect([none.title, flat(none.detail)]).toEqual(["Discarded", `Worktree and branch deleted · ${clock(AT_TIME)} · the log is kept`]);
    expect(none.left).toBeUndefined();
    expect(flat(discarded({ readCopiesRemoved: 1 }).detail)).toBe(`Worktree, branch and 1 read copy deleted · ${clock(AT_TIME)} · the log is kept`);
    expect(flat(discarded({ readCopiesRemoved: 2 }).detail)).toContain("Worktree, branch and 2 read copies deleted");
    expect(discarded({ readCopiesRemoved: 0, readCopiesLeft: ["payments-api" as never] }).left).toBe("1 read copy of payments-api is still there: the repo is not set up, or the copy could not be removed.");
    expect(discarded({ readCopiesRemoved: 0, readCopiesLeft: ["payments-api" as never, "inventory-service" as never] }).left).toBe("2 read copies are still there, of payments-api, inventory-service: a repo is not set up, or a copy could not be removed.");
  });

  it("offers Discard again while a copy is left, and not once nothing is", () => {
    const AT_TIME = AT;
    const discarded = (finish: Partial<NonNullable<ItemRecord["finish"]>>) => ended(finishView(stopped(undefined, { finish: { worktreeRemoved: true, at: AT_TIME, ...finish } }), setup));
    expect(discarded({ readCopiesRemoved: 1 }).retry).toBeUndefined();
    const one = discarded({ readCopiesRemoved: 0, readCopiesLeft: ["payments-api" as never] });
    expect(one.retry?.main).toEqual({ label: "Discard…", action: "discard", tone: "danger", disabled: false });
    expect(flat(one.retry!.question)).toBe("Removes the read copy of payments-api that the last Discard left, and the item's folder. The item and its log stay. This can't be undone.");
    const two = discarded({ readCopiesRemoved: 0, readCopiesLeft: ["payments-api" as never, "inventory-service" as never], running: "discard" });
    expect(flat(two.retry!.question)).toContain("Removes the read copies of payments-api and inventory-service");
    expect(two.retry).toMatchObject({ main: { disabled: true }, running: "Removing the read copies…" });
  });

  it("offers nothing when nothing is on disk", () => {
    expect(finishView(stopped(undefined), setup)).toBeUndefined();
  });
});

describe("finishView: the offer", () => {
  it("says the agent's files are lost on Discard for a workflow that commits nothing, with no commit to lose", () => {
    const kept = { ...finishable, commitsNothing: true, outcome: { kind: "done", detail: "Findings delivered. 2 files changed in the worktree; this workflow commits nothing." } } as ItemRecord;
    const view = offer(finishView(kept, setup));
    expect(view.rows.map((row) => row.title)).toEqual(["Discard"]);
    expect(flat(view.rows[0]!.text)).toBe("Deletes the worktree and the branch. Files the agent wrote there are lost.");
  });

  it("names the branch, and offers Merge into the base branch, Open PR with its push target, and Discard", () => {
    const view = offer(finishView(finishable, setup));
    expect(view.branch).toBe("tokama/0b9f3c1e");
    expect(view.ahead).toBe("1 commit ahead of main");
    expect(view.rows.map((row) => [row.title, row.button.label, row.button.tone, row.button.disabled ?? false])).toEqual([
      ["Merge into main", "Merge into main", "primary", false],
      ["Open PR", "Open PR", "plain", false],
      ["Discard", "Discard…", "danger", false],
    ]);
    expect(flat(view.rows[0]!.text)).toBe("Merges into your checkout at ~/code/orders-api, then removes the worktree and the branch.");
    expect(flat(view.rows[1]!.text)).toBe("Pushes tokama/0b9f3c1e to github.com/northwind/orders-api and opens a pull request with gh. The worktree stays until the PR is merged.");
    expect(flat(view.rows[2]!.text)).toBe("Deletes the worktree and the branch. The commit is lost.");
    expect(finishView(committed, setup)).toBeUndefined();
  });

  it("offers only Discard without a commit", () => {
    const view = offer(finishView({ ...finishable, outcome: { kind: "done" } }, setup));
    expect(view.rows.map((row) => row.action)).toEqual(["discard"]);
    expect(view.ahead).toBeUndefined();
  });

  it("says each Merge refusal in place: uncommitted changes and another branch offer Try again, a conflict Open PR instead", () => {
    const refused = (reason: "dirty_checkout" | "other_branch" | "conflict" | "files_in_the_way") =>
      offer(finishView(withFinish({ failed: { action: "merge", reason, detail: "detail words" } }), setup)).rows[0]!;
    expect(refused("dirty_checkout")).toMatchObject({ notice: { headline: "Your checkout has uncommitted changes.", body: "detail words" }, button: { label: "Try again", action: "merge" } });
    expect(refused("other_branch")).toMatchObject({ notice: { headline: "Your checkout is on another branch." }, button: { label: "Try again" } });
    expect(refused("conflict")).toMatchObject({ notice: { headline: "main has moved and the merge has conflicts." }, button: { label: "Open PR instead", action: "pull_request" } });
    expect(refused("files_in_the_way")).toMatchObject({ notice: { headline: "Your checkout has files where the merge writes." } });
    const pr = offer(finishView(withFinish({ failed: { action: "pull_request", detail: "gh said no" } }), setup)).rows[1]!;
    expect(pr).toMatchObject({ notice: { headline: "Open PR did not finish.", body: "gh said no" }, button: { label: "Try again" } });
  });

  it("has one main button: Merge, or what a refusal asks for instead; taking the git changes comes first, whichever way was refused; only Discard… without a commit", () => {
    expect(offer(finishView(finishable, setup)).main).toMatchObject({ label: "Merge into main", action: "merge", tone: "primary" });
    expect(offer(finishView(withFinish({ failed: { action: "merge", reason: "dirty_checkout", detail: "x" } }), setup)).main).toMatchObject({ label: "Try again", action: "merge" });
    expect(offer(finishView(withFinish({ failed: { action: "merge", reason: "conflict", detail: "x" } }), setup)).main).toMatchObject({ label: "Open PR instead", action: "pull_request" });
    // A refused Open PR leaves Merge as the button; its retry is Open PR in the menu.
    expect(offer(finishView(withFinish({ failed: { action: "pull_request", detail: "gh said no" } }), setup)).main).toMatchObject({ label: "Merge into main", action: "merge" });
    expect(offer(finishView(withFinish({ failed: { action: "pull_request", reason: "steering_changed", detail: "x" } }), setup)).main).toMatchObject({ label: "I made this change", action: "accept_git_changes" });
    expect(offer(finishView({ ...finishable, outcome: { kind: "done" } }, setup)).main).toMatchObject({ label: "Discard…", action: "discard", tone: "danger" });
  });

  it("turns Open PR off with the reason and the fix: gh missing, logged out, no origin; a no-cloud-AI item keeps it on", () => {
    const pr = (item: ItemRecord, s: Setup) => offer(finishView(item, s)).rows[1]!;
    const missing = pr(finishable, withGh({ installed: false, loggedIn: false }));
    expect([flat(missing.text), flat(missing.off!.status), missing.off!.recheck, missing.button.disabled]).toEqual(["Needs the GitHub CLI (gh). It was not found on your PATH.", "✕ gh not found · install it from cli.github.com", true, true]);
    const out = pr(finishable, withGh({ installed: true, loggedIn: false }));
    expect([flat(out.text), flat(out.off!.status)]).toEqual(["gh is installed but not logged in.", "✕ logged out · run gh auth login in a terminal"]);
    const noOrigin = pr(withFinish({ pushTarget: undefined }), setup);
    expect([flat(noOrigin.text), noOrigin.off!.recheck]).toEqual(["The repo had no GitHub remote named origin when the item started.", false]);
    // A repo with no remote on purpose is not a failure: no ✕ mark.
    expect(flat(noOrigin.off!.status)).toBe("The repo has no remote, which is fine for local work. To open PRs from the next item, add one with git remote add origin …");
    // A workflow that sends nothing to a cloud AI does not turn Open PR off.
    const local = pr({ ...finishable, privacy: "local_only" }, setup);
    expect([local.off, local.button.disabled]).toEqual([undefined, false]);
    // A conflict's Open PR instead is off too when Open PR is.
    expect(offer(finishView(withFinish({ pushTarget: undefined, failed: { action: "merge", reason: "conflict", detail: "x" } }), setup)).rows[0]!.button.disabled).toBe(true);
  });

  it("while an action runs, says so and turns every button off", () => {
    const view = offer(finishView(withFinish({ running: "merge" }), setup));
    expect(view.running).toBe("Merging into main");
    expect(view.rows.every((row) => row.button.disabled === true)).toBe(true);
  });
});

describe("finishView: an item that ended on an answer with no change", () => {
  it("says nothing was committed once its worktree is removed, and offers nothing before", () => {
    const view = ended(finishView(noChangeDone, setup));
    expect([view.title, flat(view.detail), view.removable]).toEqual(["Nothing committed", `Worktree and branch removed · ${clock(noChangeDone.finish!.at!)} · the log is kept`, false]);
    expect(finishActions(noChangeDone)).toEqual([]);
    // The worktree is still there (files appeared in it, or its removal failed): Discard is the way out, and a refusal is said.
    const kept = { ...noChangeDone, finish: { worktreeRemoved: false } } as ItemRecord;
    expect(finishActions(kept)).toEqual(["discard"]);
    expect(offer(finishView(kept, setup)).rows.map((row) => row.action)).toEqual(["discard"]);
    const failed = { ...noChangeDone, finish: { worktreeRemoved: false, failed: { action: "discard", detail: "busy", at: AT } } } as ItemRecord;
    expect(offer(finishView(failed, setup)).rows[0]!.notice).toMatchObject({ body: "busy" });
    expect(finishActions({ ...kept, finish: { worktreeRemoved: false, running: "discard" } } as ItemRecord)).toEqual([]);
    expect(finishView({ ...noChangeDone, finish: undefined } as ItemRecord, setup)).toBeUndefined();
    // The quiet End: no action needed is no such answer: nothing is offered.
    const quiet = { ...kept, steps: kept.steps.map((step) => ({ ...step, attempts: [{ attempt: 1, result: "passed", checks: [] }] })) } as unknown as ItemRecord;
    expect(finishActions(quiet)).toEqual([]);
    expect(finishView(quiet, setup)).toBeUndefined();
    expect(isDiscarded(noChangeDone)).toBe(false);
    expect(finishNote(noChangeDone)).toBeUndefined();
  });
});

describe("finishView: how the item ended", () => {
  it("Merged · abc1234, with the worktree removed and when", () => {
    const view = ended(finishView(withFinish({ merged: { baseBranch: "main", commit: "abc1234def5678901234567890abcdef12345678" }, worktreeRemoved: true, at: AT }), setup));
    expect([view.mark.symbol, view.mark.word, view.title, flat(view.detail), view.removable]).toEqual(["✓", "merged", "Merged into main · abc1234 · 14:58", "Worktree and branch removed", false]);
  });

  it("a merge with a warning carries it apart from the detail, so a kept worktree's note and Remove worktree leave it", () => {
    const warning = "Merged, but your checkout has other content than the merge in notes.txt.";
    const view = ended(finishView(withFinish({ merged: { baseBranch: "main", commit: "a".repeat(40) }, worktreeRemoved: true, warning }), setup));
    expect([flat(view.detail), view.warning]).toEqual(["Worktree and branch removed", warning]);
    const kept = ended(finishView(withFinish({ merged: { baseBranch: "main", commit: "a".repeat(40) }, detail: "The worktree was kept: it has files that are not in the commit.", warning }), setup));
    expect([flat(kept.detail), kept.warning]).toEqual(["The worktree was kept: it has files that are not in the commit.", warning]);
  });

  it("a merge that kept the worktree says why and offers Remove worktree", () => {
    const view = ended(finishView(withFinish({ merged: { baseBranch: "main", commit: "a".repeat(40) }, detail: "The worktree was kept: it has files that are not in the commit." }), setup));
    expect([flat(view.detail), view.removable]).toEqual(["The worktree was kept: it has files that are not in the commit.", true]);
  });

  it("PR #12 open, with its URL as text; the worktree stays until removed", () => {
    const view = ended(finishView(withFinish({ pullRequest: { url: "https://github.com/northwind/orders-api/pull/12", state: "open" } }), setup));
    expect([view.mark.symbol, view.title, view.url, flat(view.detail), view.removable]).toEqual([
      "↗",
      "PR #12 open",
      "https://github.com/northwind/orders-api/pull/12",
      "Pushed tokama/0b9f3c1e · the worktree stays until the PR is merged or closed",
      true,
    ]);
  });

  it("PR #12 merged or closed on the code host: its own symbol and word, and the worktree stays until removed", () => {
    for (const [state, symbol] of [["merged", "✓"], ["closed", "⊘"]] as const) {
      const view = ended(finishView(withFinish({ pullRequest: { url: "https://github.com/northwind/orders-api/pull/12", state } }), setup));
      expect([view.mark.symbol, view.mark.word, view.title, flat(view.detail), view.removable]).toEqual([symbol, state, `PR #12 ${state}`, "Pushed tokama/0b9f3c1e · the worktree stays until you remove it", true]);
    }
  });

  it("Discarded, with when, and the log kept", () => {
    const view = ended(finishView(withFinish({ worktreeRemoved: true, at: AT }), setup));
    expect([view.mark.symbol, view.mark.word, view.title, flat(view.detail), view.removable]).toEqual(["⊘", "discarded", "Discarded", "Worktree and branch deleted · 14:58 · the log is kept", false]);
  });
});

describe("an item with no commit whose worktree was removed (an Ask answer)", () => {
  const nothing = withFinish({ worktreeRemoved: true, at: AT }, { outcome: { kind: "done", detail: "Nothing changed: the output is the result." } });

  it("says nothing was committed instead of Discarded, with a done mark", () => {
    const view = ended(finishView(nothing, setup));
    expect([view.mark.symbol, view.mark.word, view.title, flat(view.detail), view.removable]).toEqual(["✓", "done", "Nothing committed", "Worktree and branch removed · 14:58 · the log is kept", false]);
  });

  it("is not a discarded item, and its row has no finish note", () => {
    expect(isDiscarded(nothing)).toBe(false);
    expect(finishNote(nothing)).toBeUndefined();
  });
});

it("finishState, isDiscarded and prName", () => {
  expect(finishState(finishable)).toBeUndefined();
  expect(finishState(withFinish({ merged: { baseBranch: "main", commit: "a".repeat(40) } }))).toBe("merged");
  expect(finishState(withFinish({ pullRequest: { url: "https://github.com/a/b/pull/3", state: "open" } }))).toBe("PR open");
  expect(finishState(withFinish({ pullRequest: { url: "https://github.com/a/b/pull/3", state: "merged" } }))).toBe("PR merged");
  expect(isDiscarded(withFinish({ worktreeRemoved: true }))).toBe(true);
  expect(isDiscarded(withFinish({ worktreeRemoved: true, pullRequest: { url: "https://github.com/a/b/pull/3", state: "open" } }))).toBe(false);
  expect(prName("https://github.com/a/b/pull/128")).toBe("PR #128");
});

it("finishNote: how a finished row ends in the list, with a mark", () => {
  expect(finishNote(finishable)).toBeUndefined();
  expect(finishNote(withFinish({ running: "pull_request" }))).toMatchObject({ text: "Open PR running", mark: { symbol: "●" } });
  expect(finishNote(withFinish({ merged: { baseBranch: "main", commit: "abc1234" + "0".repeat(33) }, worktreeRemoved: true }))).toMatchObject({ text: "Merged into main · abc1234", mark: { symbol: "✓" } });
  expect(finishNote(withFinish({ pullRequest: { url: "https://github.com/a/b/pull/12", state: "open" } }))).toMatchObject({ text: "PR #12 open", mark: { symbol: "↗" } });
  expect(finishNote(withFinish({ pullRequest: { url: "https://github.com/a/b/pull/12", state: "merged" } }))).toMatchObject({ text: "PR #12 merged", mark: { symbol: "✓", word: "merged" } });
  expect(finishNote(withFinish({ pullRequest: { url: "https://github.com/a/b/pull/12", state: "closed" } }))).toMatchObject({ text: "PR #12 closed", mark: { symbol: "⊘", word: "closed" } });
  expect(finishNote(withFinish({ worktreeRemoved: true }))).toMatchObject({ text: "Discarded", mark: { symbol: "⊘" } });
  expect(finishNote(withFinish({ failed: { action: "merge", detail: "x" } }))).toMatchObject({ text: "Merge did not finish", mark: { symbol: "!" } });
});
