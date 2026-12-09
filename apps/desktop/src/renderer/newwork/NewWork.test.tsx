// @vitest-environment happy-dom
import type { ItemRecord, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_DESKTOP_STATE, type DesktopState } from "../../shared/desktop-state.js";
import { App } from "../App.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { ITEMS, NOW, setup } from "../testing/sample.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

const NEW_ID = "item_1a2b3c4d-0099-4a1b-8c1d-000000000099";
const newItem = { ...ITEMS.queued, id: NEW_ID, title: "Fix the retry loop", workflowId: "builtin/quick-change", createdAt: NOW } as unknown as ItemRecord;
const SUGGEST = "builtin/plan-and-build";

interface Options {
  readonly suggest?: string | null;
  /** Why the engine suggests it: the text reads like a question. */
  readonly reason?: "question";
  readonly commandReply?: Reply;
  readonly setup?: Setup;
  /** Answers `suggest_workflow` by hand, per text, instead of at once. */
  readonly suggestReply?: (text: string) => Promise<Reply>;
  /** What the desktop remembers: the repos whose last start had Commit by itself on. */
  readonly desktopState?: DesktopState;
}
const mount = async (options: Options = {}) => {
  const fake = fakeBridge(CONNECTED, {
    reply: (q) => {
      if (q.type === "suggest_workflow" && options.suggestReply) return options.suggestReply((q as unknown as { text: string }).text);
      if (q.type === "suggest_workflow") return { ok: true, data: { workflowId: options.suggest === undefined ? SUGGEST : options.suggest, ...(options.reason !== undefined && { reason: options.reason }) } };
      if (q.type === "setup" && options.setup) return { ok: true, data: options.setup };
      if (q.type === "item" && (q as { itemId?: string }).itemId === NEW_ID) return { ok: true, data: { item: newItem } };
      return undefined;
    },
    commandReply: () => options.commandReply ?? { ok: true, data: { itemId: NEW_ID } },
    ...(options.desktopState !== undefined && { desktopState: options.desktopState }),
  });
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  return fake;
};

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const press = (el: Element | null | undefined, key: string, init: KeyboardEventInit = {}) =>
  act(async () => void el?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
const type = (el: Element | null, value: string) =>
  act(async () => {
    const field = el as HTMLTextAreaElement | HTMLInputElement;
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const input = () => $(".np-text") as HTMLTextAreaElement;
const focusInput = () => act(async () => input().focus());
const start = () => $(".np-start") as HTMLButtonElement;
const trigger = (label: string) => $$(".np-trigger").find((el) => el.querySelector(".np-trigger-label")?.textContent === label)!;
const search = () => $(".np-search") as HTMLInputElement;
const options = () => $$('[role="option"]').map((el) => el.textContent!.replace(/^✓/, ""));
const plus = (label: string) => $(`.sb-plus[aria-label="${label}"]`) as HTMLButtonElement;
const reason = () => $(".np-reason")?.textContent;

describe("New work input", () => {
  it("is one line until focused, then expands with the workflow, repos and steps, and no run option", async () => {
    await mount();
    expect($(".np-body")).toBeNull();
    expect(input().placeholder).toBe("Describe a task, ask a question or paste an alert…");
    await focusInput();
    expect($(".np-body")).not.toBeNull();
    expect($$(".np-trigger").map((el) => el.textContent)).toEqual(["WorkflowChoose…▾", "ReposChoose…▾"]);
    expect($('.np-body input[type="checkbox"]')).toBeNull();
    expect(start().textContent).toMatch(/^Start/);
  });

  it("marks the engine's suggestion as the user types, and uses it until they choose", async () => {
    const fake = await mount();
    await focusInput();
    await type(input(), "add retry to the payment client");
    await wait(300);
    const suggests = fake.query.mock.calls.filter(([q]) => q.type === "suggest_workflow");
    expect(suggests).toHaveLength(1);
    expect(suggests[0]![0]).toEqual({ type: "suggest_workflow", text: "add retry to the payment client" });
    expect(trigger("Workflow").textContent).toBe("WorkflowPlan and build (suggested)▾");
    await click(trigger("Workflow"));
    expect($$('[role="option"]').filter((el) => el.querySelector(".np-tag")?.textContent?.includes("suggested")).map((el) => el.textContent)).toEqual(["✓Plan and buildchanges code · suggested"]);
    // Picking another workflow wins over the suggestion; the mark stays on the suggested one.
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    expect(trigger("Workflow").textContent).toBe("WorkflowQuick change▾");
    await click(trigger("Workflow"));
    expect($$(".np-tag").filter((el) => el.textContent?.includes("suggested")).map((el) => el.parentElement?.textContent)).toEqual(["Plan and buildchanges code · suggested"]);
  });

  it("counts a suggestion only for the text it was made for, whatever order the replies arrive in", async () => {
    const waiting = new Map<string, (reply: Reply) => void>();
    await mount({ suggestReply: (text) => new Promise((resolve) => waiting.set(text, resolve)) });
    const answer = (text: string, workflowId: string | null) => act(async () => waiting.get(text)!({ ok: true, data: { workflowId } }));
    await focusInput();
    await type(input(), "a");
    await wait(300);
    await type(input(), "ab");
    await wait(300);
    expect([...waiting.keys()]).toEqual(["a", "ab"]);
    // The newer answer first, then the older one, which must not replace it.
    await answer("ab", "builtin/plan-and-build");
    await answer("a", "builtin/quick-change");
    expect(trigger("Workflow").textContent).toBe("WorkflowPlan and build (suggested)▾");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await click(trigger("Repos"));
    expect(start().disabled).toBe(false);

    // More typing: the old name stays, but Start waits for the answer to the current text.
    await type(input(), "abc");
    expect(trigger("Workflow").textContent).toBe("WorkflowPlan and build (suggested)▾");
    expect(start().disabled).toBe(true);
    expect(reason()).toBe("Choose a workflow");
    await wait(300);
    await answer("abc", "builtin/quick-change");
    expect(trigger("Workflow").textContent).toBe("WorkflowQuick change (suggested)▾");
    expect(start().disabled).toBe(false);

    // An error clears the suggestion.
    await type(input(), "abcd");
    await wait(300);
    await act(async () => waiting.get("abcd")!({ ok: false, error: { code: "not_implemented", message: "x" } }));
    expect(trigger("Workflow").textContent).toBe("WorkflowChoose…▾");
    expect(reason()).toBe("Choose a workflow");
    // So does blank text.
    await type(input(), "abcde");
    await wait(300);
    await answer("abcde", "builtin/quick-change");
    expect(trigger("Workflow").textContent).toBe("WorkflowQuick change (suggested)▾");
    await type(input(), "  ");
    expect(trigger("Workflow").textContent).toBe("WorkflowChoose…▾");
  });

  it("does not let a stale suggestion override the user's own choice", async () => {
    const waiting = new Map<string, (reply: Reply) => void>();
    await mount({ suggestReply: (text) => new Promise((resolve) => waiting.set(text, resolve)) });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    await type(input(), "5xx on checkout");
    expect(start().disabled).toBe(false);
  });

  it("asks nothing for blank text and shows no mark when the engine has no suggestion", async () => {
    const fake = await mount({ suggest: null });
    await focusInput();
    await type(input(), "   ");
    await wait(300);
    await type(input(), "something odd");
    await wait(300);
    expect(fake.query.mock.calls.filter(([q]) => q.type === "suggest_workflow")).toHaveLength(1);
    expect(trigger("Workflow").textContent).toBe("WorkflowChoose…▾");
  });

  it("lists Ask first among the read-only workflows, and says what each workflow does to code; a suggested one says both", async () => {
    const ask = { id: "builtin/ask", name: "Ask", icon: "circle-question", color: "sand", kind: "investigation", start: { needs: ["text", "repo"], askBeforeCloud: false }, warnings: [], connections: [], steps: [] };
    const withAsk = { ...setup, workflows: [ask, ...setup.workflows] } as unknown as Setup;
    await mount({ setup: withAsk, suggest: "builtin/ask" });
    await focusInput();
    await type(input(), "how hard is it to add cars to street?");
    await wait(300);
    expect(trigger("Workflow").textContent).toBe("WorkflowAsk (suggested)▾");
    await click(trigger("Workflow"));
    expect(options()).toEqual(["Askread-only · suggested", "Emergency investigatorread-only", "DB slow query checkread-only", "Review coderead-only", "Plan and buildchanges code", "Quick changechanges code"]);
  });

  describe("a question", () => {
    const ask = { id: "builtin/ask", name: "Ask", icon: "circle-question", color: "sand", kind: "investigation", start: { needs: ["text", "repo"], askBeforeCloud: false }, warnings: [], connections: [], steps: [] };
    const withAsk = { ...setup, workflows: [ask, ...setup.workflows] } as unknown as Setup;
    const QUESTION = "why does the export skip refunds?";
    const line = () => $$(".np-suggest").map((el) => el.textContent);
    const pick = (name: string) => click($$('[role="option"]').find((el) => el.textContent?.startsWith(name) || el.textContent?.startsWith(`✓${name}`))!);
    const ask_ = async () => {
      const fake = await mount({ setup: withAsk, suggest: "builtin/ask", reason: "question" });
      await focusInput();
      return fake;
    };

    it("with nothing picked, suggests Ask and says why, and starts nothing by itself", async () => {
      const fake = await ask_();
      await type(input(), QUESTION);
      await wait(300);
      expect(trigger("Workflow").textContent).toBe("WorkflowAsk (suggested)▾");
      expect(line()).toEqual(["Reads like a question. Ask answers it and changes no file."]);
      expect($(".np-suggest button")).toBeNull();
      expect(fake.command).not.toHaveBeenCalled();
    });

    it("with a workflow that changes code picked, keeps it, says why, and offers Use Ask", async () => {
      const fake = await ask_();
      await click(trigger("Workflow"));
      await pick("Quick change");
      await type(input(), QUESTION);
      await wait(300);
      expect(trigger("Workflow").textContent).toBe("WorkflowQuick change▾");
      expect(line()).toEqual(["Reads like a question. Ask answers it and changes no file. Use Ask"]);
      expect(fake.command).not.toHaveBeenCalled();
      await click($(".np-suggest button"));
      expect(trigger("Workflow").textContent).toBe("WorkflowAsk▾");
      expect(line()).toEqual([]);
    });

    it("says nothing when a read-only workflow is picked, or while the answer is for older text", async () => {
      await ask_();
      await click(trigger("Workflow"));
      await pick("Review code");
      await type(input(), QUESTION);
      await wait(300);
      expect(line()).toEqual([]);
      await click(trigger("Workflow"));
      await pick("Quick change");
      expect(line()).toHaveLength(1);
      await type(input(), `${QUESTION} And why?`);
      expect(line()).toEqual([]);
    });

    it("says nothing when the engine gives no reason", async () => {
      await mount({ setup: withAsk, suggest: "builtin/plan-and-build" });
      await focusInput();
      await type(input(), "add retry to the payment client");
      await wait(300);
      expect(trigger("Workflow").textContent).toBe("WorkflowPlan and build (suggested)▾");
      expect(line()).toEqual([]);
    });
  });

  it("keeps the read-only tag on a workflow whose step agent runs commands: read-only means it commits nothing", async () => {
    const access = { name: "Local runner", owner: "personal", edit: false, shell: true, web: false };
    const runner = { id: "builtin/runner", name: "Runner", icon: "terminal", color: "slate", kind: "investigation", start: { needs: ["text", "repo"], askBeforeCloud: false }, warnings: [], connections: [], steps: [{ name: "Run", stage: "working", agentId: "local-runner", data: "none", agentAccess: access }] };
    await mount({ setup: { ...setup, workflows: [runner, ...setup.workflows] } as unknown as Setup });
    await focusInput();
    await click(trigger("Workflow"));
    expect(options()[0]).toBe("Runnerread-only");
    expect(options()).toContain("Review coderead-only");
  });

  it("groups the workflows as Investigate and Build", async () => {
    await mount();
    await focusInput();
    await click(trigger("Workflow"));
    expect($$('.np-list [role="group"]').map((group) => [group.getAttribute("aria-label"), [...group.querySelectorAll('[role="option"]')].map((el) => el.textContent)])).toEqual([
      ["Investigate", ["Emergency investigatorread-only", "DB slow query checkread-only", "Review coderead-only"]],
      ["Build", ["Plan and buildchanges code", "Quick changechanges code"]],
    ]);
    await type(search(), "slow");
    expect(options()).toEqual(["DB slow query checkread-only"]);
  });

  it("keeps Start disabled with a short reason until the needs are met", async () => {
    const fake = await mount({ suggest: null });
    await focusInput();
    expect(start().disabled).toBe(true);
    expect(reason()).toBe("Choose a workflow");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    expect(reason()).toBe("Describe the work or paste an alert");
    await type(input(), "Fix the retry loop");
    expect(reason()).toBe("Choose one repo");
    expect(trigger("Repos").textContent).toBe("ReposChoose…▾");
    // The blocked form sends nothing, by Ctrl+Enter or by a submit.
    await press(input(), "Enter", { ctrlKey: true });
    await act(async () => void $(".np-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(fake.command).not.toHaveBeenCalled();
    await click(trigger("Repos"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("orders-api"))!);
    expect(reason()).toBe("");
    expect(start().disabled).toBe(false);
  });

  describe("the switch Commit by itself when the checks pass", () => {
    const pickQuickChange = async (repo: string) => {
      await focusInput();
      await type(input(), "Log the warehouse id");
      await click(trigger("Workflow"));
      await click($$('[role="option"]').find((el) => el.textContent?.startsWith("Quick change"))!);
      await click(trigger("Repos"));
      await click($$('[role="option"]').find((el) => el.textContent?.includes(repo))!);
    };
    const commitSwitch = () => $('[role="switch"]') as HTMLButtonElement | null;

    it("is there for Quick change only, off by default, and an off start sends no options", async () => {
      const fake = await mount({ suggest: null });
      await focusInput();
      await click(trigger("Workflow"));
      await click($$('[role="option"]').find((el) => el.textContent?.includes("Review code"))!);
      expect(commitSwitch()).toBeNull();
      await pickQuickChange("orders-api");
      expect(commitSwitch()?.getAttribute("aria-label") ?? commitSwitch()?.getAttribute("aria-labelledby")).not.toBeNull();
      expect($(".switch")?.textContent).toBe("Commit by itself when the checks passOff");
      expect(commitSwitch()?.getAttribute("aria-checked")).toBe("false");
      expect($(".np-commit .np-muted")).toBeNull();
      await click(start());
      expect(fake.command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Log the warehouse id" });
    });

    it("on: sends the option, and remembers the choice for that repo only", async () => {
      const fake = await mount({ suggest: null });
      await pickQuickChange("orders-api");
      await click(commitSwitch());
      expect([commitSwitch()?.getAttribute("aria-checked"), $(".switch")?.textContent]).toEqual(["true", "Commit by itself when the checks passOn"]);
      await click(start());
      expect(fake.command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Log the warehouse id", options: { commitByItself: true } });
      expect(fake.saveLayout).toHaveBeenCalledWith({ commitByItself: ["orders-api"] });
      // The next form: the same repo starts on, another one off.
      await focusInput();
      await type(input(), "Another change");
      await click(trigger("Workflow"));
      await click($$('[role="option"]').find((el) => el.textContent?.startsWith("Quick change"))!);
      await click(trigger("Repos"));
      await click($$('[role="option"]').find((el) => el.textContent?.includes("orders-api"))!);
      expect(commitSwitch()?.getAttribute("aria-checked")).toBe("true");
      await click($$('[role="option"]').find((el) => el.textContent?.includes("checkout-web"))!);
      await click($$('[role="option"]').find((el) => el.textContent?.includes("orders-api"))!);
      expect(commitSwitch()?.getAttribute("aria-checked")).toBe("false");
    });

    it("starts on for a repo whose last start had it on, and turning it off is remembered too", async () => {
      const fake = await mount({ suggest: null, desktopState: { ...DEFAULT_DESKTOP_STATE, commitByItself: ["orders-api", "checkout-web"] } });
      await pickQuickChange("orders-api");
      expect(commitSwitch()?.getAttribute("aria-checked")).toBe("true");
      await click(commitSwitch());
      await click(start());
      expect(fake.command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Log the warehouse id" });
      expect(fake.saveLayout).toHaveBeenCalledWith({ commitByItself: ["checkout-web"] });
    });

    it("says next to the switch that a repo has no checks, and still starts there", async () => {
      const fake = await mount({ suggest: null });
      await pickQuickChange("inventory-service");
      expect($(".np-commit .np-muted")?.textContent).toBe("inventory-service has no checks: switched on, it commits right after the builder.");
      expect(start().disabled).toBe(false);
      await click(commitSwitch());
      await click(start());
      expect(fake.command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["inventory-service"], text: "Log the warehouse id", options: { commitByItself: true } });
    });
  });

  it("needs no repo for an investigation, and says so", async () => {
    await mount({ suggest: null });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    await type(input(), "5xx on checkout");
    expect(trigger("Repos").textContent).toBe("Reposnone (optional)▾");
    expect(start().disabled).toBe(false);
  });

  it("chooses the open repo's list repo, until the user picks repos themselves", async () => {
    await mount();
    await click($$(".sb-main").find((row) => row.querySelector(".ellipsis")?.textContent === "checkout-web"));
    await focusInput();
    expect(trigger("Repos").textContent).toBe("Reposcheckout-web▾");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    expect(trigger("Repos").textContent).toBe("Repos2 repos▾");
    await click($$(".sb-main").find((row) => row.querySelector(".ellipsis")?.textContent === "All work"));
    expect(trigger("Repos").textContent).toBe("Repos2 repos▾");
  });

  it("searches repos and lets several be chosen", async () => {
    await mount();
    await focusInput();
    await click(trigger("Repos"));
    expect(options()).toEqual(["orders-api", "checkout-web", "inventory-service"]);
    await type(search(), "-web");
    expect(options()).toEqual(["checkout-web"]);
    await type(search(), "");
    await click($$('[role="option"]')[0]);
    await click($$('[role="option"]')[2]);
    expect($('[role="listbox"]')?.getAttribute("aria-multiselectable")).toBe("true");
    expect(trigger("Repos").textContent).toBe("Repos2 repos▾");
    await click($$('[role="option"]')[0]);
    expect(trigger("Repos").textContent).toBe("Reposinventory-service▾");
  });

  it("shows the workflow's connections by name with their labels and its steps on one line", async () => {
    const withUses = {
      ...setup,
      connections: [{ id: "app-insights-prod", name: "App Insights · prod", type: "MCP server", ticked: ["query-logs"] }],
      workflows: setup.workflows.map((t) => (t.id === "builtin/emergency-investigator" ? { ...t, connections: [{ connectionId: "app-insights-prod", access: "query" }] } : t)),
    } as unknown as Setup;
    await mount({ setup: withUses });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    expect($(".np-conn")?.textContent).toBe("App Insights · prodread tools only");
    expect($(".np-conn .pill")?.tagName).toBe("SPAN");
    expect($(".np-conn-problem")).toBeNull();
    // Step, agent and tool for every step; there is no "(cloud)" word and no "Runs on" field.
    // Each tool shows its official icon before its name.
    expect($$(".np-steps .np-tool img.backend-mark").length).toBe(3);
    // This setup resolved no agents, so no step says what it may do and there is no "Runs as you" line.
    expect($(".np-steps")?.textContent).toBe("Steps: Triage · Local builder · Query logs · Local builder · Propose a fix · Architect · ");
    expect($(".np-runs-as")).toBeNull();
    expect($$(".np-steps .np-tool img").map((img) => img.getAttribute("alt"))).toEqual(["Claude Code", "Claude Code", "Claude Code"]);
    expect($$("label").map((label) => label.textContent)).not.toContain("Runs on");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    expect($(".np-conns")).toBeNull();
  });

  describe("an AI tool that cannot run an agent of the workflow", () => {
    const noTool = (state: string, problem?: string) =>
      ({
        ...setup,
        workflows: setup.workflows.map((t) =>
          t.id === "builtin/plan-and-build"
            ? {
                ...t,
                steps: t.steps.map((s) => (s.agentId === undefined ? s : { ...s, agentAccess: { name: ({ architect: "Architect", "local-builder": "Local builder", reviewer: "Reviewer" } as Record<string, string>)[s.agentId] ?? s.agentId, owner: "builtin", cliId: "claude-code", edit: s.agentId === "local-builder", shell: true, web: false }, agentTool: { cliId: "claude-code", state, ...(problem !== undefined && { problem }) } })),
              }
            : t,
        ),
      }) as unknown as Setup;
    const pick = async () => {
      await focusInput();
      await type(input(), "add retry to the payment client");
      await click(trigger("Workflow"));
      await click($$('[role="option"]').find((el) => el.textContent?.includes("Plan and build"))!);
      await click(trigger("Repos"));
      await click($$('[role="option"]')[0]);
    };

    it("says it once for all the agents on that tool, before Start, marks the tool in the steps line, and turns Start off", async () => {
      await mount({ setup: noTool("not_installed", "Architect runs on Claude Code, which is not installed."), suggest: SUGGEST });
      await pick();
      expect($$(".np-tool-problem").map((el) => el.textContent?.replace(/\s+/g, " ").trim())).toEqual(["✕Architect, Local builder and Reviewer run on Claude Code, which is not installed. Change in Settings › Agents: Architect, Local builder, Reviewer How to install Claude Code ↗"]);
      expect($(".np-tool-problem a")?.getAttribute("href")).toBe("https://tokama.dev/docs/install-claude-code");
      expect($$(".np-tool[data-missing]").length).toBeGreaterThan(0);
      expect($(".np-tool[data-missing]")?.textContent).toBe("✕ Claude Code");
      expect(start().disabled).toBe(true);
      expect(reason()).toBe("1 AI tool is missing");
    });

    it("uses the engine's own sentence for one agent, and gives a logged-out tool its login command", async () => {
      const one = noTool("not_logged_in", "Architect runs on Claude Code, which is not logged in.");
      const steps = one.workflows.find((t) => t.id === "builtin/plan-and-build")!.steps.map((s) => (s.agentId === "local-builder" || s.agentId === "reviewer" ? { ...s, agentTool: { cliId: "claude-code" as const, state: "ready" as const } } : s));
      await mount({ setup: { ...one, workflows: one.workflows.map((t) => (t.id === "builtin/plan-and-build" ? { ...t, steps } : t)) } as Setup, suggest: SUGGEST });
      await pick();
      expect($(".np-tool-problem")?.textContent).toContain("Architect runs on Claude Code, which is not logged in.");
      expect($(".np-tool-problem code")?.textContent).toBe("claude auth login");
      expect(start().disabled).toBe(true);
    });

    it("never switches the tool by itself: Start stays off and no command is sent", async () => {
      const fake = await mount({ setup: noTool("not_installed"), suggest: SUGGEST });
      await pick();
      await click(start());
      expect(fake.command).not.toHaveBeenCalled();
    });
  });

  it("uses a dialog popup and a status line for 'No match', and keeps the active option in view", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    // happy-dom has no scrollIntoView of its own: remove the stand-in when the test ends.
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    await mount({ suggest: null });
    await focusInput();
    expect(trigger("Workflow").getAttribute("aria-haspopup")).toBe("dialog");
    await click(trigger("Workflow"));
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    scroll.mockClear();
    await press(search(), "ArrowDown");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    await type(search(), "zzz");
    expect($('[role="listbox"]')?.textContent).toBe("");
    expect($('.np-popup [role="status"]')?.textContent).toBe("No match");
    expect($('[role="listbox"] [role="status"]')).toBeNull();
  });

  it("moves through a dropdown with the arrow keys and picks with Enter", async () => {
    await mount({ suggest: null });
    await focusInput();
    await click(trigger("Workflow"));
    expect(document.activeElement).toBe(search());
    await press(search(), "ArrowDown");
    await press(search(), "ArrowDown");
    await press(search(), "ArrowDown");
    expect($('[role="option"][data-active]')?.textContent).toBe("Plan and buildchanges code");
    expect(search().getAttribute("aria-activedescendant")).toBe($('[role="option"][data-active]')?.id);
    await press(search(), "ArrowUp");
    await press(search(), "Enter");
    expect($('[role="listbox"]')).toBeNull();
    expect(trigger("Workflow").textContent).toBe("WorkflowReview code▾");
    expect(document.activeElement).toBe(trigger("Workflow"));
  });

  it("keeps a multi-select open on Enter and toggles", async () => {
    await mount();
    await focusInput();
    await click(trigger("Repos"));
    await press(search(), "Enter");
    await press(search(), "ArrowDown");
    await press(search(), "Enter");
    expect($('[role="listbox"]')).not.toBeNull();
    expect($$('[role="option"]').map((el) => el.getAttribute("aria-selected"))).toEqual(["true", "true", "false"]);
  });

  it("sends start_item with the form, then selects the new item and opens its drawer", async () => {
    const fake = await mount({ suggest: null });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    await type(input(), "  Fix the retry loop  ");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await click(start());
    expect(fake.command).toHaveBeenCalledTimes(1);
    expect(fake.command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Fix the retry loop" });
    // The drawer opens at once; the row appears with the engine's event and is the selected one.
    await wait(0);
    expect($(".drawer h2")?.textContent).toBe("Fix the retry loop");
    await fake.pushItem(newItem);
    expect($('.pl-row[aria-current="true"] .pl-title')?.textContent).toBe("Fix the retry loop");
    // The input is empty and collapsed again.
    expect($(".np-body")).toBeNull();
    expect(input().value).toBe("");
  });

  it("has no ask-before-cloud option and sends no options: the engine decides their defaults", async () => {
    const fake = await mount();
    await focusInput();
    await type(input(), "Review the diff");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Review code"))!);
    expect(document.body.textContent).not.toContain("Ask before cloud steps");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[1]);
    await press(input(), "Enter", { ctrlKey: true });
    expect(fake.command.mock.calls[0]![0]).toEqual({ type: "start_item", workflowId: "builtin/review-only", repoIds: ["checkout-web"], text: "Review the diff" });
  });

  it("shows the commands the workflow runs on this machine before Start: setup, then the chosen repo's checks", async () => {
    const quickFix = setup.workflows.find((t) => t.id === "builtin/quick-change")!;
    const withSetup = {
      ...setup,
      workflows: setup.workflows.map((t) => (t === quickFix ? { ...t, setup: "pnpm install", steps: t.steps.map((s, i) => (i === 1 ? { ...s, checks: { from: "repo" } } : s)) } : t)),
    } as Setup;
    await mount({ suggest: null, setup: withSetup });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    const commands = () => $$(".np-commands code").map((el) => el.textContent);
    expect(commands()).toEqual(["pnpm install", "the repo's checks"]);
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    expect(commands()).toEqual(["pnpm install", "pnpm test"]);
  });

  it("shows each step with what its agent may do, before Start, as the agent file says", async () => {
    const shared = {
      ...setup,
      workflows: setup.workflows.map((t) =>
        t.id === "builtin/quick-change"
          ? { ...t, id: "orders-api/quick-fix", steps: t.steps.map((step, i) => (i === 0 ? { ...step, agentAccess: { name: "Repo builder", owner: "repo", edit: true, shell: false, web: true } } : step)) }
          : t,
      ),
    } as Setup;
    await mount({ suggest: null, setup: shared });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    expect($(".np-steps")?.textContent).toContain("Fix · Repo builder");
    expect($(".np-steps")?.textContent).toContain("edits · no commands · web");
    expect($(".np-step-warn")).toBeNull();
    // A repo's workflow lists only its own repo.
    await click(trigger("Repos"));
    expect(options()).toEqual(["orders-api"]);
  });

  it("marks a step line with the amber ! when the agent file says shell off but the AI tool runs it with the shell on", async () => {
    const codex = {
      ...setup,
      workflows: setup.workflows.map((t) =>
        t.id === "builtin/quick-change" ? { ...t, steps: t.steps.map((step, i) => (i === 0 ? { ...step, agentAccess: { name: "Night builder", owner: "personal", cliId: "codex-cli", edit: true, shell: true, shellForcedOn: true, web: true } } : step)) } : t,
      ),
    } as Setup;
    await mount({ suggest: null, setup: codex });
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    // The line still says what is true, that it runs commands, and carries the warning with it.
    expect($(".np-steps")?.textContent).toContain("Fix · Night builder");
    expect($(".np-steps")?.textContent).toContain("edits · runs commands · web");
    expect($(".np-step-warn")?.getAttribute("title")).toBe("Codex CLI can't turn its shell off. This agent will run with shell on.");
    expect($(".np-step-warn")?.textContent?.trim()).toBe("! shell can't be off");
  });

  it("shows the workflow's warnings, and asks for one repo when the workflow needs one", async () => {
    const warned = { ...setup, workflows: setup.workflows.map((t) => (t.id === "builtin/quick-change" ? { ...t, warnings: ["Step Fix cannot run: builder runs on ollama."] } : t)) } as Setup;
    await mount({ suggest: null, setup: warned });
    await focusInput();
    await type(input(), "Fix it");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    expect($(".np-warning")?.textContent).toContain("Step Fix cannot run: builder runs on ollama.");
    expect($(".np-reason")?.textContent).toBe("Choose one repo");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await click($$('[role="option"]')[1]);
    expect($(".np-reason")?.textContent).toBe("Choose one repo");
  });

  it("starts with Cmd+Enter from the text field", async () => {
    const fake = await mount();
    await focusInput();
    await type(input(), "5xx on checkout");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    await press(search() ?? input(), "Enter", { metaKey: true });
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "start_item", workflowId: "builtin/emergency-investigator", repoIds: [], text: "5xx on checkout" }));
  });

  it("shows an error from start_item inline and keeps the draft", async () => {
    const fake = await mount({ commandReply: { ok: false, error: { code: "invalid_request", message: "a task needs at least one repo <b>now</b>" } } });
    await focusInput();
    await type(input(), "Fix the retry loop");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await click(start());
    expect(fake.command).toHaveBeenCalledTimes(1);
    expect($('.np-error[role="alert"]')?.textContent).toBe("✕Could not start the work: a task needs at least one repo <b>now</b>");
    expect($(".np-error b")).toBeNull();
    expect(input().value).toBe("Fix the retry loop");
    expect($(".np-body")).not.toBeNull();
    expect($(".drawer")).toBeNull();
    expect(start().disabled).toBe(false);
  });

  it("says when the engine is not connected", async () => {
    await mount({ commandReply: { ok: false, error: { code: "not_connected", message: "x" } } });
    await focusInput();
    await type(input(), "5xx on checkout");
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    await click(start());
    expect($(".np-error")?.textContent).toBe("✕Not connected to the engine. Try again when it is back.");
  });

  it("shows the new item in All work when the current view would hide it", async () => {
    const fake = await mount({ suggest: null });
    await click($$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === "Review code")!);
    expect($("main h1")?.textContent).toBe("Review code");
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Quick change"))!);
    await type(input(), "Fix the retry loop");
    await click(trigger("Repos"));
    await click($$('[role="option"]')[0]);
    await click(start());
    expect($("main h1")?.textContent).toBe("All work");
    await wait(0);
    await fake.pushItem(newItem);
    expect($('.pl-row[aria-current="true"] .pl-title')?.textContent).toBe("Fix the retry loop");
    expect($(".drawer h2")?.textContent).toBe("Fix the retry loop");
  });

  it("switches the status filter from Done to Active so the new item is not hidden", async () => {
    const fake = await mount({ suggest: null });
    const pressed = () => $$(".filter-bar .segmented-option").filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.getAttribute("data-value"));
    await click($(".filter-bar .segmented-option[data-value=\"done\"]"));
    expect(pressed()).toEqual(["done"]);
    await focusInput();
    await click(trigger("Workflow"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("Emergency investigator"))!);
    await type(input(), "5xx on checkout");
    await click(start());
    expect(fake.command).toHaveBeenCalledTimes(1);
    expect(pressed()).toEqual(["active"]);
  });
});

describe("opening New work", () => {
  const platform = (name: string) => vi.spyOn(navigator, "platform", "get").mockReturnValue(name);
  beforeEach(() => platform("MacIntel"));

  it("opens from '+ New work' and focuses the input", async () => {
    await mount();
    await click($(".new-work"));
    expect($(".new-work")?.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(input());
    expect($(".np-body")).not.toBeNull();
  });

  it("opens from Cmd+N on macOS, and keeps what was typed; Ctrl+N is not ours there", async () => {
    await mount();
    await press(document.body, "n", { ctrlKey: true });
    expect($(".np-body")).toBeNull();
    await press(document.body, "n", { metaKey: true });
    expect(document.activeElement).toBe(input());
    await type(input(), "draft");
    await press(input(), "Escape");
    await press(document.body, "n", { metaKey: true });
    expect(input().value).toBe("draft");
    expect($(".np-body")).not.toBeNull();
    // Cmd+Shift+N is not ours.
    await press(input(), "Escape");
    await press(document.body, "n", { metaKey: true, shiftKey: true });
    expect($(".np-body")).toBeNull();
  });

  it("opens from Ctrl+N elsewhere, and ignores Cmd+N", async () => {
    platform("Linux x86_64");
    await mount();
    await press(document.body, "n", { metaKey: true });
    expect($(".np-body")).toBeNull();
    await press(document.body, "n", { ctrlKey: true });
    expect(document.activeElement).toBe(input());
  });

  it("opens from Cmd+N with the sidebar closed", async () => {
    await mount();
    await click($('button[aria-label="Sidebar"]'));
    expect($("aside.panel")).toBeNull();
    await press(document.body, "n", { metaKey: true });
    expect(document.activeElement).toBe(input());
  });

  it("opens with the workflow of the row whose '+' was pressed", async () => {
    await mount();
    const button = plus("Start Plan and build");
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    await click(button);
    expect(trigger("Workflow").textContent).toBe("WorkflowPlan and build▾");
    expect(document.activeElement).toBe(input());
  });

  it("opens with the repo of a repo row's '+'", async () => {
    await mount();
    await click(plus("Quick task in checkout-web"));
    expect(trigger("Repos").textContent).toBe("Reposcheckout-web▾");
    expect(trigger("Workflow").textContent).toBe("WorkflowChoose…▾");
    // The "+" on another row changes only its own field.
    await click(plus("Start Quick change"));
    expect(trigger("Workflow").textContent).toBe("WorkflowQuick change▾");
    expect(trigger("Repos").textContent).toBe("Reposcheckout-web▾");
  });
});

describe("Escape and focus", () => {
  it("collapses on Escape and gives focus back to the '+' that opened it", async () => {
    await mount();
    const button = plus("Start Quick change");
    act(() => button.focus());
    await click(button);
    expect(document.activeElement).toBe(input());
    await press(input(), "Escape");
    expect($(".np-body")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("gives focus back to what had it before a click into the input", async () => {
    await mount();
    const toggle = $('button[aria-label="Sidebar"]') as HTMLElement;
    act(() => toggle.focus());
    await act(async () => input().dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: toggle })));
    await act(async () => {
      input().focus();
    });
    await press(input(), "Escape");
    expect($(".np-body")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("closes an open dropdown first, then collapses on the next Escape", async () => {
    await mount();
    await focusInput();
    await click(trigger("Repos"));
    await press(search(), "Escape");
    expect($('[role="listbox"]')).toBeNull();
    expect($(".np-body")).not.toBeNull();
    expect(document.activeElement).toBe(trigger("Repos"));
    await press(trigger("Repos"), "Escape");
    expect($(".np-body")).toBeNull();
  });

  it("does not close the item drawer when Escape only collapses the input", async () => {
    await mount();
    // A row that waits for you opens the full view, not the drawer.
    await click($$('.pl-row:not([data-state="needs_you"])')[0]);
    expect($(".drawer")).not.toBeNull();
    await focusInput();
    await press(input(), "Escape");
    expect($(".np-body")).toBeNull();
    expect($(".drawer")).not.toBeNull();
    await press(document.body, "Escape");
    expect($(".drawer")).toBeNull();
  });

  it("closes a dropdown on a click outside it", async () => {
    await mount();
    await focusInput();
    await click(trigger("Repos"));
    await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect($('[role="listbox"]')).toBeNull();
  });
});
