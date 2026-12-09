// @vitest-environment happy-dom
import { HELPER_LOCAL_ONLY } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { AI_SUGGESTIONS_TEXT, AiSuggestionsBox } from "./AiSuggestionsBox.js";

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

const ABOUT = "Proposes up to four check commands from the folder's file names and build files. Sends those names and files to your AI tool; asks you before the first send.";
const PICK = { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" };
const HELPER = { helperId: "suggest-checks", name: "Suggest checks", version: 3, where: "in Add repo", about: ABOUT, available: true, agent: PICK, sends: ["file names", "build files"] };
const result = (patch: Record<string, unknown> = {}) => ({ enabled: true, pick: PICK, helpers: [HELPER], ...patch });

async function mount(data: () => unknown, options: { commandReply?: (command: { type: string; on?: boolean }) => Reply; focusSwitch?: boolean; onOpenPrivacy?: () => void } = {}) {
  const fake = fakeBridge(CONNECTED, {
    reply: (query) => (query.type === "helpers" ? { ok: true, data: data() } : undefined),
    commandReply: (command) => options.commandReply?.(command as never) ?? { ok: true, data: { on: true } },
  });
  await act(async () => root.render(<AiSuggestionsBox bridge={fake.bridge} connection={CONNECTED} {...(options.focusSwitch === undefined ? {} : { focusSwitch: options.focusSwitch })} {...(options.onOpenPrivacy === undefined ? {} : { onOpenPrivacy: options.onOpenPrivacy })} />));
  return fake;
}

const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const text = () => container.textContent ?? "";
const switchButton = () => container.querySelector<HTMLButtonElement>("[role=switch]")!;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

describe("the AI suggestions box", () => {
  it("puts the switch in the heading row, named by the heading, with the words 'AI suggestions' shown once", async () => {
    await mount(() => result());
    const head = $(".ai-sug-head")!;
    expect([...head.children].map((el) => el.tagName)).toEqual(["H2", "SPAN"]);
    expect(head.contains(switchButton())).toBe(true);
    expect(switchButton().getAttribute("aria-labelledby")).toBe($("h2")!.id);
    expect(switchButton().getAttribute("aria-label")).toBeNull();
    expect(text().split("AI suggestions")).toHaveLength(2);
    // The order of the box: heading and switch, the line, Runs on, the list.
    expect([...$(".ai-sug")!.children].map((el) => el.className)).toEqual(["ai-sug-head", "ai-sug-line", "ai-sug-runs", "ai-sug-list"]);
  });

  it("shows the model in the mono font and names the list 'What AI suggestions do', each row with an icon and its place dim", async () => {
    await mount(() => result());
    expect($(".ai-sug-model")?.textContent).toBe("haiku");
    expect($(".ai-sug-list")?.getAttribute("aria-label")).toBe("What AI suggestions do");
    expect($(".ai-sug-item svg")).not.toBeNull();
    expect($(".ai-sug-item .ai-sug-where")?.textContent).toBe("· in Add repo");
  });

  it("shows the title, the line, the switch On with its word, the tool and model, and the list of helpers", async () => {
    await mount(() => result());
    expect($("h2")?.textContent).toBe("AI suggestions");
    expect(text()).toContain("Small AI jobs Tokama does for you when you click a button marked “with AI”. They use a small model on your AI tool, read only what the button says, and never change files.");
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
    expect(switchButton().textContent).toContain("On");
    expect($(".ai-sug-runs")?.textContent).toBe("Runs on Claude Code · haiku");
    expect([...container.querySelectorAll(".ai-sug-item")].map((row) => row.textContent)).toEqual(["Suggest checks · in Add repo"]);
  });

  it("opens the tooltip of a row on hover and on keyboard focus, with what it does and sends, and closes it on Escape", async () => {
    vi.useFakeTimers();
    try {
      await mount(() => result());
      const row = $(".ai-sug-item")!;
      expect($("[role=tooltip]")).toBeNull();
      await act(async () => row.dispatchEvent(new FocusEvent("focus")));
      await act(async () => row.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
      await act(async () => {
        row.dispatchEvent(new MouseEvent("mouseenter"));
        vi.advanceTimersByTime(300);
      });
      expect($("[role=tooltip]")?.textContent).toBe(ABOUT);
      expect(row.tabIndex).toBe(0);
      await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect($("[role=tooltip]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns the switch off with a command and reads the list again", async () => {
    let enabled = true;
    const fake = await mount(() => result({ enabled }), {
      commandReply: () => {
        enabled = false;
        return { ok: true, data: { on: false } };
      },
    });
    await click(switchButton());
    expect(fake.command).toHaveBeenCalledWith({ type: "set_ai_suggestions", on: false });
    expect(switchButton().getAttribute("aria-checked")).toBe("false");
    expect(switchButton().textContent).toContain("Off");
  });

  it("says why when the change is refused, and keeps the switch as it was", async () => {
    await mount(() => result(), { commandReply: () => ({ ok: false, error: { code: "write_failed", message: "Tokama could not save the setting: disk full" } }) });
    await click(switchButton());
    expect($("[role=alert]")?.textContent).toBe(`${AI_SUGGESTIONS_TEXT.failed} Tokama could not save the setting: disk full`);
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
  });

  it("says 'No AI tool ready' when no tool was picked, and keeps the switch's value", async () => {
    await mount(() => result({ pick: undefined, helpers: [{ ...HELPER, available: false, problem: "No AI tool ready. Install Claude Code or Codex CLI and log in, then try again.", agent: undefined }] }));
    expect($(".ai-sug-runs")?.textContent).toBe("Runs on No AI tool ready");
    expect(switchButton().getAttribute("aria-checked")).toBe("true");
  });

  it("says Off in Local AI only, with a link to Settings > Privacy, when local-only mode took the pick away", async () => {
    const onOpenPrivacy = vi.fn();
    await mount(() => result({ pick: undefined, helpers: [{ ...HELPER, available: false, problem: HELPER_LOCAL_ONLY, agent: undefined }] }), { onOpenPrivacy });
    expect($(".ai-sug-runs")?.textContent).toBe("Runs on Off in Local AI only · needs a cloud AI tool · Settings › Privacy");
    await click(container.querySelector(".ai-sug-runs button"));
    expect(onOpenPrivacy).toHaveBeenCalled();
  });

  it("shows nothing but the switch's word changing when it is Off", async () => {
    await mount(() => result({ enabled: false, helpers: [{ ...HELPER, available: false, problem: "AI suggestions are off" }] }));
    expect(switchButton().textContent).toContain("Off");
    expect($(".ai-sug-runs")?.textContent).toBe("Runs on Claude Code · haiku");
    expect($(".ai-sug-item")?.textContent).toBe("Suggest checks · in Add repo");
  });

  it("puts the focus on the switch when a greyed button sent the person here", async () => {
    await mount(() => result(), { focusSwitch: true });
    expect(document.activeElement).toBe(switchButton());
  });

  it("reads the box again when the engine says the setup changed", async () => {
    let enabled = true;
    const fake = await mount(() => result({ enabled }));
    enabled = false;
    await fake.pushEvent({ type: "setup_changed" } as never);
    expect(switchButton().getAttribute("aria-checked")).toBe("false");
  });
});
