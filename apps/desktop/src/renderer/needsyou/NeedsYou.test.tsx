// @vitest-environment happy-dom
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { App } from "../App.js";
import { dropAnswers } from "../drawer/wizard.js";
import { CONNECTED, fakeBridge } from "../testing/bridge.js";
import { ITEMS, items, NOW } from "../testing/sample.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  dropAnswers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const MINUTE = 60_000;
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const render = (bridge: TokamaBridge) => act(async () => root.render(<App bridge={bridge} retryDelayMs={10} now={NOW} />));
const railButton = (label: RegExp) => $$(".rail button").find((button) => label.test(button.getAttribute("aria-label") ?? ""))!;
const openPage = () => click(railButton(/^Needs you/));
const rowTitles = () => $$(".nr-title").map((el) => el.textContent);
const choiceButtons = (row: Element) => [...row.querySelectorAll(".choices .btn:not(.btn-link)")] as HTMLButtonElement[];

const DECISION = ITEMS.needsYou.decision!;
/** The sample item, with the step's data rule that makes the question a cloud-step approval. */
const cloud = { ...ITEMS.needsYou, steps: ITEMS.needsYou.steps.map((step, index) => (index === 2 ? { ...step, data: "summary-after-approval" } : step)) } as ItemRecord;
/** An older item that waits on a decision about a local step, with two choices of its own. */
const older: ItemRecord = {
  ...ITEMS.needsYou,
  id: "item_1a2b3c4d-0099-4a1b-8c1d-000000000099",
  title: "Plan is ready <b>for review</b>",
  workflowId: "builtin/plan-and-build",
  kind: "task",
  createdAt: NOW - 70 * MINUTE,
  decision: { id: "decision_aaaaaaaa-0000-4000-8000-000000000001", stepIndex: 0, question: "Approve the plan?", choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
  steps: [
    { name: "Plan", stage: "working", state: "needs_you", agentId: "architect", data: "none" },
    { name: "Build", stage: "working", state: "pending", agentId: "local-builder", data: "none" },
  ],
} as unknown as ItemRecord;
const withOlder = [...items.filter((item) => item !== ITEMS.needsYou), cloud, older];
const withoutWaiting = items.filter((item) => item.state !== "needs_you");

describe("the Needs you page", () => {
  it("opens from the rail, marks it as the current page and leads back to the board", async () => {
    await render(fakeBridge(CONNECTED, { boardItems: withOlder }).bridge);
    expect(railButton(/^Needs you/).getAttribute("aria-label")).toBe("Needs you · 2");
    expect(railButton(/^Needs you/).hasAttribute("aria-disabled")).toBe(false);
    await openPage();
    expect(text("main h1")).toBe("Needs you");
    expect(railButton(/^Needs you/).getAttribute("aria-current")).toBe("page");
    expect(railButton(/^Board$/).hasAttribute("aria-current")).toBe(false);
    expect($(".pl-row")).toBeNull();
    await click(railButton(/^Board$/));
    expect(text("main h1")).toBe("All work");
    expect(railButton(/^Needs you/).hasAttribute("aria-current")).toBe(false);
  });

  it("lists every decision, oldest first, with the count and the oldest age", async () => {
    await render(fakeBridge(CONNECTED, { boardItems: withOlder }).bridge);
    await openPage();
    expect(rowTitles()).toEqual(["Plan is ready <b>for review</b>", "Orders API returns 500 after deploy"]);
    expect(text(".summary")).toBe("2 waiting · oldest item started 1 h 10 m ago");
    expect($(".nr-row b")).toBeNull();
  });

  it("with three questions waiting, only the oldest has a filled button, and no question reads \"Approve this step's result?\"", async () => {
    const plan = { ...older.decision!, question: "Build it this way?", choices: [{ id: "approve", label: "Approve and start Build" }, { id: "request_changes", label: "Change the plan…" }, { id: "no_action_needed", label: "End: no action needed" }, { id: "stop", label: "Stop" }] };
    const third = { ...older, id: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096", title: "Add order export endpoint", createdAt: NOW - 30 * MINUTE, decision: plan } as ItemRecord;
    const oldest = { ...older, decision: plan } as ItemRecord;
    await render(fakeBridge(CONNECTED, { boardItems: [...items.filter((item) => item !== ITEMS.needsYou), cloud, oldest, third] }).bridge);
    await openPage();
    expect($$(".nr-row")).toHaveLength(3);
    expect($$(".nr-row .btn-primary").map((el) => el.closest(".nr-row")?.getAttribute("data-row"))).toEqual(["0"]);
    // The quiet link is not a button of the row's own row of buttons, and still answers.
    expect($$(".nr-row")[0]?.querySelector(".btn-link")?.textContent).toBe("End: no action needed");
    // A plan has no diff, so the note does not promise one.
    await click(choiceButtons($$(".nr-row")[0]!)[1]);
    expect(text(".decision-note-hint")).toBe("Goes into Architect's next run.");
  });

  it("says how long the oldest question has waited, from the end of the step's latest attempt", async () => {
    const asked = { ...older, steps: older.steps.map((step, index) => (index === 0 ? { ...step, attempts: [{ attempt: 1, startedAt: NOW - 60 * MINUTE, endedAt: NOW - 41 * MINUTE, result: "passed", checks: [] }] } : step)) } as unknown as ItemRecord;
    await render(fakeBridge(CONNECTED, { boardItems: [...items.filter((item) => item !== ITEMS.needsYou), asked] }).bridge);
    await openPage();
    expect(text(".summary")).toBe("1 waiting · oldest waits 41 m");
    expect(text(".nr-time")).toBe("waits 41 m");
  });

  it("shows the kind, workflow, step, agent, age, question and choices of a row", async () => {
    await render(fakeBridge(CONNECTED, { boardItems: withOlder }).bridge);
    await openPage();
    const [plan, cloudRow] = $$(".nr-row");
    expect(plan?.querySelector(".nr-kind")).toBeNull();
    expect(plan?.querySelector(".nr-mark")?.textContent).toBe("⏸Needs you");
    expect(plan?.querySelector(".nr-workflow")?.textContent).toBe("Plan and build");
    expect(plan?.querySelector(".nr-where")?.textContent).toBe("step 1 of 2 · PlanArchitect");
    expect(plan?.querySelector(".nr-where img")?.getAttribute("alt")).toBe("Claude Code");
    expect(plan?.querySelector(".nr-time")?.textContent).toBe("started 1 h 10 m ago");
    expect(plan?.querySelector(".nr-question")?.textContent).toBe("Approve the plan?");
    // The agent is its name, with no tool mark in it; the tool follows with its official icon.
    expect(plan?.querySelector(".nr-agent .agent-name .backend-mark, .nr-agent .agent-name .backend-mono")).toBeNull();
    expect(plan?.querySelector(".nr-agent .nr-cli img.backend-mark")).not.toBeNull();
    // The name takes the agent's colour here, where the engineer decides on its work; no dot.
    expect(plan?.querySelector(".nr-agent .agent-name")?.getAttribute("data-agent")).toBe("1");
    expect(plan?.querySelector(".agent-dot")).toBeNull();
    expect(choiceButtons(plan!).map((button) => button.textContent)).toEqual(["Yes", "No"]);
    expect(choiceButtons(plan!)[0]?.className).toBe("btn btn-primary");
    expect(cloudRow?.querySelector(".nr-time")?.textContent).toBe("started 41 m ago");
    expect(cloudRow?.querySelector(".nr-question")?.textContent).toBe(DECISION.question);
    expect(choiceButtons(cloudRow!).map((button) => button.getAttribute("aria-label"))).toEqual(["Approve and send: Orders API returns 500 after deploy"]);
  });

  it("answers inline with the drawer's command, then drops the row, the badge and shows the empty state", async () => {
    const fake = fakeBridge(CONNECTED, { boardItems: items, commandReply: () => ({ ok: true, data: null }) });
    await render(fake.bridge);
    await openPage();
    const button = choiceButtons($(".nr-row")!)[0]!;
    button.focus();
    await click(button);
    expect(fake.command).toHaveBeenCalledWith({ type: "resolve_decision", itemId: ITEMS.needsYou.id, decisionId: DECISION.id, choice: "approve" });
    await fake.pushItem({ ...ITEMS.needsYou, state: "running", decision: undefined } as ItemRecord);
    expect($(".nr-row")).toBeNull();
    expect(text(".empty-state-title")).toBe("Nothing is waiting for you");
    expect(text(".summary")).toBe("0 waiting");
    expect($(".badge")).toBeNull();
    // Focus lands on the page, not on the document.
    expect(document.activeElement).toBe($("main"));
  });

  it("moves focus to the next row when an answered row goes", async () => {
    const fake = fakeBridge(CONNECTED, { boardItems: withOlder, commandReply: () => ({ ok: true, data: null }) });
    await render(fake.bridge);
    await openPage();
    const first = choiceButtons($$(".nr-row")[0]!)[0]!;
    first.focus();
    await click(first);
    await fake.pushItem({ ...older, state: "running", decision: undefined } as ItemRecord);
    expect(document.activeElement).toBe($(".nr-title"));
    expect(document.activeElement?.textContent).toBe("Orders API returns 500 after deploy");
  });

  it("disables the row's buttons while its answer is in flight, and only that row's", async () => {
    let release: (() => void) | undefined;
    const fake = fakeBridge(CONNECTED, { boardItems: withOlder });
    (fake.bridge.command as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ok: true, data: null }))));
    await render(fake.bridge);
    await openPage();
    const [plan, cloudRow] = $$(".nr-row");
    await click(choiceButtons(plan!)[1]!);
    expect(choiceButtons(plan!).every((button) => button.disabled)).toBe(true);
    expect(choiceButtons(cloudRow!).some((button) => button.disabled)).toBe(false);
    await act(async () => release?.());
    expect(choiceButtons(plan!).some((button) => button.disabled)).toBe(false);
  });

  it("says in the row, with a symbol, when the engine refuses the answer, and loads again after a stale question", async () => {
    const fake = fakeBridge(CONNECTED, { boardItems: items, commandReply: () => ({ ok: false, error: { code: "stale_decision", message: "the question changed" } }) });
    await render(fake.bridge);
    await openPage();
    const boards = () => fake.query.mock.calls.filter(([q]) => q.type === "board").length;
    const before = boards();
    await click(choiceButtons($(".nr-row")!)[0]!);
    await wait(10);
    expect(text(".nr-row .drawer-notice")).toBe("!The question changed before your answer reached the engine. The drawer shows the item as it is now.");
    expect(boards()).toBe(before + 1);
    expect($(".nr-row")).not.toBeNull();

    fake.command.mockResolvedValueOnce({ ok: false, error: { code: "invalid_choice", message: "no such choice" } });
    await click(choiceButtons($(".nr-row")!)[0]!);
    expect(text(".nr-row .drawer-notice")).toBe("✕The engine did not accept that choice: no such choice");
  });

  it("a click on a row's title or its free space opens the item's full view, with no drawer step; the choices do not", async () => {
    const fake = fakeBridge(CONNECTED, { boardItems: withOlder, commandReply: () => ({ ok: true, data: null }) });
    await render(fake.bridge);
    await openPage();
    expect($(".expanded")).toBeNull();
    await click($$(".nr-title")[1]!);
    expect($(".drawer")).toBeNull();
    expect($(".expanded h1")?.textContent).toBe("Orders API returns 500 after deploy");
    expect($(".ex-back")?.textContent).toBe("← Needs you");
    expect(fake.bridge.countUsage).toHaveBeenCalledWith("expand_view");
    // Esc returns to the list: no drawer follows, because none came before.
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).toBeNull();
    expect($$(".nr-row")).toHaveLength(withOlder.filter((item) => item.state === "needs_you").length);
    await click($$(".nr-row")[0]!.querySelector(".nr-question"));
    expect($(".expanded h1")?.textContent).toBe(older.title);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await click(choiceButtons($$(".nr-row")[1]!)[0]!);
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).toBeNull();
  });

  it("a change approval row with a Builder's doubts leads with Answer N, and Approve is not the filled button", async () => {
    const doubting = {
      ...older,
      id: "item_1a2b3c4d-0097-4a1b-8c1d-000000000097",
      title: "Show tax on the receipt total",
      workflowId: "builtin/quick-change",
      decision: {
        id: "decision_aaaaaaaa-0000-4000-8000-0000000000c2",
        kind: "plan_approval",
        stepIndex: 0,
        question: "Commit this change?",
        hasDiff: true,
        choices: [
          { id: "approve", label: "Approve and commit" },
          { id: "request_changes", label: "Request changes" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: [
        {
          name: "Change",
          stage: "review",
          state: "needs_you",
          agentId: "local-builder",
          data: "none",
          runs: 1,
          maxAttempts: 3,
          attempts: [{ attempt: 1, result: "passed", checks: [], said: { source: "headline", headline: "Added tax.", points: [], morePoints: 0, bodyBytes: 10, asks: { questions: [{ title: "Keep the old name too?", type: "pick", options: ["Yes", "No"], picks: [1] }], moreQuestions: 0 } } }],
        },
      ],
    } as unknown as ItemRecord;
    const fake = fakeBridge(CONNECTED, { boardItems: [...withoutWaiting, doubting], commandReply: () => ({ ok: true, data: null }) });
    await render(fake.bridge);
    await openPage();
    expect(text(".nr-row .answer-btn")?.replace(/\s+/g, "")).toBe("Answer1→");
    expect($$(".nr-row .btn-primary:not(.answer-btn)")).toHaveLength(0);
  });

  it("a change approval row lists the changed files, answers with Approve and commit or a note, and Review the diff opens the drawer on its Diff tab", async () => {
    const change = {
      ...older,
      id: "item_1a2b3c4d-0098-4a1b-8c1d-000000000098",
      title: "Show tax on the receipt total",
      workflowId: "builtin/quick-change",
      decision: {
        id: "decision_aaaaaaaa-0000-4000-8000-0000000000c1",
        kind: "plan_approval",
        stepIndex: 0,
        question: "Commit this change?",
        hasDiff: true,
        choices: [
          { id: "approve", label: "Approve and commit" },
          { id: "request_changes", label: "Request changes" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: [{ name: "Change", stage: "review", state: "needs_you", agentId: "local-builder", data: "none", runs: 1, maxAttempts: 3, attempts: [{ attempt: 1, result: "passed", checks: [] }] }],
    } as unknown as ItemRecord;
    const file = (path: string, extra: Record<string, unknown> = {}) => ({ path, status: "modified", added: 10, removed: 2, binary: false, cut: false, hunks: [{ header: "@@ -1 +1 @@", lines: ["-a", "+b"] }], ...extra });
    const diff = {
      files: [file("src/receipt/format.js"), file("assets/logo.png", { added: null, removed: null, binary: true, cut: true, hunks: [] }), file("package-lock.json", { added: 1220, removed: 313, cut: true, hunks: [] })],
      moreFiles: 0,
      cut: true,
      worktree: { repoId: "orders-api", dir: ".tokama/wt/abc", branch: "tokama/abc", baseCommit: "85a75e3c0ffee0000000000000000000000000ab" },
    };
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...withoutWaiting, change],
      reply: (q) => (q.type === "decision_diff" ? { ok: true, data: diff } : q.type === "item" && (q as { itemId?: string }).itemId === change.id ? { ok: true, data: { item: change } } : undefined),
      commandReply: () => ({ ok: true, data: null }),
    });
    await render(fake.bridge);
    await openPage();
    const row = $(".nr-row")!;
    expect($(".nr-kind")).toBeNull();
    expect(text(".nr-question")).toBe("Commit this change?");
    expect(text(".nr-where")).toContain("step 1 of 1 · Change");
    expect(text(".nr-where")).not.toContain("you approve");
    expect(text(".dv-changed-head")).toBe("Changed3 files · nothing committed yet");
    expect($$(".dv-changed-list li").map((el) => el.textContent)).toEqual(["src/receipt/format.js+10−2", "assets/logo.png · package-lock.jsonbinary · too large"]);
    expect(choiceButtons(row).map((el) => el.textContent)).toEqual(["Approve and commit", "Request changes"]);
    await click(choiceButtons(row)[1]);
    expect(text(".decision-note-hint")).toBe("Goes into Local builder's next run with the current diff. Run 2 of 3.");
    await click($$("button").find((el) => el.textContent === "Cancel"));
    await click($(".nr-review"));
    await wait(20);
    expect($('.drawer [role="tab"][aria-selected="true"]')?.textContent).toBe("Diff");
    // With the drawer already on the item, on another tab, Review the diff shows the Diff tab again.
    await click($$('.drawer [role="tab"]').find((el) => el.textContent === "Steps"));
    await click($(".nr-review"));
    expect($('.drawer [role="tab"][aria-selected="true"]')?.textContent).toBe("Diff");
    await click(choiceButtons(row)[0]);
    expect(fake.command).toHaveBeenCalledWith({ type: "resolve_decision", itemId: change.id, decisionId: change.decision!.id, choice: "approve" });
  });

  describe("the flags on a commit row", () => {
    const base = {
      ...older,
      id: "item_1a2b3c4d-0097-4a1b-8c1d-000000000097",
      title: "Show tax on the receipt total",
      workflowId: "builtin/quick-change",
      decision: {
        id: "decision_aaaaaaaa-0000-4000-8000-0000000000c2",
        kind: "plan_approval",
        stepIndex: 0,
        question: "Commit this change?",
        hasDiff: true,
        choices: [
          { id: "approve", label: "Approve and commit" },
          { id: "request_changes", label: "Request changes" },
        ],
      },
      steps: [{ name: "Change", stage: "review", state: "needs_you", agentId: "local-builder", data: "none", runs: 1, maxAttempts: 3, attempts: [{ attempt: 1, result: "passed", checks: [{ command: "pnpm test", passed: true, exitCode: 0 }, { command: "pnpm lint", passed: true, exitCode: 0 }] }] }],
    };
    const flag = (kind: string, count: number) => ({ kind, count, paths: ["a.ts"], more: 0 });
    const open = async (change: object) => {
      const record = { ...base, change } as unknown as ItemRecord;
      const fake = fakeBridge(CONNECTED, { boardItems: [...withoutWaiting, record], reply: () => undefined });
      await render(fake.bridge);
      await openPage();
    };

    it("says the check commands, then the flags that raise the risk by name (three at most) and the rest as a count", async () => {
      await open({ files: 6, added: 41, removed: 7, flags: [flag("tests_edited", 1), flag("checks_off", 2), flag("ci", 1), flag("new_packages", 1), flag("tests_deleted", 1), flag("snapshots", 1)] });
      expect(text(".nr-checks")).toBe("✓2 of 2 check commands passed");
      expect($$(".nr-flags .flag-item").map((el) => el.textContent)).toEqual(["!raises the risk: Checks switched off2 lines", "!raises the risk: CI files changed1 file", "!raises the risk: New packages1 package", "3 more flags"]);
      expect($(".nr-flags button")).toBeNull();
    });

    it("names no flag that leaves the risk alone: they are a count, and an unscanned change says so", async () => {
      await open({ files: 6, added: 41, removed: 7, linesScanned: false, flags: [flag("tests_edited", 1), flag("snapshots", 1)] });
      expect($$(".nr-flags .flag-item").map((el) => el.textContent)).toEqual(["2 more flags"]);
      expect(text(".nr-flags .nr-muted")).toBe("not all scanned");
    });

    it("says no flags in grey when there are none, and nothing when none were recorded", async () => {
      await open({ files: 2, added: 18, removed: 0, flags: [] });
      expect(text(".nr-flags .nr-muted")).toBe("no flags");
      await open({ files: 2, added: 18, removed: 0 });
      expect($(".nr-flags .nr-muted")).toBeNull();
      expect($(".nr-flags .flag-line")).toBeNull();
    });

    it("never calls a change with unscanned lines clear", async () => {
      await open({ files: 2, added: 18, removed: 0, flags: [], linesScanned: false });
      expect(text(".nr-flags .nr-muted")).toBe("no flags found · not all scanned");
    });
  });

  describe("a plan that wrote its choices, reach and risks", () => {
    const said = {
      source: "headline",
      headline: "Reserve stock at checkout <b>and</b> release it on cancel.",
      points: [],
      morePoints: 0,
      bodyBytes: 900,
      readMinutes: 2,
      plan: {
        choices: [{ open: "Hold time", picked: "30 minutes <i>then</i> released", means: "a cart blocks stock for half an hour" }, { open: "When", picked: "at checkout" }],
        moreChoices: 0,
        reach: [{ kind: "files", value: "src/reserve.ts (new)" }, { kind: "deps", none: true }],
        risks: ["One more network hop in checkout."],
        moreRisks: 0,
      },
    };
    const planItem = (said_: unknown, notes?: unknown): ItemRecord =>
      ({
        ...older,
        ...(notes !== undefined && { notes }),
        id: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096",
        title: "Reserve stock when an order is placed",
        decision: {
          id: "decision_aaaaaaaa-0000-4000-8000-0000000000e2",
          kind: "plan_approval",
          stepIndex: 0,
          question: "Build it this way?",
          choices: [
            { id: "approve", label: "Approve and start Build" },
            { id: "request_changes", label: "Change the plan…" },
            { id: "stop", label: "Stop" },
          ],
        },
        steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [], said: said_ }] }, older.steps[1]!],
      }) as unknown as ItemRecord;
    const open = async (plan: ItemRecord) => {
      const fake = fakeBridge(CONNECTED, {
        boardItems: [...withoutWaiting, plan],
        reply: (q) => (q.type === "step_output" ? { ok: true, data: { attempt: 1, text: "## Plan\n\n- one", truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === plan.id ? { ok: true, data: { item: plan } } : undefined),
      });
      await render(fake.bridge);
      await openPage();
      await wait(0);
      return fake;
    };

    it("leads with the headline, choices, reach and risks as text, in place of the plan preview", async () => {
      await open(planItem(said));
      expect($(".nr-preview")).toBeNull();
      expect($(".nr-read")).toBeNull();
      expect(text(".plan-headline")).toBe("Reserve stock at checkout <b>and</b> release it on cancel.");
      // Every choice is confident: one closed line, no "Needs your answer". The risks are boxed beside Approve.
      expect($$(".plan-part .plan-label span:first-child").map((el) => el.textContent)).toEqual(["Reach"]);
      expect(text(".plan-more-line")).toMatch(/all confident/);
      expect(text(".risks-box")).toBe("By approving you accept · 1!One more network hop in checkout.");
      expect(text(".plan-picked")).toBe("30 minutes <i>then</i> released");
      expect($$(".nr-row b, .nr-row i")).toEqual([]);
      expect($(".plan-flag-list")).toBeNull();
      expect(text(".plan-unsaid")).toMatch(/^Outside services, secrets: not said by /);
      expect($(".plan-file-list .plan-value")?.textContent).toBe("src/reserve.ts (new)");
    });

    it("Change… on a row, then Send, answers Request changes with the note the card shows", async () => {
      const fake = await open(planItem(said));
      await click($$(".plan-change")[0]);
      expect(choiceButtons($(".nr-row")!).map((el) => el.textContent)).toEqual(["Send and plan again", "Undo all", "Stop"]);
      const field = $(".plan-edit") as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "15 minutes");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const note = text(".plan-note-text")!;
      expect(note).toContain('- Hold time: you picked "30 minutes <i>then</i> released". Instead: 15 minutes');
      expect(note).toContain("Keep:\n- When: at checkout");
      await click(choiceButtons($(".nr-row")!)[0]);
      expect(fake.command).toHaveBeenCalledWith({ type: "resolve_decision", itemId: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096", decisionId: "decision_aaaaaaaa-0000-4000-8000-0000000000e2", choice: "request_changes", note });
    });

    it("Approve answers as before", async () => {
      const fake = await open(planItem(said));
      // Approve ends the row, after the risks box.
      expect(choiceButtons($(".nr-row")!).map((el) => el.textContent)).toEqual(["Change the plan…", "Stop", "Approve and start Build"]);
      await click(choiceButtons($(".nr-row")!)[2]);
      expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "resolve_decision", choice: "approve" }));
    });

    describe("with Unsure choices", () => {
      const unsureSaid = { ...said, plan: { ...said.plan, choices: [{ open: "Hold time", picked: "30 minutes", unsure: true }, { open: "When", picked: "at checkout", unsure: true }, { open: "Scope", picked: "orders only" }] } };

      it("leads with Answer N as the filled button, Approve stays outlined", async () => {
        await open(planItem(unsureSaid));
        expect(choiceButtons($(".nr-row")!).map((el) => el.textContent)).toEqual(["Answer 2→", "Change the plan…", "Stop", "Approve and start Build"]);
        expect($$(".nr-row .btn-primary").map((el) => el.textContent)).toEqual(["Answer 2→"]);
        expect($(".nr-row .answer-btn")?.getAttribute("aria-label")).toBe("Answer 2: Reserve stock when an order is placed");
      });

      it("opens the full view with the question wizard on the first question, and sends no answer", async () => {
        const fake = await open(planItem(unsureSaid));
        await click($(".nr-row .answer-btn"));
        await wait(20);
        expect($(".drawer")).toBeNull();
        expect($(".expanded h1")?.textContent).toBe("Reserve stock when an order is placed");
        expect($(".ex-back")?.textContent).toBe("← Needs you");
        expect(fake.bridge.countUsage).toHaveBeenCalledWith("expand_view");
        expect(fake.command).not.toHaveBeenCalled();
        // The wizard stands in for the bar and the tabs.
        expect($(".wizard .wz-count")?.textContent).toBe("Question 1 of 2");
        expect($(".wz-title")?.textContent).toBe("Hold time");
        expect($(".ex-decision")).toBeNull();
        expect($('[role="tab"]')).toBeNull();
      });

      it("Later leaves Answer N on the bar, and the bar's button opens the wizard again", async () => {
        await open(planItem(unsureSaid));
        await click($(".nr-row .answer-btn"));
        await wait(20);
        await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
        // The full view stays open: Escape was the wizard's.
        expect($(".wizard")).toBeNull();
        expect($(".ex-decision .answer-btn")?.textContent).toBe("Answer 2→");
        // It does not pulse: the wizard already showed the question.
        expect($(".ex-decision .answer-btn")?.hasAttribute("data-ring")).toBe(false);
        await click($(".ex-decision .answer-btn"));
        expect($(".wz-count")?.textContent).toBe("Question 1 of 2");
      });

      it("answers too long for one note: the row says so and Approve waits", async () => {
        const fake = await open(planItem(unsureSaid));
        await click($(".nr-row .answer-btn"));
        await wait(20);
        const key = (target: Element | Document, name: string) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
        await key(document, "2");
        const field = $(".wz-else-input") as HTMLInputElement;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "w".repeat(2100));
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await key(field, "Enter");
        await key(document, "Escape");
        await key(document, "Escape");
        expect($(".expanded")).toBeNull();
        expect($$(".nr-row .needs-you-why").map((el) => el.textContent)).toContainEqual(expect.stringMatching(/^Your answers are \d+ characters too long to send\. Review answers$/));
        const approve = $$(".nr-row .btn").find((el) => el.textContent === "Approve and start Build") as HTMLButtonElement;
        expect(approve.disabled).toBe(true);
        await click(approve);
        expect(fake.command).not.toHaveBeenCalled();
      });

      it("the row says how many questions were left out, in the muted line style", async () => {
        await open(planItem({ ...said, asks: { questions: [], moreQuestions: 1 } }));
        const line = $$(".nr-row .needs-you-why").find((el) => el.textContent === "1 more question was left out");
        expect(line).toBeDefined();
        expect(line?.className).toBe("needs-you-why");
      });

      it("the answers outlive the full view: the row says they go with Approve, and its Approve sends them", async () => {
        const fake = await open(planItem(unsureSaid));
        await click($(".nr-row .answer-btn"));
        await wait(20);
        const key = (target: Element | Document, name: string) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
        await key(document, "2");
        const field = $(".wz-else-input") as HTMLInputElement;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "10 minutes");
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await key(field, "Enter");
        // Later, then Escape leaves the full view for the Needs you page.
        await key(document, "Escape");
        await key(document, "Escape");
        expect($(".expanded")).toBeNull();
        expect($$(".nr-row .needs-you-why").map((el) => el.textContent)).toContain("Your 1 answer goes with Approve. Review answers");
        await click($$(".nr-row .btn").find((el) => el.textContent === "Approve and start Build"));
        expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "resolve_decision", choice: "approve", note: expect.stringContaining("My answer: 10 minutes") }));
      });
    });

    it("shows the planner's answer to your note under the plan, before Approve, and only the answer of this step", async () => {
      const slot = (step: string, what: string) => ({ by: "planner", step, agentId: "architect", answer: { note: 1, kept: false, where: "src/reserve.ts:12", what, place: "found" } });
      const notes = [{ number: 1, text: "Release the stock on cancel.", givenAt: "Plan", source: "request_changes", answers: [slot("Plan", "the plan keeps the stock held")] }];
      await open(planItem(said, notes));
      const block = $(".nr-row .plan-card .rc-notes")!;
      expect(block.textContent).toContain("Architect says ✕ not kept · src/reserve.ts:12 · the plan keeps the stock held");
      expect(block.compareDocumentPosition($(".plan-card .choices")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The planner's slot of another step is no answer to this plan.
      await open(planItem(said, [{ ...notes[0]!, answers: [slot("Earlier plan", "from before")] }]));
      expect($(".rc-notes")).toBeNull();
      await open(planItem(said));
      expect($(".rc-notes")).toBeNull();
    });

    it("a plan whose agent wrote no lines keeps today's row with the preview, and says so in one grey line", async () => {
      await open(planItem({ ...said, plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 } }));
      expect(text(".plan-fallback")).toBe("Choices, reach and risks: not listed by Architect. Read the plan before you approve.");
      expect($(".nr-preview")).not.toBeNull();
      expect($(".plan-parts")).toBeNull();
      expect(choiceButtons($(".nr-row")!).map((el) => el.textContent)).toEqual(["Approve and start Build", "Change the plan…", "Stop"]);
    });

    it("an item recorded before the lines existed looks as it did: the preview and Read the plan, no grey line", async () => {
      await open(planItem({ ...said, plan: undefined }));
      expect($(".plan-fallback")).toBeNull();
      expect($(".plan-parts")).toBeNull();
      expect($(".nr-preview")).not.toBeNull();
      expect(text(".nr-read")).toBe("Read the plan");
    });
  });

  it("a plan approval row previews the first lines of the plan as text, and Read the plan opens the reader, which Esc closes with focus back on the button", async () => {
    const plan = {
      ...older,
      id: "item_1a2b3c4d-0097-4a1b-8c1d-000000000097",
      title: "Reserve stock when an order is placed",
      decision: {
        id: "decision_aaaaaaaa-0000-4000-8000-0000000000e1",
        kind: "plan_approval",
        stepIndex: 0,
        question: "Approve this step's result?",
        choices: [
          { id: "approve", label: "Approve" },
          { id: "request_changes", label: "Request changes" },
        ],
      },
      steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }, older.steps[1]!],
    } as unknown as ItemRecord;
    const text5 = "## Plan <b>now</b>\n\n- Add a table\n- Call it at checkout\n- Release it on cancel\n- Test it";
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...withoutWaiting, plan],
      reply: (q) =>
        q.type === "step_output" ? { ok: true, data: { attempt: 1, text: text5, truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === plan.id ? { ok: true, data: { item: plan } } : undefined,
    });
    await render(fake.bridge);
    await openPage();
    await wait(0);
    expect(text(".nr-preview")).toBe("Plan <b>now</b>\nAdd a table\nCall it at checkout");
    expect($$(".nr-row b")).toEqual([]);
    const read = $(".nr-read") as HTMLButtonElement;
    expect(read.textContent).toBe("Read the plan");
    expect(read.getAttribute("aria-label")).toBe("Read the plan: Reserve stock when an order is placed");
    expect($(".drawer")).toBeNull();
    await click(read);
    await wait(10);
    expect($(".drawer")).toBeNull();
    expect($(".expanded h1")?.textContent).toBe(plan.title);
    expect(text(".ex-back")).toBe("← Needs you");
    expect($('[role="tab"]')).toBeNull();
    expect($$('[aria-label="Reader"] .st-list li').map((el) => el.textContent)).toEqual(["Add a table", "Call it at checkout", "Release it on cancel", "Test it"]);
    // The question stays pinned, and answering works from it.
    await click($$(".ex-decision .choices .btn").find((el) => el.textContent === "Approve"));
    expect(fake.command).toHaveBeenCalledWith({ type: "resolve_decision", itemId: plan.id, decisionId: plan.decision!.id, choice: "approve" });

    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await wait(10);
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).toBeNull();
    expect(document.activeElement).toBe($(".nr-read"));
  });

  it("an item answered in the reader leaves no focus claim: its next question does not take focus from the composer", async () => {
    const plan = {
      ...older,
      id: "item_1a2b3c4d-0094-4a1b-8c1d-000000000094",
      title: "Reserve stock when an order is placed",
      decision: { id: "decision_aaaaaaaa-0000-4000-8000-0000000000e4", kind: "plan_approval", stepIndex: 0, question: "Approve this step's result?", choices: [{ id: "approve", label: "Approve" }] },
      steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }, older.steps[1]!],
    } as unknown as ItemRecord;
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...withoutWaiting, plan],
      reply: (q) =>
        q.type === "step_output" ? { ok: true, data: { attempt: 1, text: "## Plan\n\n- Add a table", truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === plan.id ? { ok: true, data: { item: plan } } : undefined,
    });
    await render(fake.bridge);
    await openPage();
    await wait(0);
    await click($(".nr-read"));
    await wait(10);
    // The answer is taken: the item runs on, then asks again.
    await fake.pushItem({ ...plan, state: "running", decision: undefined } as unknown as ItemRecord);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await wait(10);
    const composer = $(".np-text") as HTMLElement;
    composer.focus();
    expect(document.activeElement).toBe(composer);
    await fake.pushItem({ ...plan, decision: { ...plan.decision!, id: "decision_aaaaaaaa-0000-4000-8000-0000000000e5" } } as unknown as ItemRecord);
    await wait(10);
    expect($(".nr-read")).not.toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("a click on the title opens the full view, and Esc returns to the list", async () => {
    const plan = {
      ...older,
      id: "item_1a2b3c4d-0095-4a1b-8c1d-000000000095",
      title: "Reserve stock when an order is placed",
      decision: { id: "decision_aaaaaaaa-0000-4000-8000-0000000000e3", kind: "plan_approval", stepIndex: 0, question: "Approve this step's result?", choices: [{ id: "approve", label: "Approve" }] },
      steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }, older.steps[1]!],
    } as unknown as ItemRecord;
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...withoutWaiting, plan],
      reply: (q) =>
        q.type === "step_output" ? { ok: true, data: { attempt: 1, text: "## Plan\n\n- Add a table", truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === plan.id ? { ok: true, data: { item: plan } } : undefined,
    });
    await render(fake.bridge);
    await openPage();
    await wait(0);
    // The title opens the full view at once: no drawer, so no drawer to carry the Show full plan button.
    await click($(".nr-title"));
    await wait(10);
    expect($(".drawer")).toBeNull();
    expect($(".expanded h1")?.textContent).toBe(plan.title);
    expect($('[aria-label="Reader"]')).toBeNull();
    expect($('.expanded [role="tab"]')).not.toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await wait(10);
    expect($(".expanded")).toBeNull();
    expect($(".drawer")).toBeNull();
    expect($(".nr-title")?.textContent).toBe(plan.title);
  });

  describe("the full view opened from a card", () => {
    const planWaiting = {
      ...older,
      id: "item_1a2b3c4d-0097-4a1b-8c1d-000000000097",
      title: "Reserve stock when an order is placed",
      decision: { id: "decision_aaaaaaaa-0000-4000-8000-0000000000e6", kind: "plan_approval", stepIndex: 0, question: "Approve this step's result?", choices: [{ id: "approve", label: "Approve" }] },
      steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }, older.steps[1]!],
    } as unknown as ItemRecord;
    const open = async () => {
      const fake = fakeBridge(CONNECTED, {
        boardItems: [...withoutWaiting, planWaiting],
        reply: (q) =>
          q.type === "step_output" ? { ok: true, data: { attempt: 1, text: "## Plan\n\n- Add a table", truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === planWaiting.id ? { ok: true, data: { item: planWaiting } } : undefined,
      });
      await render(fake.bridge);
      await openPage();
      await wait(0);
      await click($(".nr-title"));
      await wait(10);
      return fake;
    };
    const escape = () => act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

    it("names where Esc leads, keeping the 'Close full view' words, and the title takes the focus back", async () => {
      await open();
      expect($(".ex-collapse")?.getAttribute("aria-label")).toBe("Close full view · back to Needs you");
      await escape();
      await wait(10);
      expect(document.activeElement).toBe($(".nr-title"));
    });

    it("an item answered in the view and asking again later does not take the focus", async () => {
      const fake = await open();
      // The answer is taken: the item runs on, then Esc leaves a list with no card of it.
      await fake.pushItem({ ...planWaiting, state: "running", decision: undefined } as unknown as ItemRecord);
      await escape();
      await wait(10);
      // The focus is on the page: that is the case where a kept request would claim it later.
      expect(document.activeElement).toBe(document.body);
      await fake.pushItem({ ...planWaiting, decision: { ...planWaiting.decision!, id: "decision_aaaaaaaa-0000-4000-8000-0000000000e7" } } as unknown as ItemRecord);
      await wait(10);
      expect($(".nr-title")).not.toBeNull();
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("All of this item in the reader opens the full view on its tabs, and Esc then returns to the list with the drawer on the item", async () => {
    const plan = {
      ...older,
      id: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096",
      title: "Reserve stock when an order is placed",
      decision: { id: "decision_aaaaaaaa-0000-4000-8000-0000000000e2", kind: "plan_approval", stepIndex: 0, question: "Approve this step's result?", choices: [{ id: "approve", label: "Approve" }] },
      steps: [{ ...older.steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [] }] }, older.steps[1]!],
    } as unknown as ItemRecord;
    const fake = fakeBridge(CONNECTED, {
      boardItems: [...withoutWaiting, plan],
      reply: (q) =>
        q.type === "step_output" ? { ok: true, data: { attempt: 1, text: "## Plan\n\n- Add a table", truncated: false } } : q.type === "item" && (q as { itemId?: string }).itemId === plan.id ? { ok: true, data: { item: plan } } : undefined,
    });
    await render(fake.bridge);
    await openPage();
    await wait(0);
    await click($(".nr-read"));
    await wait(10);
    await click($$("button").find((el) => el.textContent === "All of this item: Steps, Output, Log →"));
    await wait(10);
    expect($('[aria-label="Reader"]')).toBeNull();
    expect($('[role="tab"][aria-selected="true"]')?.textContent).toBe("Output");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await wait(10);
    expect($(".expanded")).toBeNull();
    expect($(".drawer h2")?.textContent).toBe(plan.title);
  });

  it("shows an item that waits without a question as text only, with no buttons", async () => {
    const bare = { ...ITEMS.needsYou, decision: undefined } as ItemRecord;
    await render(fakeBridge(CONNECTED, { boardItems: [bare] }).bridge);
    await openPage();
    expect(text(".nr-question")).toBe("This item waits for you, but the engine sent no question yet.");
    expect($(".choices")).toBeNull();
  });

  it("shows the exact text of a cloud summary as text", async () => {
    const summary = "Send <i>this</i> only";
    const item = { ...ITEMS.needsYou, decision: { ...DECISION, summaryText: summary } } as ItemRecord;
    await render(fakeBridge(CONNECTED, { boardItems: [item] }).bridge);
    await openPage();
    expect(text(".cloud-summary-text")).toBe(summary);
    expect($(".cloud-summary-text i")).toBeNull();
    expect(text(".cloud-summary-label")).toBe("Will be sentNothing has been sent yet");
  });

  it("shows an empty state, not a list, when nothing waits", async () => {
    await render(fakeBridge(CONNECTED, { boardItems: withoutWaiting }).bridge);
    await openPage();
    expect(text(".empty-state-title")).toBe("Nothing is waiting for you");
    expect($(".nr-list")).toBeNull();
  });

  it("does not claim all clear while the items are from a failed load", async () => {
    let failing = false;
    const fake = fakeBridge(CONNECTED, { boardItems: withoutWaiting, reply: (q) => (failing && q.type === "setup" ? { ok: false, error: { code: "timeout", message: "no answer" } } : undefined) });
    await render(fake.bridge);
    await openPage();
    expect($(".empty-state-title")).not.toBeNull();
    failing = true;
    await fake.setConnection({ status: "reconnecting" });
    await fake.setConnection({ status: "connected", engineId: "e-1" });
    await wait(40);
    expect($(".empty-state-title")).toBeNull();
    expect(text(".failure-title")).toBe("✕Could not refresh the list. It may be out of date");
    failing = false;
    await click($$("button").find((button) => button.textContent === "Retry"));
    expect($(".failure")).toBeNull();
    expect($(".empty-state-title")).not.toBeNull();
  });

  it("shows why the engine is not available instead of a list", async () => {
    const fake = fakeBridge({ status: "failed", reason: "no_node", logPath: "/tmp/engine.log", logTail: [] }, { boardItems: items });
    await render(fake.bridge);
    await openPage();
    expect($(".nr-list")).toBeNull();
    expect($(".empty-state-title")).toBeNull();
    expect($(".board .failure, .board .retry")).not.toBeNull();
    expect($(".summary")).toBeNull();
  });

  it("keeps New work working from the page, and returns to the board when it starts an item", async () => {
    const started = { ...ITEMS.queued, id: "item_1a2b3c4d-0098-4a1b-8c1d-000000000098", title: "Fix the retry loop", workflowId: "builtin/quick-change", repoIds: ["orders-api"] } as ItemRecord;
    const fake = fakeBridge(CONNECTED, {
      boardItems: items,
      reply: (q) => ((q as { itemId?: string }).itemId === started.id ? { ok: true, data: { item: started } } : undefined),
      commandReply: () => ({ ok: true, data: { itemId: started.id } }),
    });
    await render(fake.bridge);
    await openPage();
    await click($(".new-work"));
    expect($(".np-body")).not.toBeNull();
    const trigger = (label: string) => $$(".np-trigger").find((el) => el.querySelector(".np-trigger-label")?.textContent === label)!;
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change")));
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await act(async () => {
      const field = $(".np-text") as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Fix the retry loop");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click($(".np-start"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "start_item", workflowId: "builtin/quick-change", text: "Fix the retry loop" }));
    await wait(0);
    expect(text("main h1")).toBe("All work");
    expect($(".drawer h2")?.textContent).toBe("Fix the retry loop");
  });

  it("leaves the page when a sidebar view is chosen, and closes it when About opens", async () => {
    await render(fakeBridge(CONNECTED, { boardItems: items }).bridge);
    await openPage();
    await click($$(".sb-main").find((el) => el.textContent?.startsWith("Quick change")));
    expect(text("main h1")).toBe("Quick change");
    await openPage();
    await click(railButton(/^About/));
    expect(text("main h1")).toBe("About");
    expect(railButton(/^Needs you/).hasAttribute("aria-current")).toBe(false);
    await openPage();
    expect(text("main h1")).toBe("Needs you");
    expect($(".about")).toBeNull();
  });
});
