// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenResult } from "../../shared/bridge.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { setup } from "../testing/sample.js";
import { builtinEntry, flakyDetail, flakyEntry, planAndBuild, planDetail, planEntry } from "../testing/workflows.js";
import { WorkflowsPage } from "./WorkflowsPage.js";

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

const builtinDetail = { ...planDetail, entry: builtinEntry, path: null };
const DETAILS: Record<string, unknown> = { [planEntry.file]: planDetail, [flakyEntry.file]: flakyDetail, [builtinEntry.file]: builtinDetail };

function bridgeWith(options: { entries?: unknown[]; detail?: (query: { file?: string }) => Reply | undefined; openWorkflowFile?: () => Promise<OpenResult>; showWorkflowFile?: () => Promise<OpenResult> } = {}) {
  return fakeBridge(CONNECTED, {
    reply: (query: { type: string; file?: string }) => {
      if (query.type === "workflows") return { ok: true, data: { workflows: options.entries ?? [planEntry, flakyEntry, builtinEntry] } };
      if (query.type === "workflow_detail") return options.detail?.(query) ?? (DETAILS[query.file ?? ""] ? { ok: true, data: DETAILS[query.file ?? ""] } : { ok: false, error: { code: "not_found", message: "no such file" } });
      return undefined;
    },
    ...(options.openWorkflowFile && { openWorkflowFile: options.openWorkflowFile }),
    ...(options.showWorkflowFile && { showWorkflowFile: options.showWorkflowFile }),
  });
}

const $$cells = (row: Element) => [...row.querySelectorAll('[role="cell"]')].filter((cell) => !cell.classList.contains("tp-steps-problem")).map((cell) => cell.textContent);

const render = async (fake: ReturnType<typeof fakeBridge>, onOpenAgent?: (agent: unknown) => void) => {
  await act(async () => root.render(<WorkflowsPage bridge={fake.bridge} connection={CONNECTED} agents={setup.agents as never} connections={setup.connections as never} onOpenAgent={onOpenAgent as never} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const fileLine = () => $$("button[aria-expanded]").find((el) => el.textContent?.startsWith("File"));
const button = (label: string) => $$("button").find((el) => el.textContent === label);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("WorkflowsPage", () => {
  it("lists each file with its icon, name, place and state in a symbol and a word", async () => {
    await render(bridgeWith());
    expect($$(".tp-row").map((row) => [row.querySelector(".tp-row-name")?.textContent, row.querySelector(".tp-status")?.textContent, row.querySelector(".tp-row-place")?.textContent])).toEqual([
      ["Plan and build", "✓ valid", "orders-api/.tokama/workflows/plan-and-build.yaml"],
      ["flaky-test-fix.yaml", "✕ 2 problems", "checkout-web/.tokama/workflows/flaky-test-fix.yaml"],
      ["Quick change", "✓ valid", "built-in"],
    ]);
    expect($$(".tp-row .tpl-icon")).toHaveLength(3);
    expect($(".tp-list-foot")?.textContent).toContain("3 workflows from 2 repos and built-in.");
  });

  it("tags a read workflow read-only although its agents run commands, and says what that means", async () => {
    const readDetail = { ...planDetail, workflow: { ...planAndBuild, uses: { ...planAndBuild.uses, repos: { picked: "read", named: [] } } } };
    await render(bridgeWith({ detail: () => ({ ok: true, data: readDetail }) }));
    const tag = $$(".tp-head .tp-quiet").find((el) => el.textContent === "read-only");
    expect(tag).toBeDefined();
    expect(tag?.getAttribute("title")).toContain("Read-only: commits nothing.");
    expect(tag?.getAttribute("title")).toContain("They can still run commands");
  });

  it("tags an editing workflow that lists no commit and no pull-request 'commits nothing', and says where its files stay", async () => {
    const detail = { ...planDetail, workflow: { ...planAndBuild, finish: ["findings"] } };
    await render(bridgeWith({ detail: () => ({ ok: true, data: detail }) }));
    const tag = $$(".tp-head .tp-quiet").find((el) => el.textContent === "commits nothing");
    expect(tag?.getAttribute("title")).toBe("Edits files, commits nothing: changed files stay in the worktree.");
    expect($$(".tp-head .tp-quiet").some((el) => el.textContent === "changes code")).toBe(true);
  });

  it("has no 'commits nothing' tag when the workflow commits or only reads", async () => {
    await render(bridgeWith());
    expect($$(".tp-head .tp-quiet").some((el) => el.textContent === "commits nothing")).toBe(false);
  });

  it("tags a workflow that edits the picked repo 'changes code', with no read-only help", async () => {
    await render(bridgeWith());
    const tag = $$(".tp-head .tp-quiet").find((el) => el.textContent === "changes code");
    expect(tag).toBeDefined();
    expect(tag?.hasAttribute("title")).toBe(false);
  });

  it("shows the first workflow: Start, what it can use, the flow, a sentence per step and Finish", async () => {
    await render(bridgeWith());
    expect($('.tp-row[aria-pressed="true"] .tp-row-name')?.textContent).toBe("Plan and build");
    const section = (name: string) => $(`section[aria-label="${name}"]`)?.textContent ?? "";
    expect(section("Start")).toContain("Needs a task description and one repo.");
    expect(section("Can use")).toContain("the repo you pick · edit · gets a worktree");
    expect(section("Can use")).not.toContain("Commands");
    expect($('.tp-flow[role="group"]')?.getAttribute("aria-label")).toContain("Start → Plan → Build → Review → Finish");
    expect($$(".tp-loop-label").map((el) => el.textContent)).toEqual(["checks fail · retry, up to 3", "changes asked · back to Build, up to 3"]);
    expect($$(".tp-steps-row").map((row) => $$cells(row))).toEqual([
      ["1Plan", "AgentArchitect ·  · reads · runs commands · web", "Done whenyou approve", "Sendsrepo + diff", "If it failsask you"],
      ["2Build", "AgentLocal builder ·  · edits · runs commands · no web", "Done whenchecks pass", "Sendslocal", "If it failsretry, up to 3"],
      ["3Review", "AgentReviewer · ", "Done whenit approves", "Sendsrepo + diff", "If it failsback to Build, up to 3"],
    ]);
    // The Steps table shows the tool as its icon alone, a tab stop named by the tool; no tool name is written beside it.
    expect($$(".tp-steps-sub img").map((img) => img.getAttribute("alt"))).toEqual(["Claude Code", "Claude Code", "Codex CLI"]);
    expect($$(".tp-steps-head [role=columnheader]").map((el) => el.textContent)).toEqual(["Step", "Agent", "Done when", "Sends", "If it fails"]);
    expect(section("You get at the end")).toBe("You get at the end✓Commit · on the item’s branch✓Pull request · opened from the item’s branch");
    expect($(".tp-head")?.textContent).toContain("budget 1 h 30 m");
  });

  it("says who runs each step in its box: a grey ring, the name in the agent's colour, the tool in words", async () => {
    await render(bridgeWith());
    const boxes = $$(".tp-node[data-kind=step]");
    expect(boxes.map((box) => box.textContent)).toEqual(["PlanArchitect", "BuildLocal builder", "ReviewReviewer"]);
    expect(boxes.map((box) => box.querySelector(".tp-tool img")?.getAttribute("alt"))).toEqual(["Claude Code", "Claude Code", "Codex CLI"]);
    expect(boxes.map((box) => box.querySelector(".agent-name")?.getAttribute("data-agent"))).toEqual(["1", "2", "3"]);
    expect($$(".tp-node .ag-ring")).toHaveLength(3);
    // The name is cut to one line in a narrow box; the title keeps the whole name.
    expect($$(".tp-node-step").map((el) => el.getAttribute("title"))).toEqual(["Plan", "Build", "Review"]);
    expect($$(".tp-node[data-kind=start], .tp-node[data-kind=finish]").map((node) => node.textContent)).toEqual(["Start", "Finish"]);
  });

  describe("an agent on Codex CLI", () => {
    // Build edits on Codex CLI; Plan is read-only on Codex CLI; Review's tool is not installed.
    const onCodex = (build: { edit: boolean; tool?: { cliId: string; state: string; problem?: string } }) => {
      const steps = planAndBuild.steps.map((entry) => {
        if (entry.id === "build") return { ...entry, agentAccess: { ...entry.agentAccess, cliId: "codex-cli", edit: build.edit, shell: true }, agentTool: build.tool ?? { cliId: "codex-cli", state: "ready" } };
        return entry;
      });
      return { ...planDetail, workflow: { ...planAndBuild, steps } };
    };
    const open = (build: Parameters<typeof onCodex>[0]) => render(bridgeWith({ detail: () => ({ ok: true, data: onCodex(build) }) }));

    it("shows no ! for an agent that edits on Codex CLI, and says what each step may do in the Steps table", async () => {
      await open({ edit: true });
      expect($$(".cx-bang")).toHaveLength(0);
      expect($$(".tp-steps-row").map((row) => row.querySelector(".tp-steps-may")?.textContent)).toEqual([" · reads · runs commands · web", " · edits · runs commands · no web", undefined]);
    });

    it("says reads for a read-only agent on Codex CLI", async () => {
      await open({ edit: false });
      expect($$(".tp-steps-row")[1]?.textContent).toContain("reads · runs commands · no web");
    });

    it("marks a missing tool in the box and says the sentence and the way out in the row; the workflow still shows", async () => {
      const opened: unknown[] = [];
      await render(bridgeWith({ detail: () => ({ ok: true, data: onCodex({ edit: true, tool: { cliId: "codex-cli", state: "not_installed", problem: "Local builder runs on Codex CLI, which is not installed." } }) }) }), (agent) => opened.push(agent));
      expect($(".tp-tool[data-missing]")?.textContent).toBe("✕ Codex CLI · not installed");
      const line = $(".tp-steps-problem");
      expect(line?.textContent?.replace(/\s+/g, " ").trim()).toBe("✕Local builder runs on Codex CLI, which is not installed. Change in Settings › Agents How to install Codex CLI ↗");
      expect(line?.querySelector("a")?.getAttribute("href")).toBe("https://tokama.dev/docs/install-codex-cli");
      await click(line!.querySelector("button")!);
      expect(opened).toEqual([{ id: "local-builder", owner: "builtin", repoId: undefined }]);
      expect($$(".tp-steps-row")).toHaveLength(3);
    });
  });

  it("lights a step's box and its row together, and clears them on a second click, from either side", async () => {
    await render(bridgeWith());
    const lit = () => [$$(".tp-node[data-on]").map((el) => el.querySelector(".tp-node-step")?.textContent), $$(".tp-steps-row[data-on]").map((el) => el.querySelector(".tp-steps-pick")?.textContent)];
    expect(lit()).toEqual([[], []]);
    await click($$(".tp-node-step")[2]!);
    expect(lit()).toEqual([["Review"], ["Review"]]);
    expect($$(".tp-node-step").map((el) => el.getAttribute("aria-pressed"))).toEqual(["false", "false", "true"]);
    await click($$(".tp-steps-pick")[0]!);
    expect(lit()).toEqual([["Plan"], ["Plan"]]);
    await click($$(".tp-steps-pick")[0]!);
    expect(lit()).toEqual([[], []]);
  });

  it("opens the agent in Settings from its box and from the table, without lighting the step", async () => {
    const opened: unknown[] = [];
    await render(bridgeWith(), (agent) => opened.push(agent));
    await click($$(".tp-ag")[0]!);
    await click($$(".tp-steps-agent")[1]!);
    expect(opened).toEqual([
      { id: "architect", owner: "builtin", repoId: undefined },
      { id: "local-builder", owner: "builtin", repoId: undefined },
    ]);
    expect($$("[data-on]")).toEqual([]);
  });

  it("shows the agent's tooltip on keyboard focus: role, tool, what it may do and the way to Settings", async () => {
    await render(bridgeWith(), () => undefined);
    expect($('[role="tooltip"]')).toBeNull();
    const builder = $$(".tp-ag")[1] as HTMLElement;
    await act(async () => builder.focus());
    const tip = $('[role="tooltip"]');
    expect(tip?.querySelector(".al-name")?.textContent).toBe("Local builder");
    expect(tip?.textContent).toContain("built-in");
    expect(tip?.querySelector(".al-run")?.textContent).toBe("qwen3-coder:30b");
    expect(tip?.querySelector(".al-run img")?.getAttribute("alt")).toBe("Claude Code");
    expect(tip?.textContent).toContain("edits");
    expect(tip?.textContent).toContain("runs commands");
    expect(tip?.textContent).toContain("no web");
    expect(tip?.textContent).toContain("Open in Settings →");
    expect(builder.getAttribute("aria-describedby")).toBe(tip?.id);
    // The tooltip of the agent that has the focus now (the one before it is on its way out).
    const tipOf = async (index: number) => {
      const trigger = $$(".tp-ag")[index] as HTMLElement;
      await act(async () => trigger.focus());
      return document.getElementById(trigger.getAttribute("aria-describedby") ?? "")?.textContent;
    };
    // Architect says it reads only and runs nothing.
    const architect = await tipOf(0);
    expect(architect).toContain("reads");
    expect(architect).toContain("runs commands");
    expect(architect).toContain("web");
    // A step whose agent the engine did not resolve says nothing it does not know.
    const unresolved = await tipOf(2);
    expect(unresolved).toContain("Reviewer");
    expect(unresolved).not.toContain("May");
  });

  it("marks a step whose agent is not set up, in its box and under its row", async () => {
    const broken = { ...planDetail, workflow: { ...planAndBuild, steps: planAndBuild.steps.map((step, i) => (i === 2 ? { ...step, agentId: "reviewr", agentAccess: undefined } : step)) } };
    await render(bridgeWith({ detail: () => ({ ok: true, data: broken }) }));
    expect($$(".tp-node[data-kind=step]")[2]?.textContent).toBe("Review✕ reviewrunknown agent");
    expect($$(".tp-steps-problem").map((el) => el.textContent)).toEqual(["✕ reviewr is not set up"]);
    expect($$(".tp-ag")).toHaveLength(2);
  });

  it("shows the valid and problem marks in their colours, as a symbol and a word", async () => {
    await render(bridgeWith());
    const marks = $$(".tp-row .tp-status").map((el) => [...el.querySelectorAll("[data-tone]")].map((part) => [part.textContent, part.getAttribute("data-tone")]));
    expect(marks[0]).toEqual([["✓", "pass"], ["valid", "pass"]]);
    expect(marks[1]).toEqual([["✕", "fail"], ["2 problems", "fail"]]);
  });

  it("shows a broken file's problems with their lines; a line opens the file there", async () => {
    await render(bridgeWith());
    await click($$(".tp-row")[1]!);
    await settle();
    expect($(".tp-problems-title")?.textContent).toBe("✕ 2 problems");
    expect($$(".tp-problems li").map((li) => li.textContent)).toEqual([
      'line 3Step "review" uses agent "reviewr", which is not set up. Did you mean "reviewer"?',
      'line 5Step "review": "if_changes_requested" goes back to "buld", which is not a step in this workflow. Did you mean "build"?',
    ]);
    expect($('section[aria-label="Steps"]')).toBeNull();
    expect($(".tp-file")).toBeNull();
    await click(button("line 5")!);
    const lines = $$(".tp-file-line");
    expect(lines).toHaveLength(5);
    expect(lines.filter((line) => line.hasAttribute("data-problem")).map((line) => line.textContent)).toEqual(["3✕    agent: reviewr", "5✕      back: buld"]);
    expect($('.tp-file-line[data-mark] .tp-file-n')?.textContent).toBe("5");
    expect(fileLine()?.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows a warning of a workflow that loads, with its line, under Worth knowing", async () => {
    const warning = 'Line 14: Step "review": "if_failed" has no effect on a reviewer step; use "if_changes_requested".';
    await render(bridgeWith({ detail: () => ({ ok: true, data: { ...planDetail, warnings: [warning] } }) }));
    expect($('section[aria-label="Worth knowing"]')?.textContent).toContain(warning);
  });

  it("folds the file under a File line: closed to start with, not in the page until it is opened", async () => {
    await render(bridgeWith());
    expect(fileLine()?.getAttribute("aria-expanded")).toBe("false");
    expect($(".tp-file")).toBeNull();
    await click(fileLine()!);
    expect($(".tp-file")?.textContent).toContain("name: Plan and build");
    expect(fileLine()?.getAttribute("aria-expanded")).toBe("true");
    await click(fileLine()!);
    expect($(".tp-file")).toBeNull();
  });

  it("opens the file in the editor by its origin and file, and says why it did not open", async () => {
    const fake = bridgeWith({ openWorkflowFile: async () => ({ ok: false, message: "no app for .yaml" }) });
    await render(fake);
    await click(button("Open in editor")!);
    expect(fake.openWorkflowFile).toHaveBeenCalledWith({ origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" });
    expect($('[role="alert"]')?.textContent).toBe("✕ no app for .yaml");
  });

  it("shows the file in its folder by origin and file, and says why it did not", async () => {
    const fake = bridgeWith({ showWorkflowFile: async () => ({ ok: false, message: "no file manager" }) });
    await render(fake);
    await click(button("Show in folder")!);
    expect(fake.showWorkflowFile).toHaveBeenCalledWith({ origin: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" });
    expect($('[role="alert"]')?.textContent).toBe("✕ no file manager");
    expect(fake.openWorkflowFile).not.toHaveBeenCalled();
  });

  it("says when the file was checked, next to the state", async () => {
    await render(bridgeWith());
    expect($(".tp-head-status")?.textContent).toMatch(/^✓ valid\s*checked \d{2}:\d{2}$/);
  });

  it("keeps a long agent name whole in the box, for the page to cut with an ellipsis", async () => {
    const long = "Security reviewer bot for the orders service and its billing";
    const detail = { ...planDetail, workflow: { ...planAndBuild, steps: planAndBuild.steps.map((step, i) => (i === 0 ? { ...step, agentAccess: { ...step.agentAccess, name: long } } : step)) } };
    await render(bridgeWith({ detail: () => ({ ok: true, data: detail }) }));
    const name = $$(".tp-node[data-kind=step]")[0]!.querySelector(".tp-agt > .agent-name");
    expect(name?.textContent).toBe(long);
    expect(name?.parentElement?.className).toBe("tp-agt");
  });

  it("offers no editor for a built-in or a file that is not on this machine", async () => {
    await render(bridgeWith());
    await click($$(".tp-row")[2]!);
    await settle();
    expect(button("Open in editor")).toBeUndefined();
    expect($(".tp-source")?.textContent).toBe("Ships with Tokama.");
    await click($$(".tp-row")[1]!);
    await settle();
    expect(button("Open in editor")).toBeUndefined();
    expect($(".tp-actions")?.textContent).toContain("There is no file on this machine to open.");
  });

  it("filters the list by name and place", async () => {
    await render(bridgeWith());
    const input = $('input[aria-label="Filter workflows"]') as HTMLInputElement;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "checkout");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect($$(".tp-row .tp-row-name").map((el) => el.textContent)).toEqual(["flaky-test-fix.yaml"]);
  });

  it("keeps the problems and says so when the file is too large to send", async () => {
    const big = { ...flakyDetail, text: null, textTooLarge: true };
    await render(bridgeWith({ entries: [flakyEntry], detail: () => ({ ok: true, data: big }) }));
    expect($$(".tp-problems li")).toHaveLength(2);
    expect(button("line 3")).toBeUndefined();
    expect(fileLine()).toBeUndefined();
    expect($(".tp-actions")?.textContent).toContain("The file is too large to show here");
  });

  it("renders engine and file text as text, never as markup", async () => {
    const hostile = { ...flakyDetail, problems: [{ line: 1, message: "<img src=x onerror=alert(1)>" }], text: "<script>alert(1)</script>\n" };
    await render(bridgeWith({ entries: [flakyEntry], detail: () => ({ ok: true, data: hostile }) }));
    await click(button("line 1")!);
    expect($("img")).toBeNull();
    expect($("script")).toBeNull();
    expect($(".tp-problems")?.textContent).toContain("<img src=x onerror=alert(1)>");
    expect($(".tp-file")?.textContent).toContain("<script>alert(1)</script>");
  });

  it("reads the files again on Check again, when the setup changes and when the window gets focus", async () => {
    const fake = bridgeWith();
    await render(fake);
    const asked = () => fake.query.mock.calls.filter(([query]) => (query as { type: string }).type === "workflows").length;
    expect(asked()).toBe(1);
    await click(button("Check again")!);
    await fake.pushEvent({ type: "setup_changed" });
    await act(async () => window.dispatchEvent(new Event("focus")));
    await settle();
    expect(asked()).toBe(4);
  });

  it("says when there are no workflows, and when the list cannot be read", async () => {
    await render(bridgeWith({ entries: [] }));
    expect($(".tp-list")?.textContent).toContain("No workflows found");
    act(() => root.unmount());
    root = createRoot(container);
    const failing = fakeBridge(CONNECTED, { reply: () => ({ ok: false, error: { code: "internal", message: "the engine failed" } }) });
    await render(failing);
    expect($('[role="alert"]')?.textContent).toBe("✕ the engine failed");
  });
});
