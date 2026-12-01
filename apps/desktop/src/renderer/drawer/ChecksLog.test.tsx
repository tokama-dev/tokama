// @vitest-environment happy-dom
import type { ItemRecord, LogLine, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenResult, TokamaBridge } from "../../shared/bridge.js";
import { setup as baseSetup, task } from "../testing/drawer.js";
import { resetOpenSections } from "../ui/Section.js";
import { ItemDrawer } from "./ItemDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Reply = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

const WORKFLOW = {
  id: "builtin/quick-fix",
  name: "Quick fix",
  kind: "task",
  connections: [],
  steps: [{ name: "Build", stage: "working", agentId: "local-builder", data: "none", checks: { from: "repo" } }],
  start: { needs: ["text", "repo"], askBeforeCloud: false },
  warnings: [],
};
const setup = { ...baseSetup, workflows: [...baseSetup.workflows, WORKFLOW] } as unknown as Setup;

/** A Quick fix whose Build failed its checks once and runs again. */
const built = {
  ...task,
  id: "item_1a2b3c4d-0020-4a1b-8c1d-000000000020",
  workflowId: "builtin/quick-fix",
  title: "Paginate the orders list",
  steps: [
    {
      name: "Build",
      stage: "working",
      state: "running",
      agentId: "local-builder",
      data: "none",
      runs: 2,
      maxAttempts: 3,
      attempts: [
        { attempt: 1, result: "failed", checks: [{ command: "pnpm test", passed: false, exitCode: 1 }, { command: "pnpm lint", passed: true, exitCode: 0 }] },
        { attempt: 2, checks: [] },
      ],
    },
  ],
} as unknown as ItemRecord;

/** A Plan, Build and Review item, the Build with three attempts, and the Review not run. */
const threeSteps = {
  ...task,
  id: "item_1a2b3c4d-0021-4a1b-8c1d-000000000021",
  workflowId: "builtin/quick-fix",
  title: "Export orders as CSV",
  state: "failed",
  steps: [
    { name: "Plan", stage: "working", state: "passed", agentId: "architect", data: "none", attempts: [{ attempt: 1, result: "passed", startedAt: 1_000, durationMs: 372_000, transcriptSaved: true, transcriptBytes: 22_528, checks: [] }] },
    {
      name: "Build",
      stage: "working",
      state: "failed",
      agentId: "local-builder",
      data: "none",
      attempts: [
        { attempt: 1, result: "failed", startedAt: 2_000, durationMs: 91_000, transcriptSaved: true, transcriptBytes: 14_336, checks: [{ command: "pnpm test", passed: false, exitCode: 1 }] },
        { attempt: 2, result: "failed", startedAt: 3_000, durationMs: 82_000, transcriptSaved: false, checks: [{ command: "pnpm test", passed: false, exitCode: 1 }] },
        { attempt: 3, result: "failed", startedAt: 4_000, durationMs: 79_000, transcriptSaved: true, transcriptBytes: 12_288, checks: [{ command: "pnpm test", passed: false, exitCode: 1 }] },
      ],
    },
    { name: "Review", stage: "review", state: "pending", agentId: "reviewer", data: "none" },
  ],
} as unknown as ItemRecord;

const FAIL_OUTPUT = ' FAIL  src/orders/list.test.ts\n<script>alert(1)</script>\n2 failing · 416 passed';
const CHECKS: Record<number, unknown> = {
  1: {
    attempt: 1,
    checks: [
      { command: "pnpm test", state: "failed", exitCode: 1, durationMs: 112_000, summary: "2 failing · 416 passed", output: { text: FAIL_OUTPUT, truncated: true, cutLines: 0, totalBytes: 98_304, totalLines: 1312 } },
      { command: "pnpm lint", state: "passed", exitCode: 0, durationMs: null, summary: "No problems found.", output: { text: "> eslint .\n\nNo problems found.", truncated: false, cutLines: 0, totalBytes: 30, totalLines: 3 } },
    ],
  },
  2: {
    attempt: 2,
    checks: [
      { command: "pnpm test", state: "waiting", exitCode: null, durationMs: null, summary: "", output: null },
      { command: "pnpm lint", state: "waiting", exitCode: null, durationMs: null, summary: "", output: null },
    ],
  },
};

function fakeBridge(items: ItemRecord[], replies: { checks?: Record<number, unknown>; lines?: Record<number, LogLine[]> } = {}, open: () => Promise<OpenResult> = async () => ({ ok: true })) {
  const query = vi.fn(async (q: { type: string; itemId?: string; attempt?: number }): Promise<Reply> => {
    if (q.type === "item") {
      const item = items.find((candidate) => candidate.id === q.itemId);
      return item ? { ok: true, data: { item } } : { ok: false, error: { code: "not_found", message: "gone" } };
    }
    if (q.type === "attempt_lines") {
      const lines = replies.lines?.[q.attempt ?? 0] ?? [];
      return { ok: true, data: { attempt: q.attempt, lines, last: lines.at(-1)?.seq ?? 0 } };
    }
    const data = q.type === "attempt_checks" ? (replies.checks ?? CHECKS)[q.attempt ?? 0] : undefined;
    if (data !== undefined) return { ok: true, data };
    return { ok: false, error: { code: "not_found", message: `nothing for ${q.type}` } };
  });
  const openAttemptFile = vi.fn(open);
  const bridge = {
    query,
    command: vi.fn(),
    openAttemptFile,
    onEvent: vi.fn(() => () => undefined),
    onConnection: vi.fn(() => () => undefined),
  } as unknown as TokamaBridge;
  return { bridge, query, openAttemptFile };
}

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  resetOpenSections();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent ?? "";
const click = (element: Element | undefined) => act(async () => (element as HTMLElement).click());
const tab = (name: string) => $$('[role="tab"]').find((el) => el.textContent === name);
const asked = (query: { mock: { calls: unknown[][] } }, type: string) => query.mock.calls.map(([q]) => q as { type: string; attempt?: number }).filter((q) => q.type === type);

async function open(bridge: TokamaBridge, item: ItemRecord, name: string, options: { full?: boolean; setupData?: Setup } = {}) {
  const expanded = options.full === true ? { back: "All work", wide: true, onCollapse: vi.fn(), onShowAll: vi.fn() } : undefined;
  await act(async () => root.render(<ItemDrawer bridge={bridge} itemId={item.id} setup={options.setupData ?? setup} onClose={vi.fn()} expanded={expanded} />));
  await click(tab(name));
}

/** The folded lines of a tab (not the ones inside them): their button or plain line. */
const lines = (scope: string) => $$(`${scope} > .sec-wrap > .sec-list > .sec > .sec-h > .sec-head`);
const summary = (line: Element) => line.closest(".sec")?.querySelector(":scope > .sec-sum")?.textContent;
const stateOf = (line: Element) => line.querySelector(".sec-state")?.textContent;

describe("Checks tab", () => {
  it("folds each attempt to a line, oldest first; the newest opens, its commands waiting as plain lines, and only it is asked for", async () => {
    const { bridge, query } = fakeBridge([built]);
    await open(bridge, built, "Checks");
    const attempts = lines(".ck");
    expect(attempts.map((line) => [line.querySelector(".sec-name")?.textContent, stateOf(line), line.getAttribute("aria-expanded")])).toEqual([
      ["Attempt 1", "✕failed · 1 of 2 check commands failed", "false"],
      ["Attempt 2 · fresh session", "●running", "true"],
    ]);
    expect(asked(query, "attempt_checks").map((q) => q.attempt)).toEqual([2]);
    const rows = $$(".ck-check");
    expect(rows.map((row) => [row.getAttribute("data-state"), row.querySelector(".sec-name")?.textContent, stateOf(row), row.querySelector(".sec-head")?.tagName, summary(row.querySelector(".sec-head")!)])).toEqual([
      ["waiting", "$ pnpm test", "○waiting", "DIV", "runs when Build ends"],
      ["waiting", "$ pnpm lint", "○waiting", "DIV", "runs when Build ends"],
    ]);
  });

  it("opens an attempt on its line: a failed command opens with its output, a passed one starts folded", async () => {
    const { bridge, query } = fakeBridge([built]);
    await open(bridge, built, "Checks");
    await click(lines(".ck")[0]);
    expect(asked(query, "attempt_checks").map((q) => q.attempt)).toEqual([2, 1]);
    const rows = $$(".ck-check").filter((row) => row.closest(".sec")?.querySelector(".sec-name")?.textContent === "Attempt 1" || row.getAttribute("data-state") !== "waiting");
    expect(rows.map((row) => [row.getAttribute("data-state"), row.querySelector(".sec-name")?.textContent, stateOf(row), row.querySelector(".sec-facts")?.textContent, row.querySelector(".sec-head")?.getAttribute("aria-expanded")])).toEqual([
      ["failed", "$ pnpm test", "✕failed", "exit 1 · 1 m 52 s", "true"],
      ["passed", "$ pnpm lint", "✓passed", "exit 0", "false"],
    ]);
    // The passed command's summary shows under its folded line.
    expect(summary($$(".ck-check[data-state='passed'] .sec-head")[0]!)).toBe("No problems found.");
  });

  it("shows the output as text only, with the cap note and Open the file for the rest", async () => {
    const { bridge, openAttemptFile } = fakeBridge([built], {}, async () => ({ ok: false, message: "Tokama does not open check-1.log: it is a link." }));
    await open(bridge, built, "Checks");
    await click(lines(".ck")[0]);
    const failed = $(".ck-check[data-state='failed']")!;
    expect(failed.querySelector(".ck-lines")?.textContent).toBe(FAIL_OUTPUT);
    expect(container.querySelector("script")).toBeNull();
    expect(failed.querySelector(".ck-cap")?.textContent).toBe("Last 3 of 1,312 lines · 96 KB");
    // The passed check is folded: its complete output has no cap note and no button.
    expect($(".ck-check[data-state='passed'] .open-file")).toBeNull();
    await click(failed.querySelector(".open-file")!);
    expect(openAttemptFile).toHaveBeenCalledWith({ itemId: built.id, stepIndex: 0, attempt: 1, file: 1 });
    expect(failed.querySelector(".open-file-problem")?.textContent).toBe("!Could not open it: Tokama does not open check-1.log: it is a link.");
  });

  it("makes an attempt that ran no checks a line with no arrow that names the commands and says why", async () => {
    const stopped = { ...built, steps: [{ ...built.steps[0]!, state: "failed", attempts: [{ attempt: 1, result: "run_failed", detail: "The check could not run. `pnpm test` was refused by the command policy.", checks: [] }] }] } as unknown as ItemRecord;
    const { bridge, query } = fakeBridge([stopped]);
    await open(bridge, stopped, "Checks");
    const [line] = lines(".ck");
    expect(line?.tagName).toBe("DIV");
    expect(line?.querySelector(".sec-name")?.textContent).toBe("Attempt 1");
    expect(stateOf(line!)).toBe("!run failed");
    expect(line?.querySelector(".sec-facts")?.textContent).toBe("pnpm test");
    expect(summary(line!)).toBe("The check could not run. `pnpm test` was refused by the command policy.");
    expect(asked(query, "attempt_checks")).toEqual([]);
  });

  it("links the sandbox help page in the reason an attempt did not run", async () => {
    const page = "https://tokama.dev/docs/linux-sandbox";
    const detail = `Claude Code could not start its sandbox: x. How to allow it: ${page} Then check again.`;
    const stopped = { ...built, steps: [{ ...built.steps[0]!, state: "failed", attempts: [{ attempt: 1, result: "run_failed", detail, checks: [] }] }] } as unknown as ItemRecord;
    const { bridge } = fakeBridge([stopped]);
    await open(bridge, stopped, "Checks");
    expect([...lines(".ck")[0]!.closest(".sec")!.querySelectorAll(":scope > .sec-sum a")].map((a) => a.getAttribute("href"))).toEqual([page]);
  });

  it("says when a command did not run or its output was not saved", async () => {
    const refused = { ...built, steps: [{ ...built.steps[0]!, state: "failed", attempts: [{ attempt: 1, result: "run_failed", detail: "The check could not run. `pnpm lint` was refused by the command policy.", checks: [{ command: "pnpm test", passed: true, exitCode: 0 }] }] }] } as unknown as ItemRecord;
    const withRow = fakeBridge([refused], {
      checks: { 1: { attempt: 1, checks: [{ command: "pnpm test", state: "passed", exitCode: 0, durationMs: 1000, summary: "", output: null }, { command: "pnpm lint", state: "not_run", exitCode: null, durationMs: null, summary: "The check could not run. `pnpm lint` was refused by the command policy.", output: null }] } },
    });
    await open(withRow.bridge, refused, "Checks");
    const notRun = $(".ck-check[data-state='not_run']")!;
    expect([stateOf(notRun), notRun.querySelector(".sec-facts")?.textContent, summary(notRun.querySelector(".sec-head")!)]).toEqual(["!did not run", undefined, "The check could not run. `pnpm lint` was refused by the command policy."]);

    const lost = fakeBridge([built], { checks: { ...CHECKS, 1: { attempt: 1, checks: [{ command: "pnpm test", state: "failed", exitCode: 1, durationMs: null, summary: "", output: null }] } } });
    await open(lost.bridge, built, "Checks");
    await click(lines(".ck")[0]);
    expect(text(".ck-out-none")).toBe("The output of this check was not saved.");
  });

  it("opens a failed command by itself when it turns failed, until the engineer chooses", async () => {
    const running = { ...built, steps: [{ ...built.steps[0]!, attempts: [{ attempt: 1, checks: [] }] }] } as unknown as ItemRecord;
    const asRunning = { attempt: 1, checks: [{ command: "pnpm test", state: "running", exitCode: null, durationMs: null, summary: "", output: { text: "…", truncated: false, cutLines: 0, totalBytes: 1, totalLines: 1 } }] };
    const asFailed = { attempt: 1, checks: [{ command: "pnpm test", state: "failed", exitCode: 1, durationMs: 5000, summary: "1 failing", output: { text: "1 failing", truncated: false, cutLines: 0, totalBytes: 9, totalLines: 1 } }] };
    vi.useFakeTimers();
    let now: unknown = asRunning;
    const { bridge } = fakeBridge([running], { checks: new Proxy({}, { get: () => now }) as Record<number, unknown> });
    await open(bridge, running, "Checks");
    expect($(".ck-check .sec-head")?.getAttribute("aria-expanded")).toBe("false");
    now = asFailed;
    await act(async () => vi.advanceTimersByTime(2000));
    expect($(".ck-check .sec-head")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("has an empty text before any attempt, and says so when no step runs checks", async () => {
    const fresh = { ...built, steps: [{ ...built.steps[0]!, state: "pending", attempts: undefined }] } as unknown as ItemRecord;
    const { bridge } = fakeBridge([fresh]);
    await open(bridge, fresh, "Checks");
    expect(text('[role="tabpanel"]')).toBe("No attempts yet. Tokama runs the checks after each Build attempt.");
    const noChecks = { ...setup, workflows: [...baseSetup.workflows, { ...WORKFLOW, steps: [{ ...WORKFLOW.steps[0], checks: undefined }] }] } as unknown as Setup;
    await open(bridge, fresh, "Checks", { setupData: noChecks });
    expect(text('[role="tabpanel"]')).toBe("This item's steps run no checks.");
  });

  it("opens every attempt that has checks with Expand all and closes them with Collapse all; each is disabled when it would do nothing", async () => {
    const { bridge } = fakeBridge([built]);
    await open(bridge, built, "Checks");
    const bar = () => $$(".ck .sec-bar .btn") as HTMLButtonElement[];
    expect($(".ck .sec-bar span")?.textContent).toBe("2 attempts");
    expect(bar().map((b) => [b.textContent, b.disabled])).toEqual([["Expand all", false], ["Collapse all", false]]);
    await click(bar()[0]);
    expect(lines(".ck").map((line) => line.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
    expect(bar()[0]!.disabled).toBe(true);
    await click(bar()[1]);
    expect(lines(".ck").map((line) => line.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    expect(bar().map((b) => b.disabled)).toEqual([false, true]);
  });

  it("keeps what was opened when the tab is left and came back to", async () => {
    const { bridge } = fakeBridge([built]);
    await open(bridge, built, "Checks");
    await click(lines(".ck")[1]);
    expect(lines(".ck").map((line) => line.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    await click(tab("Steps"));
    await click(tab("Checks"));
    expect(lines(".ck").map((line) => line.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
  });

  it("marks the full view", async () => {
    const { bridge } = fakeBridge([built]);
    await open(bridge, built, "Checks", { full: true });
    expect($(".ck")?.getAttribute("data-full")).toBe("true");
  });
});

/** The Build of `threeSteps` with what Tokama stopped on its last attempt: the agent's call, the setup and a check. */
const stoppedItem = {
  ...threeSteps,
  id: "item_1a2b3c4d-0022-4a1b-8c1d-000000000022",
  steps: threeSteps.steps.map((step) =>
    step.name !== "Build"
      ? step
      : {
          ...step,
          attempts: step.attempts!.map((attempt) =>
            attempt.attempt !== 3
              ? attempt
              : {
                  ...attempt,
                  stopped: [
                    { during: "agent", count: 2, names: ["java", "node"], at: 5_000 },
                    { during: "setup", command: "pnpm install", count: 1, names: ["esbuild"], at: 6_000 },
                    { during: "check", command: "pnpm test", count: 3, names: ["node", "java", "chrome", "a", "b"], at: 7_000 },
                  ],
                },
          ),
        },
  ),
} as unknown as ItemRecord;

const STOPPED_CHECKS: Record<number, unknown> = {
  3: {
    attempt: 3,
    setup: { command: "pnpm install", state: "passed", exitCode: 0, durationMs: 9_000, summary: "Done", output: null, stopped: { count: 1, names: ["esbuild"] } },
    checks: [
      { command: "pnpm test", state: "failed", exitCode: 1, durationMs: 112_000, summary: "2 failing", output: null, stopped: { count: 3, names: ["node", "java", "chrome", "a", "b"] } },
      { command: "pnpm lint", state: "passed", exitCode: 0, durationMs: 4_000, summary: "No problems found.", output: null },
    ],
  },
};

describe("the extra environment variables a step's agent got", () => {
  it("Steps tab: one grey line under the step, with names only", async () => {
    const withEnv = {
      ...stoppedItem,
      steps: stoppedItem.steps.map((step) => (step.name === "Build" ? { ...step, attempts: step.attempts!.map((attempt) => ({ ...attempt, passedEnv: ["AZURE_CONFIG_DIR", "KUBECONFIG"] })) } : step)),
    } as unknown as ItemRecord;
    await open(fakeBridge([withEnv]).bridge, withEnv, "Steps");
    expect($$(".step-env").map((line) => line.textContent)).toEqual(["Agent got these extra environment variables: AZURE_CONFIG_DIR, KUBECONFIG"]);
    expect($$(".step").map((step) => step.querySelector(".step-env") !== null)).toEqual([false, true, false]);
  });

  it("Steps tab: no line when the agent got none", async () => {
    await open(fakeBridge([stoppedItem]).bridge, stoppedItem, "Steps");
    expect($(".step-env")).toBeNull();
  });
});

describe("what Tokama stopped that a step left running", () => {
  const fire = (target: Element, type: string) => act(() => void target.dispatchEvent(new Event(type, { bubbles: true })));

  it("Steps tab: one grey line under the step, from its latest attempt with the agent's call, setup and checks together", async () => {
    await open(fakeBridge([stoppedItem]).bridge, stoppedItem, "Steps");
    expect($$(".step-stopped").map((line) => line.textContent)).toEqual(["Stopped 6 processes this step left running (java, node, esbuild and 3 more)"]);
    // Under the Build step only: Plan and Review left nothing.
    expect($$(".step").map((step) => step.querySelector(".step-stopped") !== null)).toEqual([false, true, false]);
  });

  it("Steps tab: no line when nothing was stopped, and none from an earlier attempt", async () => {
    await open(fakeBridge([threeSteps]).bridge, threeSteps, "Steps");
    expect($(".step-stopped")).toBeNull();
    const earlier = {
      ...stoppedItem,
      steps: stoppedItem.steps.map((step) => (step.name === "Build" ? { ...step, attempts: [{ ...step.attempts![2]!, attempt: 3 }, { attempt: 4, result: "failed", checks: [] }] } : step)),
    } as unknown as ItemRecord;
    await open(fakeBridge([earlier]).bridge, earlier, "Steps");
    expect($(".step-stopped")).toBeNull();
  });

  it("Checks tab: under the setup and the check that left them, saying this command; the others have none", async () => {
    await open(fakeBridge([stoppedItem], { checks: STOPPED_CHECKS }).bridge, stoppedItem, "Checks");
    const rows = $$(".ck-check").map((row) => [row.querySelector(".sec-name")?.textContent, row.querySelector(".ck-stopped > span")?.textContent]);
    expect(rows).toEqual([
      ["$ pnpm install", "Stopped 1 process this command left running (esbuild)"],
      ["$ pnpm test", "Stopped 3 processes this command left running (node, java, chrome and 2 more)"],
      ["$ pnpm lint", undefined],
    ]);
  });

  it("Checks tab: the command's button is described by the stopped line, so it is read once with the row", async () => {
    await open(fakeBridge([stoppedItem], { checks: STOPPED_CHECKS }).bridge, stoppedItem, "Checks");
    const [install, test, lint] = $$(".ck-check").map((row) => row.querySelector("button.sec-head"));
    for (const head of [install, test]) {
      const id = head?.getAttribute("aria-describedby");
      expect(id).toBeTruthy();
      expect(document.getElementById(id!)?.textContent).toMatch(/^Stopped \d+ process(es)? this command left running/);
    }
    expect(install?.getAttribute("aria-describedby")).not.toBe(test?.getAttribute("aria-describedby"));
    expect(lint?.hasAttribute("aria-describedby")).toBe(false);
  });

  it("Checks tab: Why? opens the rule on keyboard focus, on a click until Escape, and its words are the final ones", async () => {
    await open(fakeBridge([stoppedItem], { checks: STOPPED_CHECKS }).bridge, stoppedItem, "Checks");
    const why = $$(".ck-stopped button")[1]!;
    expect(why.textContent).toBe("Why?");
    expect($('[role="tooltip"]')).toBeNull();
    fire(why, "focusin");
    expect(text('[role="tooltip"]')).toBe("A setup or check command ends with everything it started. A build daemon it started is stopped too, also when your own terminal was using it. Start a service you want to keep outside Tokama.");
    expect(why.getAttribute("aria-describedby")).toBe($('[role="tooltip"]')?.id);
    fire(why, "focusout");
    // A click pins it; Escape closes it.
    await click(why);
    expect(why.getAttribute("aria-expanded")).toBe("true");
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect($('[role="tooltip"]')).toBeNull();
  });

  it("Checks tab: the line sits inside its row's section, so it is read with the row", async () => {
    await open(fakeBridge([stoppedItem], { checks: STOPPED_CHECKS }).bridge, stoppedItem, "Checks");
    expect($$(".ck-check")[1]!.querySelector(":scope > .sec > .ck-stopped")).not.toBeNull();
  });
});

const SHOWN_NOTE = "[One line here is 9.2 MB long, more than Tokama shows. Its last 2,000 characters follow. Open the file for all of it.]";
const CUT_OUTPUT = `RUN v2.1.4\n${SHOWN_NOTE}\n…"numFailedTests":1,"success":false}\n<b>ELIFECYCLE</b> Test failed.\n[One line here is big]`;
const CUT_CHECKS: Record<number, unknown> = {
  1: {
    attempt: 1,
    checks: [{ command: "pnpm test", state: "failed", exitCode: 1, durationMs: 72_000, summary: "Test failed.", output: { text: CUT_OUTPUT, truncated: true, cutLines: 1, totalBytes: 9_646_899, totalLines: 5 } }],
  },
};

describe("Log tab in the drawer", () => {
  const CHECK_LINE: LogLine = { seq: 1, at: 1_760_000_000_000, by: "tokama", kind: "error", text: "Check failed · pnpm test · exit 1", ref: { tab: "checks", attempt: 1, n: 1 } };

  it("is called Log · live while the picked step runs, and Log once nothing does", async () => {
    await open(fakeBridge([built], { lines: { 2: [CHECK_LINE] } }).bridge, built, "Log · live");
    expect($$('[role="tab"]').map((el) => el.textContent)).toEqual(["Steps", "Output", "Checks", "Log · live"]);
    expect(tab("Log · live")?.getAttribute("aria-selected")).toBe("true");
    await open(fakeBridge([threeSteps]).bridge, threeSteps, "Log");
    expect($$('[role="tab"]').map((el) => el.textContent)).toEqual(["Steps", "Output", "Checks", "Log"]);
  });

  it("leads from a check line to the Checks tab, with that attempt open", async () => {
    await open(fakeBridge([built], { lines: { 2: [CHECK_LINE] } }).bridge, built, "Log · live");
    await click($$(".term-link button").find((el) => el.textContent === "Checks →"));
    expect(tab("Checks")?.getAttribute("aria-selected")).toBe("true");
    // Opened on its own the tab has only the newest attempt open; the link opened attempt 1 as well.
    expect(lines(".ck").map((line) => line.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
  });
});

describe("a line of output that was cut", () => {
  it("Checks tab: the head counts the cut line; a bracket line of Tokama is muted, any other stays plain, and all of it is text", async () => {
    const item = { ...built, steps: [{ ...built.steps[0]!, attempts: [{ ...built.steps[0]!.attempts![0]!, result: "failed" }] }] } as unknown as ItemRecord;
    // The only attempt is the newest, so it starts open.
    await open(fakeBridge([item], { checks: CUT_CHECKS }).bridge, item, "Checks");
    const failed = $(".ck-check[data-state='failed']")!;
    expect(failed.querySelector(".ck-cap")?.textContent).toBe("Last 4 of 5 lines · 9.2 MB · 1 line cut");
    const pre = failed.querySelector(".ck-lines")!;
    expect(pre.textContent).toBe(CUT_OUTPUT);
    expect([...pre.querySelectorAll(".out-note")].map((line) => line.textContent)).toEqual([SHOWN_NOTE]);
    expect(pre.querySelector("b")).toBeNull();
  });

  it("Checks tab: no count in the head when no line was cut", async () => {
    await open(fakeBridge([built]).bridge, built, "Checks");
    await click(lines(".ck")[0]);
    expect($(".ck-check[data-state='failed'] .ck-cap")?.textContent).toBe("Last 3 of 1,312 lines · 96 KB");
    expect($(".out-note")).toBeNull();
  });
});
