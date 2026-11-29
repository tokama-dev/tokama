// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODEX_NOTE, CodexLine, CodexMark, CodexNote, showsCodexNote } from "./CodexNote.js";
import { TIP_CLOSE_MS, TIP_OPEN_MS } from "./useTip.js";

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

const bang = () => container.querySelector<HTMLButtonElement>("button.cx-bang")!;
const tip = () => container.querySelector('[role="tooltip"]');
const render = () => act(() => root.render(<CodexNote agent="Builder" />));
const fire = (target: Element, type: string) => act(() => void target.dispatchEvent(new Event(type, { bubbles: true })));
const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

describe("showsCodexNote", () => {
  it("is for an agent that edits on Codex CLI only", () => {
    expect(showsCodexNote("codex-cli", true)).toBe(true);
    expect(showsCodexNote("codex-cli", false)).toBe(false);
    expect(showsCodexNote("claude-code", true)).toBe(false);
    expect(showsCodexNote(undefined, true)).toBe(false);
  });
});

describe("CodexNote", () => {
  it("is a button named by the reason, closed until used", () => {
    render();
    expect(bang().getAttribute("aria-label")).toBe(CODEX_NOTE.label);
    expect(bang().textContent).toBe("!");
    expect(bang().getAttribute("aria-expanded")).toBe("false");
    expect(tip()).toBeNull();
  });

  it("opens at once on keyboard focus with the agent's name and what Tokama still enforces", async () => {
    render();
    fire(bang(), "focusin");
    const text = tip()?.textContent ?? "";
    expect(text).toContain(CODEX_NOTE.title);
    expect(text).toContain("When Builder edits code on Codex CLI, it can run any command, and the command can read files outside the worktree.");
    expect(text).toContain(CODEX_NOTE.same);
    for (const line of CODEX_NOTE.keeps) expect(text).toContain(line);
    expect(bang().getAttribute("aria-describedby")).toBe(tip()?.id);
    fire(bang(), "focusout");
    await wait(TIP_CLOSE_MS + 40);
    expect(tip()).toBeNull();
  });

  it("opens after the pointer rests on it and closes after it leaves", async () => {
    render();
    // React's enter and leave come from over and out events.
    act(() => void bang().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
    await wait(TIP_OPEN_MS + 40);
    expect(tip()).not.toBeNull();
    act(() => void bang().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    await wait(TIP_CLOSE_MS + 40);
    expect(tip()).toBeNull();
  });

  it("a click keeps it open after the pointer and the focus leave, until a second click", () => {
    render();
    act(() => bang().click());
    expect(tip()).not.toBeNull();
    fire(bang(), "focusout");
    act(() => void bang().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(tip()).not.toBeNull();
    expect(bang().getAttribute("aria-expanded")).toBe("true");
    act(() => bang().click());
    expect(tip()).toBeNull();
  });

  it("Escape closes a pinned one and is not passed on", () => {
    render();
    act(() => bang().click());
    const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => void document.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(true);
    expect(tip()).toBeNull();
  });

  it("a click elsewhere closes a pinned one; a click inside it does not", () => {
    render();
    act(() => bang().click());
    act(() => void tip()!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(tip()).not.toBeNull();
    act(() => void document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(tip()).toBeNull();
  });
});

describe("CodexMark and CodexLine", () => {
  it("the mark is text with the reason as its name, not a button", () => {
    act(() => root.render(<CodexMark />));
    const mark = container.querySelector(".cx-mark")!;
    expect(mark.tagName).toBe("SPAN");
    expect(mark.getAttribute("aria-label")).toBe(CODEX_NOTE.short);
    expect(container.querySelector("button")).toBeNull();
  });

  it("the line says it in one sentence", () => {
    act(() => root.render(<CodexLine />));
    expect(container.textContent).toBe(`!${CODEX_NOTE.short}`);
  });
});
