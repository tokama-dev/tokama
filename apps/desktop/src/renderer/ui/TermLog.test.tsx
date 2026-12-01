// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type TermRow, TermLog } from "./TermLog.js";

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

const HOSTILE = "<script>alert(1)</script> <a href=\"https://example.test\">x</a> \u001b[31mred";
const rows: TermRow[] = [
  { id: "a", tone: "say", time: "14:02:11", word: "says", text: HOSTILE },
  { id: "b", tone: "edit", time: "14:02:12", word: "± edit", text: "src/orders/list.ts", link: <button type="button">Diff →</button> },
];

const render = (over: Partial<Parameters<typeof TermLog>[0]> = {}) => {
  const onFollowingChange = vi.fn();
  act(() => root.render(<TermLog rows={rows} label="Build, live" following onFollowingChange={onFollowingChange} {...over} />));
  return onFollowingChange;
};
const body = () => container.querySelector(".term-body") as HTMLElement;
const scrollAway = () => {
  Object.defineProperty(body(), "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(body(), "clientHeight", { configurable: true, value: 100 });
  Object.defineProperty(body(), "scrollTop", { configurable: true, writable: true, value: 0 });
  act(() => void body().dispatchEvent(new Event("scroll")));
};

describe("TermLog", () => {
  it("is a named log with a time, a kind word, the text and the link of each row", () => {
    render();
    expect(body().getAttribute("role")).toBe("log");
    expect(body().getAttribute("aria-label")).toBe("Build, live");
    expect([...container.querySelectorAll(".term-row")].map((row) => [row.getAttribute("data-tone"), ...[".term-time", ".term-word", ".term-text", ".term-link"].map((selector) => row.querySelector(selector)?.textContent)])).toEqual([
      ["say", "14:02:11", "says", HOSTILE, ""],
      ["edit", "14:02:12", "± edit", "src/orders/list.ts", "Diff →"],
    ]);
  });

  it("draws the text as text: no element, no link, the escape character kept as it came", () => {
    render();
    const text = container.querySelector(".term-text")!;
    expect(text.textContent).toBe(HOSTILE);
    expect(text.children).toHaveLength(0);
    expect(container.querySelector("script, a")).toBeNull();
  });

  it("says when there is no row, and draws the foot", () => {
    render({ rows: [], empty: "No lines yet.", foot: <span>Ended</span> });
    expect(container.querySelector(".term-empty")?.textContent).toBe("No lines yet.");
    expect(container.querySelector(".term-foot")?.textContent).toBe("Ended");
  });

  it("tells the screen when the reader scrolls away from the end", () => {
    const onFollowingChange = render();
    scrollAway();
    expect(onFollowingChange).toHaveBeenCalledWith(false);
  });

  it("does not tell anything while the reader is not following", () => {
    const onFollowingChange = render({ following: false });
    scrollAway();
    expect(onFollowingChange).not.toHaveBeenCalled();
  });
});
