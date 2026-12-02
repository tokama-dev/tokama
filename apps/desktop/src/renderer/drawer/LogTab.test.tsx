// @vitest-environment happy-dom
import type { ItemRecord, LogLine } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { setup, task } from "../testing/drawer.js";
import { LogTab, type LogTabProps } from "./LogTab.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 1_760_000_000_000;
const ITEM_ID = "item_1a2b3c4d-0030-4a1b-8c1d-000000000030";

/** An agent line (its words, a file) or a Tokama line, `n` seconds into the second attempt. */
const line = (seq: number, kind: LogLine["kind"], text: string, extra: Partial<LogLine> = {}): LogLine => ({
  seq,
  at: BASE + 100_000 + seq * 1000,
  by: kind === "event" ? "tokama" : "agent",
  kind,
  text,
  ...extra,
});

const SAY = "<img src=x onerror=alert(1)> **bold** [a link](https://example.test/x) <script>alert(2)</script> \u001b[31mred\u001b[0m";

/** The first attempt ended with a failed check; the second runs. */
const FIRST: LogLine[] = [
  line(1, "event", "Attempt 1 started"),
  line(2, "run", "pnpm test"),
  line(3, "error", "FAIL src/orders/list.test.ts\nFAIL a\nFAIL b\nFAIL c\nFAIL d", { of: 2, exitCode: 1, durationMs: 6100 }),
  line(4, "error", "Check failed · pnpm test · exit 1", { by: "tokama", ref: { tab: "checks", attempt: 1, n: 1 } }),
];
const SECOND: LogLine[] = [
  line(1, "event", "Attempt 2 started"),
  line(2, "say", SAY),
  line(3, "run", "pnpm test"),
  line(4, "edit", "src/orders/list.ts", { ref: { tab: "diff", path: "src/orders/list.ts" } }),
  line(5, "read", "src/orders/list.test.ts"),
  line(6, "event", "Checks failed: pnpm test", { ref: { tab: "checks", attempt: 1, n: 1 } }),
  line(7, "ask", "Keep the old cursor name?", { ref: { tab: "needs_you" } }),
];

const step = (name: string, attempts: unknown[], extra: Record<string, unknown> = {}) => ({ name, stage: "working", state: "running", agentId: "local-builder", data: "none", attempts, ...extra });
const ENDED = { attempt: 1, result: "failed", startedAt: BASE, endedAt: BASE + 60_000, durationMs: 60_000, checks: [], ran: { commands: 2, files: 1, questions: 0, errors: 1 } };
const RUNNING = { attempt: 2, startedAt: BASE + 100_000, checks: [] };

const item = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ ...task, id: ITEM_ID, steps, ...extra }) as unknown as ItemRecord;
const running = item([step("Build", [ENDED, RUNNING])]);
const finished = item([step("Build", [{ ...ENDED, result: "passed", ran: { commands: 21, files: 5, questions: 1, errors: 2 } }], { state: "passed" })], { state: "done" });

type Table = Record<number, LogLine[]>;

function fakeBridge(table: Table, fail?: string) {
  const handlers = new Set<(message: { event: unknown }) => void>();
  const query = vi.fn(async (q: { type: string; attempt?: number; after?: number; stepIndex?: number }) => {
    if (fail !== undefined) return { ok: false, error: { code: "failed", message: fail } };
    const all = table[q.attempt ?? 0] ?? [];
    return { ok: true, data: { attempt: q.attempt, lines: all.filter((entry) => entry.seq > (q.after ?? 0)), last: all.at(-1)?.seq ?? 0 } };
  });
  const bridge = {
    query,
    command: vi.fn(),
    openAttemptFile: vi.fn(async () => ({ ok: true })),
    onEvent: vi.fn((handler: (message: { event: unknown }) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    onConnection: vi.fn(() => () => undefined),
  } as unknown as TokamaBridge;
  const notice = (attempt: number, last: number, stepIndex = 0) => act(async () => void handlers.forEach((handler) => handler({ event: { type: "attempt_lines", itemId: ITEM_ID, stepIndex, attempt, last } })));
  return { bridge, query, notice };
}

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
const text = (selector: string) => $(selector)?.textContent ?? "";
const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());
const buttonIn = (selector: string, start: string) => $$(`${selector} button`).find((el) => el.textContent?.startsWith(start));
const words = () => $$(".term-word").map((el) => el.textContent);

function props(over: Partial<LogTabProps> = {}) {
  const spies = { onShowDiff: vi.fn(), onShowChecks: vi.fn(), onShowNeedsYou: vi.fn(), onLive: vi.fn() };
  return { spies, all: { setup, full: false, canShowDiff: true, ...spies, ...over } };
}

async function show(bridge: TokamaBridge, record: ItemRecord, over: Partial<LogTabProps> = {}) {
  const { spies, all } = props(over);
  await act(async () => root.render(<LogTab bridge={bridge} item={record} {...all} />));
  return spies;
}

describe("Log tab: the lines", () => {
  it("draws each kind with its word, the attempts oldest first, and a command that has not ended with its time so far", async () => {
    await show(fakeBridge({ 1: FIRST, 2: SECOND }).bridge, running);
    expect(words()).toEqual(["tokama", "$ run", "✕ error", "✕ error", "tokama", "says", "$ run", "± edit", "read", "tokama", "? asks"]);
    // A command's output goes on from its line and has no time of its own.
    expect($$(".term-time").map((el) => el.textContent).filter((time) => time !== "")).toEqual(Array(10).fill(expect.stringMatching(/^\d\d:\d\d:\d\d$/)));
    expect($$(".term-row").map((el) => el.getAttribute("data-tone"))).toEqual(["event", "run", "error", "error", "event", "say", "run", "edit", "read", "event", "ask"]);
    // The first attempt's command ended; the second attempt's runs.
    expect($$(".term-running").map((el) => el.textContent)).toEqual([expect.stringMatching(/^running /)]);
    expect($$(".term-cursor")).toHaveLength(1);
  });

  it("shows how a command ended, with the first lines of its output and the rest folded", async () => {
    await show(fakeBridge({ 1: FIRST, 2: SECOND }).bridge, running);
    const failed = $$(".term-row").find((row) => row.getAttribute("data-tone") === "error")!;
    expect(failed.querySelector(".term-text")?.textContent).toMatch(/^FAIL src\/orders\/list\.test\.ts\nFAIL a\nFAIL b/);
    expect(failed.querySelector(".term-text")?.textContent).not.toContain("FAIL c");
    expect(failed.querySelector(".term-note")?.textContent).toBe("exit 1 · 6.1 s · 2 more lines ▾");
    await click(failed.querySelector(".term-fold"));
    const open = $$(".term-row").find((row) => row.getAttribute("data-tone") === "error")!;
    expect(open.querySelector(".term-text")?.textContent).toContain("FAIL d");
    expect(open.querySelector(".term-fold")?.textContent).toBe("fewer lines ▴");
  });

  it("says how many lines of an output are not kept at all, once the rest is open", async () => {
    const long = [line(1, "run", "pnpm test"), line(2, "run_end", "a\nb\nc\nd", { of: 1, exitCode: 0, durationMs: 2000, more: 30 })];
    await show(fakeBridge({ 2: long }).bridge, item([step("Build", [RUNNING])]));
    expect(text(".term-note")).toBe("✓exit 0 · 2.0 s · 31 more lines ▾");
    await click($(".term-fold"));
    expect(text(".term-note")).toBe("✓exit 0 · 2.0 s · fewer lines ▴ · 30 more lines are not kept in the log");
  });

  it("draws agent text as plain text: no element, no link, no markup made from it, and the escape characters stay as they came", async () => {
    await show(fakeBridge({ 1: FIRST, 2: SECOND }).bridge, running);
    const said = $$(".term-row").find((row) => row.getAttribute("data-tone") === "say")!.querySelector(".term-text")!;
    expect(said.textContent).toBe(SAY);
    expect(said.children).toHaveLength(0);
    expect(container.querySelector("script, img, strong, em, b")).toBeNull();
    // Links in the log are Tokama's own buttons, never an anchor.
    expect($$("a")).toEqual([]);
  });

  it("draws the words of any kind as text, also in a command, a file name and an output", async () => {
    const hostile = "<a href=\"https://example.test\">x</a>";
    const lines = [line(1, "run", `echo ${hostile}`), line(2, "run_end", hostile, { of: 1, exitCode: 0 }), line(3, "edit", hostile), line(4, "event", hostile)];
    await show(fakeBridge({ 2: lines }).bridge, item([step("Build", [RUNNING])]));
    expect($$(".term-text").map((el) => el.textContent)).toEqual([`echo ${hostile}`, `${hostile}✓exit 0`, hostile, hostile]);
    expect($$("a")).toEqual([]);
  });
});

describe("Log tab: links", () => {
  it("leads from a file to the Diff at that file, and from a check line to the Checks of its attempt", async () => {
    const { onShowDiff, onShowChecks } = await show(fakeBridge({ 1: FIRST, 2: SECOND }).bridge, running);
    const diff = buttonIn(".term-link", "Diff →")!;
    expect(diff.textContent).toBe("Diff → at src/orders/list.ts");
    await click(diff);
    expect(onShowDiff).toHaveBeenCalledWith("src/orders/list.ts", undefined);
    // The failed command of attempt 1 and the check line of attempt 2 both lead to the Checks of attempt 1.
    const checks = $$(".term-link button").filter((el) => el.textContent === "Checks →");
    expect(checks).toHaveLength(2);
    await click(checks[1]);
    expect(onShowChecks).toHaveBeenCalledWith({ stepIndex: 0, attempt: 1 });
  });

  it("has no Diff link when the item has no Diff tab", async () => {
    await show(fakeBridge({ 2: SECOND }).bridge, running, { canShowDiff: false });
    expect(buttonIn(".term-link", "Diff →")).toBeUndefined();
  });

  it("leads from a question to its card only while the question waits for an answer", async () => {
    const quiet = await show(fakeBridge({ 2: SECOND }).bridge, running);
    expect(buttonIn(".term-link", "Needs you →")).toBeUndefined();
    expect(quiet.onShowNeedsYou).not.toHaveBeenCalled();
    const waiting = item([step("Build", [RUNNING])], { state: "needs_you", decision: { id: "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b6c", stepIndex: 0, question: "Keep the old cursor name?", why: "", choices: [] } });
    const spies = await show(fakeBridge({ 2: SECOND }).bridge, waiting);
    await click(buttonIn(".term-link", "Needs you →"));
    expect(spies.onShowNeedsYou).toHaveBeenCalledTimes(1);
  });
});

describe("Log tab: following a running step", () => {
  it("follows by default and says it is live; the tab is told the step runs", async () => {
    const { bridge } = fakeBridge({ 1: FIRST, 2: SECOND });
    const spies = await show(bridge, running);
    expect($$(".lg-btn").map((el) => [el.textContent?.trim(), el.getAttribute("aria-pressed")])).toEqual([["Following", "true"], ["⏸ Pause", "false"]]);
    expect(text(".term-foot").trim()).toMatch(/^Live · last line .* ago11 lines · text only$/);
    expect(spies.onLive).toHaveBeenLastCalledWith(true);
  });

  it("pauses, counts the lines that come while paused, and comes back to following with the link", async () => {
    const table: Table = { 1: FIRST, 2: [...SECOND] };
    const { bridge, query, notice } = fakeBridge(table);
    await show(bridge, running);
    await click($$(".lg-btn")[1]);
    expect($$(".lg-btn").map((el) => el.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(text(".term-foot")).toMatch(/^⏸ Paused at \d\d:\d\d:\d\dJump to end ↓$/);
    table[2]!.push(line(8, "say", "Renaming it."));
    await notice(2, 8);
    expect(text(".term-foot")).toMatch(/1 new line · Jump to end ↓$/);
    table[2]!.push(line(9, "say", "Done."), line(10, "say", "Really."));
    await notice(2, 10);
    expect(text(".term-foot")).toMatch(/3 new lines · Jump to end ↓$/);
    // Each line is read once: the second answer started after line 7, the third after line 8.
    expect(query.mock.calls.filter(([q]) => q.attempt === 2).map(([q]) => q.after)).toEqual([0, 7, 8]);
    await click(buttonIn(".term-foot", "3 new lines"));
    expect($$(".lg-btn").map((el) => el.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(text(".term-foot").trim()).toMatch(/^Live/);
  });

  it("pauses when the reader scrolls away from the end", async () => {
    await show(fakeBridge({ 1: FIRST, 2: SECOND }).bridge, running);
    const body = $(".term-body") as HTMLElement;
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(body, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(body, "scrollTop", { configurable: true, writable: true, value: 0 });
    await act(async () => void body.dispatchEvent(new Event("scroll")));
    expect($$(".lg-btn").map((el) => el.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(text(".term-foot")).toMatch(/Jump to end ↓$/);
  });

  it("does not ask again for a notice that has nothing new, or for another attempt's", async () => {
    const { bridge, query, notice } = fakeBridge({ 1: FIRST, 2: SECOND });
    await show(bridge, running);
    const before = query.mock.calls.length;
    await notice(2, 7);
    await notice(9, 99);
    expect(query.mock.calls.length).toBe(before);
  });

  it("reads the lines an ended attempt gets later, such as the answer to a question", async () => {
    const table: Table = { 1: [...FIRST], 2: [...SECOND] };
    const { bridge, query, notice } = fakeBridge(table);
    await show(bridge, running);
    table[1]!.push(line(5, "event", "You answered: approve", { by: "tokama" }));
    await notice(1, 5);
    expect(query.mock.calls.filter(([q]) => q.attempt === 1).map(([q]) => q.after)).toEqual([0, 4]);
    expect($$(".term-text").map((el) => el.textContent)).toContain("You answered: approve");
  });

  it("keeps the count of new lines when Paused is pressed again", async () => {
    const table: Table = { 1: FIRST, 2: [...SECOND] };
    const { bridge, notice } = fakeBridge(table);
    await show(bridge, running);
    await click($$(".lg-btn")[1]);
    table[2]!.push(line(8, "say", "More."));
    await notice(2, 8);
    await click($$(".lg-btn")[1]);
    expect(text(".term-foot")).toMatch(/1 new line · Jump to end ↓$/);
  });
});

describe("Log tab: a finished step", () => {
  it("shows the same lines from the record under one counted line, with nothing running", async () => {
    const { bridge } = fakeBridge({ 1: [line(1, "event", "Attempt 1 started"), line(2, "edit", "src/a.ts")] });
    const spies = await show(bridge, finished);
    expect($(".lg-ctl")).toBeNull();
    expect(text(".lg-sum-main")).toMatch(/^✓ Build done · 1 attempt/);
    expect(text(".lg-sum-ran")).toBe("21 commands · 5 files changed · 1 question · 2 errors");
    expect(text(".term-foot")).toMatch(/^Ended \d\d:\d\d · nothing is running2 lines · text only$/);
    expect(spies.onLive).toHaveBeenLastCalledWith(false);
    expect(words()).toEqual(["tokama", "± edit"]);
  });

  it("ends the counted line with all the servers the step called, and shows them even when no count was kept", async () => {
    const { bridge } = fakeBridge({ 1: [line(1, "event", "Attempt 1 started")] });
    const call = (servers: string[], ran?: object) => item([step("Build", [{ ...ENDED, result: "passed", ran, servers }], { state: "passed" })], { state: "done" });
    await show(bridge, call(["sql", "logs", "mail", "tickets", "x".repeat(30)], { commands: 7, files: 0, questions: 0, errors: 0 }));
    expect(text(".lg-sum-ran")).toBe(`7 commands · used: sql, logs, mail, tickets, ${"x".repeat(24)}…`);
    await show(bridge, call(["sql"], undefined));
    expect(text(".lg-sum-ran")).toBe("used: sql");
    await show(bridge, finished);
    expect(text(".lg-sum-ran")).not.toContain("used");
  });

  it("names a gap and opens the saved file when the first lines are not in the answer", async () => {
    const lines = [line(3, "say", "Third line."), line(4, "say", "Fourth line.")];
    const { bridge } = fakeBridge({ 1: lines });
    await show(bridge, finished);
    expect(text(".term-row[data-tone='gap'] .term-text")).toBe("The first 2 lines of attempt 1 are in the saved file · ");
    await click($(".term-row[data-tone='gap'] .open-file"));
    expect(bridge.openAttemptFile).toHaveBeenCalledWith({ itemId: ITEM_ID, stepIndex: 0, attempt: 1, file: "transcript" });
  });

  it("does not say \"the first\" lines for a gap in the middle of the log", async () => {
    const { bridge } = fakeBridge({ 1: [line(1, "say", "First."), line(2, "say", "Second."), line(5, "say", "Fifth.")] });
    await show(bridge, finished);
    expect($$(".term-row[data-tone='gap'] .term-text").map((el) => el.textContent)).toEqual(["2 lines of attempt 1 are in the saved file · "]);
  });
});

describe("Log tab: steps and states", () => {
  const two = item([step("Plan", [{ ...ENDED, result: "passed" }], { state: "passed", agentId: "architect" }), step("Build", [RUNNING])]);

  it("opens on the step that runs, and a pick shows that step's lines", async () => {
    const { bridge, query } = fakeBridge({ 1: [line(1, "say", "The plan.")], 2: [line(1, "say", "The build.")] });
    await show(bridge, two);
    expect($$(".lg-step").map((el) => [el.textContent, el.getAttribute("aria-pressed")])).toEqual([["✓ Plan done", "false"], ["● Build running", "true"]]);
    expect(query.mock.calls.map(([q]) => q.stepIndex)).toEqual([1]);
    await click($$(".lg-step")[0]);
    expect($$(".lg-step").map((el) => el.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(text(".term-text")).toBe("The plan.");
    expect(query.mock.calls.some(([q]) => q.stepIndex === 0)).toBe(true);
  });

  it("starts at the step a stopped card names, again for each new ask", async () => {
    const { bridge } = fakeBridge({ 1: [line(1, "say", "The plan.")], 2: [line(1, "say", "The build.")] });
    const { all } = props({ focus: { stepIndex: 0, seq: 1 } });
    await act(async () => root.render(<LogTab bridge={bridge} item={two} {...all} />));
    expect($$(".lg-step").map((el) => el.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
  });

  it("says no agent has run when the item has no agent step, and that a step has not run yet", async () => {
    const noAgent = item([{ name: "Run checks", stage: "verifying", state: "pending", data: "none" }]);
    await show(fakeBridge({}).bridge, noAgent);
    expect(container.textContent).toBe("No agent has run yet. What it does appears here as it works.");
    await show(fakeBridge({}).bridge, item([{ name: "Build", stage: "working", state: "pending", agentId: "local-builder", data: "none" }]));
    expect(container.textContent).toContain("This step has not run yet.");
  });

  it("says there are no lines yet for an attempt that saved none", async () => {
    await show(fakeBridge({ 2: [] }).bridge, item([step("Build", [RUNNING])]));
    expect(text(".term-empty")).toBe("No lines yet.");
  });

  it("says why the log could not be read, with a symbol and a word", async () => {
    await show(fakeBridge({}, "The engine is not running.").bridge, running);
    expect(text("[role='alert']")).toBe("✕Could not load the log: The engine is not running.");
  });
});
