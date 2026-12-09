// @vitest-environment happy-dom
// Flags on the three places that show them: the commit approval, the result card and above Finish.
import type { ChangeSummary, Decision, Flag, FlagKind, ItemRecord, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishable, setup } from "../testing/drawer.js";
import { NeedsYou } from "./DecisionCard.js";
import { FlagFilter } from "./FlagFilter.js";
import { FlagsBlock } from "./FlagsBlock.js";
import { Finish } from "./Finish.js";
import { measuredRows } from "./measured-view.js";
import { ResultCard } from "./ResultCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const buttonNamed = (name: string) => $$("button").find((button) => button.textContent === name);

const flag = (kind: FlagKind, count: number, paths: string[], names?: string[]): Flag => ({ kind, count, paths, more: 0, ...(names !== undefined && { names }) });
const FOUR: Flag[] = [
  flag("checks_off", 2, ["src/receipt/format.js"]),
  flag("new_packages", 1, ["package.json"], ["left-pad 1.3.0"]),
  flag("deps", 2, ["package.json", "package-lock.json"]),
  flag("tests_edited", 1, ["src/receipt/format.test.js"]),
];
const change = (over: Partial<ChangeSummary> = {}): ChangeSummary => ({ files: 6, added: 41, removed: 7, flags: FOUR, ...over });
const bridge = { query: vi.fn(() => Promise.resolve({ ok: false, error: { code: "not_found", message: "no output" } })), command: vi.fn() } as never;

describe("the Flags block", () => {
  it("says nothing when the change has no flags recorded, so no flags is never guessed", () => {
    act(() => root.render(<FlagsBlock change={change({ flags: undefined })} />));
    expect(container.textContent).toBe("");
    act(() => root.render(<FlagsBlock change={undefined} />));
    expect(container.textContent).toBe("");
  });

  it("lists each flag with its words and count, and a click names the flag", async () => {
    const onSelect = vi.fn();
    act(() => root.render(<FlagsBlock change={change()} onSelect={onSelect} />));
    expect(text(".flags-head")).toBe("Flags4 · click one to see only its files or lines");
    expect($$(".flag-row").map((row) => row.textContent)).toEqual([
      "!raises the risk: Checks switched offsrc/receipt/format.js2 lines",
      "!raises the risk: New packagesleft-pad 1.3.01 package",
      "flag: Dependencies changedpackage.json, package-lock.json2 files",
      "flag: Tests editedsrc/receipt/format.test.js1 file",
    ]);
    await click($$(".flag-row")[0]);
    expect(onSelect).toHaveBeenCalledWith("checks_off");
  });

  it("draws a pressed state only when the caller says which flag is picked: a list that only opens a flag has none", () => {
    const pressed = () => $$("button.flag-row").map((row) => row.getAttribute("aria-pressed"));
    act(() => root.render(<FlagsBlock change={change()} onSelect={vi.fn()} />));
    expect(pressed()).toEqual([null, null, null, null]);
    act(() => root.render(<FlagsBlock change={change()} selected={undefined} onSelect={vi.fn()} />));
    expect(pressed()).toEqual(["false", "false", "false", "false"]);
    act(() => root.render(<FlagsBlock change={change()} selected="checks_off" onSelect={vi.fn()} />));
    expect(pressed()).toEqual(["true", "false", "false", "false"]);
  });

  it("says no flags in one green line, and adds what was not scanned instead of an all clear", () => {
    act(() => root.render(<FlagsBlock change={change({ flags: [] })} />));
    expect(text(".flags-none")).toBe("✓No flags on this change");
    expect($(".flags-note")).toBeNull();
    act(() => root.render(<FlagsBlock change={change({ flags: [], linesScanned: false, packagesScanned: false })} />));
    expect(text(".flags-none")).toBe("–No flags found");
    expect($$(".flags-note").map((note) => note.textContent)).toEqual([
      "Lines not all scanned: checks switched off and tests skipped may be missing. Flags about files are complete.",
      "Packages not all scanned: new packages may be missing.",
    ]);
  });

  it("keeps the not-scanned line beside the flags it did find, and never words an absent outside-plan flag as a fact", () => {
    act(() => root.render(<FlagsBlock change={change({ linesScanned: false })} />));
    expect($$(".flags-note")).toHaveLength(1);
    expect(container.textContent).not.toMatch(/in the plan|all files/i);
  });
});

describe("the measured rows of a commit approval", () => {
  const record = (checks: { command: string; passed: boolean; exitCode: number | null }[], over: Partial<ItemRecord> = {}) =>
    ({ repoIds: ["orders-api"], steps: [{ name: "Change", attempts: [{ attempt: 1, result: "passed", checks }] }], change: change(), risk: { level: "high", reasons: ["flagged_no_review"] }, ...over }) as unknown as ItemRecord;
  const setupWith = (checks: string[]) => ({ repos: [{ id: "orders-api", checks }] }) as unknown as Setup;
  const rows = (item: ItemRecord) => measuredRows(item, { stepIndex: 0 }, setupWith([])).map((row) => [row.label, row.mark?.symbol ?? "", row.text, row.detail ?? ""]);
  const ok = (command: string) => ({ command, passed: true, exitCode: 0 });

  it("counts the check commands Tokama ran, the change, and the risk with the flags named", () => {
    expect(rows(record([ok("pnpm test"), ok("pnpm lint")]))).toEqual([
      ["Checks", "✓", "2 of 2 check commands passed", "pnpm test, pnpm lint · run by Tokama on these files"],
      ["Changed", "", "6 files +41 −7 · nothing committed yet", ""],
      ["Risk", "!", "High · checks switched off and a new package, with no second agent's review", ""],
    ]);
  });

  it("shows a failed check command clearly and says no checks ran when there were none", () => {
    expect(rows(record([ok("pnpm test"), { command: "pnpm lint", passed: false, exitCode: 1 }]))[0]).toEqual(["Checks", "✕", "1 of 2 check commands failed", "pnpm lint exit 1"]);
    expect(rows(record([]))[0]).toEqual(["Checks", "!", "No checks ran", "no check commands to run for this repo"]);
  });

  it("says the setup failed, not that the repo has no check commands", () => {
    const failed = record([], { steps: [{ name: "Change", attempts: [{ attempt: 1, result: "passed", checks: [], setup: { command: "pnpm install", passed: false, exitCode: 1 } }] }] } as unknown as Partial<ItemRecord>);
    expect(rows(failed)[0]).toEqual(["Checks", "!", "Setup failed, so the checks did not run", ""]);
    expect(measuredRows(failed, { stepIndex: 0 })[0]?.addChecks).toBeUndefined();
  });

  const again = record([], {
    steps: [{ name: "Change", attempts: [{ attempt: 1, result: "passed", checks: [ok("pnpm test")] }, { attempt: 2, checks: [] }] }],
    risk: { level: "not_rated", reasons: ["unreadable_change"] },
  } as unknown as Partial<ItemRecord>);

  it("shows the earlier passing result when the engine says the checks passed on this very tree, also for a change that is not rated", () => {
    // A request for changes that changed nothing, on a change of binary files only: the first attempt's checks stand.
    expect(measuredRows(again, { stepIndex: 0, checked: { stepIndex: 0, attempt: 1 } })[0]).toMatchObject({ mark: { symbol: "✓" }, text: "1 of 1 check command passed", detail: "pnpm test · passed earlier on these same files" });
  });

  it("does not show an earlier pass the engine did not tie to this tree (the checks passed on another tree and the change is not rated)", () => {
    const row = measuredRows(again, { stepIndex: 0 }, setupWith([]))[0];
    expect(row).toMatchObject({ text: "No checks ran", addChecks: true });
    expect(row?.detail).not.toContain("passed earlier");
  });

  it("offers Add checks only when the repo's own check list is empty", () => {
    expect(measuredRows(again, { stepIndex: 0 }, setupWith(["pnpm test"]))[0]?.addChecks).toBeUndefined();
    expect(measuredRows(again, { stepIndex: 0 })[0]?.addChecks).toBeUndefined();
  });

  it("says the checks run in a later step only when the engine says so with laterChecks", () => {
    const draft = record([], {
      steps: [
        { name: "Draft", doneWhen: "you approve", attempts: [{ attempt: 1, checks: [] }] },
        { name: "Final", doneWhen: "you approve", attempts: [] },
      ],
      risk: { level: "high", reasons: ["no_checks"] },
    } as unknown as Partial<ItemRecord>);
    expect(measuredRows(draft, { stepIndex: 0, laterChecks: "listed" })[0]).toMatchObject({ mark: { symbol: "–" }, text: "Checks run in a later step" });
    expect(measuredRows(draft, { stepIndex: 0, laterChecks: "repo" }, setupWith(["pnpm test"]))[0]).toMatchObject({ text: "Checks run in a later step" });
  });

  it("a workflow that commits nothing has no Checks row on its approval, and its Changed row says so", () => {
    // The engine sends the change and no risk for such an item (itemRisk); the card then has the Changed row alone.
    const unrated = { ...record([], { commitsNothing: true, steps: [{ name: "Write", doneWhen: "you approve", attempts: [{ attempt: 1, checks: [] }] }] } as unknown as Partial<ItemRecord>), risk: undefined };
    const rows = measuredRows(unrated, { stepIndex: 0 }, setupWith(["pnpm test"]));
    expect(rows.map((row) => row.key)).toEqual(["changed"]);
    expect(rows.find((row) => row.key === "changed")?.text).toContain("this workflow commits nothing");
    expect(rows.find((row) => row.key === "changed")?.text).not.toContain("nothing committed yet");
  });

  it("follows the live setup for a later step that takes the repo's checks: none now, then added after the record was made", () => {
    const draft = record([], { steps: [{ name: "Draft", doneWhen: "you approve", attempts: [{ attempt: 1, checks: [] }] }, { name: "Final", doneWhen: "agent finishes", attempts: [] }] } as unknown as Partial<ItemRecord>);
    const decision = { stepIndex: 0, laterChecks: "repo" } as const;
    expect(measuredRows(draft, decision, setupWith([]))[0]).toMatchObject({ text: "No checks ran", addChecks: true });
    expect(measuredRows(draft, decision, setupWith(["pnpm test"]))[0]).toMatchObject({ text: "Checks run in a later step" });
  });

  it("never says a later step runs checks when the engine did not: the repo has checks no step runs, or has none", () => {
    expect(measuredRows(again, { stepIndex: 0 }, setupWith(["pnpm test"]))[0]).toMatchObject({ mark: { symbol: "!" }, text: "No checks ran · no step of this workflow runs them" });
    expect(measuredRows(again, { stepIndex: 0 }, setupWith(["pnpm test"]))[0]?.addChecks).toBeUndefined();
    expect(measuredRows(again, { stepIndex: 0 }, setupWith([]))[0]).toMatchObject({ text: "No checks ran", addChecks: true });
  });
});

describe("the commit approval card", () => {
  const decision = { id: "decision_aaaaaaaa-0000-4000-8000-000000000001", kind: "plan_approval", stepIndex: 0, question: "Commit this change?", hasDiff: true, choices: [{ id: "approve", label: "Approve and commit" }, { id: "request_changes", label: "Request changes…" }] } as unknown as Decision;
  const waiting = {
    id: "item_1a2b3c4d-0010-4a1b-8c1d-000000000010",
    state: "needs_you",
    repoIds: ["orders-api"],
    steps: [{ name: "Change", stage: "working", state: "needs_you", agentId: "local-builder", data: "none", attempts: [{ attempt: 1, result: "passed", checks: [{ command: "pnpm test", passed: true, exitCode: 0 }], said: { source: "headline", headline: "Tax is added to the total.", points: [], morePoints: 0, bodyBytes: 40 } }] }],
    change: change(),
    risk: { level: "high", reasons: ["flagged_no_review"] },
    decision,
  } as unknown as ItemRecord;
  const show = (full = false, onShowFlag = vi.fn(), onAddChecks: (() => void) | undefined = undefined, record = waiting) => {
    act(() =>
      root.render(
        <NeedsYou item={record} setup={{ repos: [{ id: "orders-api", checks: [] }] } as unknown as Setup} decision={decision} busy={false} output={undefined} full={full} changedFiles onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onAddChecks={onAddChecks} onShowFlag={onShowFlag} onChoose={() => undefined} />,
      ),
    );
    return onShowFlag;
  };

  it("puts what the builder says beside what Tokama measured, and the flags above the buttons", async () => {
    const onShowFlag = show();
    expect(text(".measure .said-line")).toContain("Tax is added to the total.");
    expect(text(".measure-side .rc-label")).toBe("Tokama measured");
    expect($$(".measure .rc-row dt").map((dt) => dt.textContent)).toEqual(["Checks", "Changed", "Risk"]);
    expect($$(".flag-row")).toHaveLength(4);
    // The flags come before the answer buttons.
    expect($(".flags-block")!.compareDocumentPosition($(".choices")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click($$(".flag-row")[1]);
    // The block shows a pressed flag, so picking one again may end the cut.
    expect(onShowFlag).toHaveBeenCalledWith("new_packages", true);
  });

  it("in the full view's pinned bar a flag only sets the cut: that line shows no pressed state", async () => {
    const onShowFlag = show(true);
    await click($$(".flag-item")[1]);
    expect(onShowFlag).toHaveBeenCalledWith("new_packages");
  });

  it("keeps Approve possible when a check command failed, and says so in the risk word", () => {
    const failed = { ...waiting, steps: [{ ...waiting.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [{ command: "pnpm lint", passed: false, exitCode: 1 }] }] }] } as unknown as ItemRecord;
    show(false, vi.fn(), undefined, failed);
    expect(text(".measure .rc-row dd")).toContain("1 of 1 check command failed");
    expect($$(".choices .btn").map((el) => (el as HTMLButtonElement).disabled)).toEqual([false, false]);
  });

  it("offers to add checks when none ran, only where the repo can be edited", async () => {
    const none = { ...waiting, steps: [{ ...waiting.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }] } as unknown as ItemRecord;
    show(false, vi.fn(), undefined, none);
    expect(buttonNamed("Add checks in Settings › Repos")).toBeUndefined();
    const onAdd = vi.fn();
    show(false, vi.fn(), onAdd, none);
    await click(buttonNamed("Add checks in Settings › Repos"));
    expect(onAdd).toHaveBeenCalled();
  });

  it("in the full view's pinned bar the flags are one short line and the measured rows are left to the tabs", () => {
    show(true);
    expect($(".measure")).toBeNull();
    expect($$(".flag-item").map((item) => item.textContent)).toEqual(["!raises the risk: Checks switched off2 lines", "!raises the risk: New packages1 package", "flag: Dependencies changed2 files", "flag: Tests edited1 file"]);
  });
});

describe("the result card", () => {
  const done = { ...finishable, change: change(), risk: { level: "high", reasons: ["flagged_no_review"] } } as unknown as ItemRecord;
  const showCard = (record: ItemRecord, onShowFlag = vi.fn(), onShowChecks = vi.fn()) => {
    act(() => root.render(<ResultCard bridge={bridge} item={record} setup={setup} usage={undefined} full={false} columns={false} onReadMore={() => undefined} onRead={() => undefined} onShowChecks={onShowChecks} onShowChecksAt={() => undefined} onShowFlag={onShowFlag} onOpenLog={() => undefined} />));
    return { onShowFlag, onShowChecks };
  };

  it("offers Add checks on a Checked row that says the repo has no check commands", async () => {
    const quick = { ...done, steps: [{ name: "Build", stage: "working", state: "passed", agentId: "local-builder", data: "none", doneWhen: "agent finishes", attempts: [{ attempt: 1, result: "passed", checks: [] }] }, { name: "Approve", stage: "review", state: "passed", data: "none", doneWhen: "you approve", attempts: [{ attempt: 1, result: "passed", checks: [] }] }] } as unknown as ItemRecord;
    const bare = { ...setup, repos: setup.repos.map((repo) => ({ ...repo, checks: [] })) };
    const onAddChecks = vi.fn();
    act(() => root.render(<ResultCard bridge={bridge} item={quick} setup={bare} usage={undefined} full={false} columns={false} onReadMore={() => undefined} onRead={() => undefined} onShowChecks={() => undefined} onShowChecksAt={() => undefined} onShowFlag={() => undefined} onOpenLog={() => undefined} onAddChecks={onAddChecks} />));
    expect($$(".rc-row dd").map((el) => el.textContent)).toContainEqual(expect.stringContaining("No checks ran · this repo has no check commands"));
    await click(buttonNamed("Add checks in Settings › Repos"));
    expect(onAddChecks).toHaveBeenCalled();
  });

  it("has a Tokama measured heading with a Flags block under the fact rows", async () => {
    const { onShowFlag } = showCard(done);
    expect(text(".rc-side .rc-label")).toBe("Tokama measured");
    expect($(".rc-side .flags-block")).not.toBeNull();
    await click($$(".flag-row")[0]);
    expect(onShowFlag).toHaveBeenCalledWith("checks_off");
  });

  it("makes the words check commands a link to the Checks tab", async () => {
    const withChecks = { ...done, steps: [...done.steps.slice(0, -1), { ...done.steps.at(-1)!, attempts: [{ attempt: 1, result: "passed", checks: [{ command: "pnpm test", passed: true, exitCode: 0 }] }] }] } as ItemRecord;
    const { onShowChecks } = showCard(withChecks);
    expect($$(".rc-row dd").find((dd) => dd.textContent?.includes("1 of 1 check command passed"))).toBeDefined();
    await click(buttonNamed("check command"));
    expect(onShowChecks).toHaveBeenCalled();
  });

  it("shows no Flags block for a change with no flags recorded, and one green line for none found", () => {
    showCard({ ...done, change: change({ flags: undefined }) } as ItemRecord);
    expect($(".flags-block")).toBeNull();
    showCard({ ...done, change: change({ flags: [] }) } as ItemRecord);
    expect(text(".flags-none")).toBe("✓No flags on this change");
  });
});

describe("the line above Finish", () => {
  const withFlags = { ...finishable, change: change() } as unknown as ItemRecord;
  const show = (record: ItemRecord, onShowFlag = vi.fn(), onShowDiff = vi.fn()) => {
    act(() => root.render(<Finish item={record} setup={setup} busy={false} onFinish={() => undefined} onShowFlag={onShowFlag} onShowDiff={onShowDiff} />));
    return { onShowFlag, onShowDiff };
  };

  it("repeats the flags in short form above the buttons; each opens the Diff tab cut to it, and none blocks Merge", async () => {
    const { onShowFlag, onShowDiff } = show(withFlags);
    expect(text(".finish-flags > span")).toBe("Before it leaves the branch");
    expect($$(".flag-item").map((item) => item.textContent)).toHaveLength(4);
    await click($$(".flag-item")[2]);
    expect(onShowFlag).toHaveBeenCalledWith("deps");
    await click(buttonNamed("Review the diff"));
    expect(onShowDiff).toHaveBeenCalled();
    expect($(".finish-flags")!.compareDocumentPosition($(".finish-bar")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect($$("button").filter((button) => /Merge/.test(button.textContent ?? "")).every((button) => !(button as HTMLButtonElement).disabled)).toBe(true);
  });

  it("shows nothing when there are no flags or none recorded", () => {
    show({ ...withFlags, change: change({ flags: [] }) } as ItemRecord);
    expect($(".finish-flags")).toBeNull();
    show({ ...withFlags, change: change({ flags: undefined }) } as ItemRecord);
    expect($(".finish-flags")).toBeNull();
  });
});

describe("the filter chip", () => {
  it("names the flag and what it counts, and clears with its button, Show all and Escape", async () => {
    const onClear = vi.fn();
    act(() => root.render(<FlagFilter flag={FOUR[0]!} files={6} onClear={onClear} />));
    expect(text(".dv-filter")).toContain("Checks switched off· 2 lines in 1 file");
    await click(buttonNamed("Show all 6 files"));
    await click($(".dv-filter [aria-label='Show all files']"));
    expect(onClear).toHaveBeenCalledTimes(2);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(3);
  });

  it("leaves the first Escape to a question that is open", () => {
    const onClear = vi.fn();
    act(() => root.render(<><div className="drawer-confirm" /><FlagFilter flag={FOUR[0]!} files={6} onClear={onClear} /></>));
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClear).not.toHaveBeenCalled();
  });

  it("leaves an Escape in a field you type in to the field", () => {
    const onClear = vi.fn();
    act(() => root.render(<><textarea /><FlagFilter flag={FOUR[0]!} files={6} onClear={onClear} /></>));
    act(() => {
      $("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClear).not.toHaveBeenCalled();
  });
});
