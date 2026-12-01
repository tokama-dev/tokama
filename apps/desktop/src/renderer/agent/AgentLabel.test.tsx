// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TIP_CLOSE_MS, TIP_OPEN_MS } from "../ui/useTip.js";
import type { AgentInfo } from "./agent-info.js";
import { AgentLabel, type AgentLabelProps } from "./AgentLabel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const BUILTIN: AgentInfo = {
  id: "builder",
  name: "Builder",
  hue: 2,
  icon: "hammer",
  model: "sonnet",
  cliId: "claude-code",
  access: { owner: "builtin", repoId: undefined, role: "You make the change the plan describes, in the worktree.", edit: true, shell: true, web: false },
};
const REPO: AgentInfo = {
  id: "orders-builder",
  name: "Orders builder",
  hue: 1,
  icon: undefined,
  model: "opus",
  cliId: "claude-code",
  access: { owner: "repo", repoId: "orders-api", role: undefined, edit: true, shell: true, web: true },
};

const render = (info: AgentInfo, onOpen?: AgentLabelProps["onOpen"]) => act(() => root.render(<AgentLabel info={info} {...(onOpen !== undefined && { onOpen })} />));
const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const tip = () => $('[role="tooltip"]');
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const fire = (target: Element, type: "mouseover" | "mouseout" | "focusin" | "focusout") => act(() => void target.dispatchEvent(new (type.startsWith("focus") ? FocusEvent : MouseEvent)(type, { bubbles: true, relatedTarget: document.body })));
/** The text of an element as a reader hears it: each text node apart, so boxes that sit side by side do not run together. */
const words = (el: Element | null) => {
  if (el === null) return undefined;
  const parts: string[] = [];
  const walk = (node: Node) => (node.nodeType === Node.TEXT_NODE ? parts.push(node.textContent ?? "") : node.childNodes.forEach(walk));
  walk(el);
  return parts.join(" ").replace(/\s+/g, " ").replace(/ ,/g, ",").trim();
};

describe("AgentLabel", () => {
  it("shows the name and the model, with no tooltip until hovered or focused", () => {
    render(BUILTIN);
    expect(words($(".al-button"))).toBe("Builder · sonnet");
    expect(tip()).toBeNull();
  });

  it("marks the agent by its own icon in the round ring, never by a mark of its tool", () => {
    render(BUILTIN);
    expect($(".al .ag-ring svg")).not.toBeNull();
    expect($(".al .backend-mono, .al img")).toBeNull();
  });

  it("shows the model and the official icon of the tool in the tooltip, and no note for an agent that edits on Codex CLI", () => {
    render({ ...BUILTIN, cliId: "codex-cli", model: "gpt-5-codex" });
    act(() => $(".al-button")!.focus());
    expect(words($(".al-run"))).toBe("gpt-5-codex");
    expect($(".al-run img")?.getAttribute("alt")).toBe("Codex CLI");
    expect(words($(".al-may"))).toBe("May edits · runs commands · no web");
  });

  it("shows the exact model the tool reported in the tooltip only, next to the name the agent is set to", () => {
    render({ ...BUILTIN, reportedModel: "claude-sonnet-5-5" });
    expect(words($(".al-button"))).toBe("Builder · sonnet");
    act(() => $(".al-button")!.focus());
    expect(words($(".al-run"))).toBe("sonnet ran as claude-sonnet-5-5");
  });

  it("shows the set name alone when no model was reported, or the report equals it", () => {
    render(BUILTIN);
    act(() => $(".al-button")!.focus());
    expect(words($(".al-run"))).toBe("sonnet");
    render({ ...BUILTIN, reportedModel: "sonnet" });
    expect(words($(".al-run"))).toBe("sonnet");
  });

  it("leaves the model out when it is not known", () => {
    render({ ...BUILTIN, model: undefined, cliId: undefined, access: undefined });
    expect(words($(".al-button"))).toBe("Builder");
  });

  it("opens after the pointer rests and closes after it has been away, without flicker on a quick leave and enter", () => {
    render(BUILTIN);
    const label = $(".al")!;
    fire(label, "mouseover");
    wait(TIP_OPEN_MS - 1);
    expect(tip()).toBeNull();
    wait(1);
    expect(tip()).not.toBeNull();
    // The pointer crosses the gap to the tooltip: a leave and an enter within the close delay change nothing.
    fire(label, "mouseout");
    wait(TIP_CLOSE_MS / 4);
    fire(tip()!, "mouseover");
    wait(TIP_CLOSE_MS);
    expect(tip()).not.toBeNull();
    fire(tip()!, "mouseout");
    wait(TIP_CLOSE_MS);
    expect(tip()).toBeNull();
  });

  it("opens at once on keyboard focus, describes the label, and closes on Escape with focus kept on the label", () => {
    render(BUILTIN);
    const button = $(".al-button")!;
    act(() => button.focus());
    expect(tip()).not.toBeNull();
    expect(button.getAttribute("aria-describedby")).toBe(tip()!.id);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => void document.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(tip()).toBeNull();
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it("returns focus to the label when Escape closes the tooltip while focus is on its link", () => {
    render(BUILTIN, () => undefined);
    const button = $(".al-button")!;
    act(() => button.focus());
    act(() => $(".al-open")!.focus());
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(tip()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("does nothing on Escape while the tooltip is closed", () => {
    render(BUILTIN);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => void document.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(false);
  });

  it("says who owns the agent, what it runs on and what it may do, with the first line of its role", () => {
    render(BUILTIN);
    act(() => $(".al-button")!.focus());
    expect(words($(".al-head"))).toBe("Builder built-in");
    expect(words($(".al-run"))).toBe("sonnet");
    expect($(".al-run img")?.getAttribute("alt")).toBe("Claude Code");
    expect($(".al-run img")?.getAttribute("title")).toBe("Claude Code");
    expect(words($(".al-may"))).toBe("May edits · runs commands · no web");
    expect(words($(".al-role"))).toBe("“You make the change the plan describes, in the worktree.”");
  });

  it("names the repo that shares a repo agent, and shows its commands and web access in amber with their words", () => {
    render(REPO);
    act(() => $(".al-button")!.focus());
    expect(words($(".al-owner"))).toBe("repo orders-api");
    expect(words($(".al-may"))).toBe("May edits · runs commands · web");
    const amber = [...container.querySelectorAll(".al-can[data-extra]")].map((el) => words(el));
    expect(amber).toEqual(["runs commands", "web"]);
    // Every amber part has an icon as well as its words.
    expect([...container.querySelectorAll(".al-can[data-extra]")].every((el) => el.querySelector("svg") !== null)).toBe(true);
    expect($(".al-role")).toBeNull();
  });

  it("does not colour a built-in agent's commands and web access", () => {
    render({ ...BUILTIN, access: { ...BUILTIN.access!, web: true } });
    act(() => $(".al-button")!.focus());
    expect(container.querySelector(".al-can[data-extra]")).toBeNull();
  });

  it("says what an agent with the shell off and no web may do, in the three fixed words", () => {
    render({ ...BUILTIN, access: { ...BUILTIN.access!, owner: "personal", edit: false, shell: false } });
    act(() => $(".al-button")!.focus());
    expect(words($(".al-owner"))).toBe("personal");
    expect(words($(".al-may"))).toBe("May reads · no commands · no web");
    expect($(".al-run .al-cli .backend-mark")).not.toBeNull();
    expect($(".al-button .backend-mark, .al-button .backend-mono")).toBeNull();
  });

  it("warns that Codex CLI cannot turn its shell off, and says nothing of it for Claude Code or a shell that is on", () => {
    // The engine reports the shell as on (it is), and says the file asked for off.
    render({ ...BUILTIN, cliId: "codex-cli", access: { ...BUILTIN.access!, shell: true, shellForcedOn: true } });
    act(() => $(".al-button")!.focus());
    expect(words($(".al-warn"))).toBe("! Codex CLI can't turn its shell off. This agent will run with shell on.");
    render({ ...BUILTIN, access: { ...BUILTIN.access!, shell: false } });
    expect($(".al-warn")).toBeNull();
    render({ ...BUILTIN, cliId: "codex-cli" });
    expect($(".al-warn")).toBeNull();
  });

  it("says an agent with the shell and the web on may run commands and use the web", () => {
    render({ ...BUILTIN, access: { ...BUILTIN.access!, web: true } });
    act(() => $(".al-button")!.focus());
    expect(words($(".al-may"))).toBe("May edits · runs commands · web");
  });


  it("shows only what it knows when the engine could not resolve the agent for the step", () => {
    render({ ...BUILTIN, access: undefined });
    act(() => $(".al-button")!.focus());
    expect(words(tip())).toBe("Builder sonnet");
  });

  it("renders engine text as text, never as markup", () => {
    render({ ...BUILTIN, name: "<b>Builder</b>", access: { ...BUILTIN.access!, role: "<img src=x onerror=alert(1)>" } });
    act(() => $(".al-button")!.focus());
    expect(container.querySelector("b:not(.al-name), img:not(.backend-mark), i")).toBeNull();
    expect(words($(".al-role"))).toBe("“<img src=x onerror=alert(1)>”");
  });

  it("links to the agent in Settings only when it is told how, and names the agent it means", () => {
    render(REPO);
    act(() => $(".al-button")!.focus());
    expect($(".al-open")).toBeNull();
    act(() => void $(".al-button")!.blur());
    wait(TIP_CLOSE_MS);
    const onOpen = vi.fn();
    render(REPO, onOpen);
    act(() => $(".al-button")!.focus());
    expect($(".al-open")?.textContent).toBe("Open in Settings →");
    act(() => $(".al-open")!.click());
    expect(onOpen).toHaveBeenCalledWith({ id: "orders-builder", owner: "repo", repoId: "orders-api" });
  });
});
