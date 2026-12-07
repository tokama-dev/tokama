// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnswerButton, forgetPulses } from "./AnswerButton.js";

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

describe("AnswerButton", () => {
  it("says the count in words and an arrow, and is the filled button", () => {
    act(() => root.render(<AnswerButton count={4} onClick={() => undefined} />));
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Answer 4→");
    expect(button.className).toContain("btn-primary");
    expect(button.querySelector('[aria-hidden="true"]')?.textContent).toBe("→");
  });

  it("names the item where several share a page, and calls back on a click", () => {
    const onClick = vi.fn();
    act(() => root.render(<AnswerButton count={1} context="Add order export endpoint" onClick={onClick} />));
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Answer 1: Add order export endpoint");
    act(() => button.click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("shows nothing for no question", () => {
    act(() => root.render(<AnswerButton count={0} onClick={() => undefined} />));
    expect(container.querySelector("button")).toBeNull();
  });

  it("pulses on the first arrival of its item only: a later mount (back from the full view, another page) is still", () => {
    forgetPulses();
    const draw = () => act(() => root.render(<AnswerButton count={2} pulseKey="item_a" onClick={() => undefined} />));
    draw();
    expect(container.querySelector("button")?.getAttribute("data-ring")).toBe("once");
    act(() => root.render(<span />));
    draw();
    expect(container.querySelector("button")?.hasAttribute("data-ring")).toBe(false);
    // Another question (another item, or a new question of the same item) pulses on its own arrival.
    act(() => root.render(<span />));
    act(() => root.render(<AnswerButton count={2} pulseKey="item_b" onClick={() => undefined} />));
    expect(container.querySelector("button")?.getAttribute("data-ring")).toBe("once");
  });

  it("a new question of the same item pulses again", () => {
    forgetPulses();
    const draw = (key: string) => act(() => root.render(<AnswerButton count={1} pulseKey={key} onClick={() => undefined} />));
    draw("item_d decision_1");
    act(() => root.render(<span />));
    draw("item_d decision_2");
    expect(container.querySelector("button")?.getAttribute("data-ring")).toBe("once");
  });

  it("a count that comes and goes on a mounted button keeps its pulse for the item's first showing", () => {
    forgetPulses();
    act(() => root.render(<AnswerButton count={0} pulseKey="item_c" onClick={() => undefined} />));
    act(() => root.render(<AnswerButton count={1} pulseKey="item_c" onClick={() => undefined} />));
    expect(container.querySelector("button")?.getAttribute("data-ring")).toBe("once");
  });

  // The pulse is CSS: the markup asks for one ring, the sheet runs it once and drops it under reduced motion.
  describe("its pulse", () => {
    const motion = readFileSync(join(import.meta.dirname, "motion.css"), "utf8");

    it("asks for the ring once", () => {
      act(() => root.render(<AnswerButton count={2} onClick={() => undefined} />));
      expect(container.querySelector("button")?.getAttribute("data-ring")).toBe("once");
      expect(motion).toMatch(/\[data-ring="once"\]\s*\{\s*animation-iteration-count:\s*1;/);
    });

    it("is off under reduced motion", () => {
      const reduced = motion.slice(motion.indexOf("@media (prefers-reduced-motion: reduce)"));
      expect(reduced).toMatch(/\[data-ring="once"\]/);
      expect(reduced).toMatch(/animation:\s*none/);
    });
  });
});
