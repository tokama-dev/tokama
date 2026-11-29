// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Badge, StatusCounts } from "./Badge.js";
import { Pill } from "./Pill.js";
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
const render = (node: React.ReactNode) => act(() => root.render(node));

describe("Badge", () => {
  it("shows a count in its tone, 1 to 9 as it is, 9+ above 9, and nothing at zero", () => {
    render(<Badge count={4} tone="warn" />);
    expect(container.querySelector(".badge")?.textContent).toBe("4");
    expect(container.querySelector(".badge")?.getAttribute("data-tone")).toBe("warn");
    expect(container.querySelector(".badge")?.getAttribute("aria-hidden")).toBe("true");
    const shown = (count: number) => {
      render(<Badge count={count} tone="warn" />);
      return container.querySelector(".badge")?.textContent;
    };
    expect([1, 9, 10, 12, 120].map(shown)).toEqual(["1", "9", "9+", "9+", "9+"]);
    render(<Badge count={0} tone="warn" />);
    expect(container.querySelector(".badge")).toBeNull();
  });

  it("draws a meter's level in red, with a ! or a ✕ in place of the count", () => {
    render(<Badge count={1} tone="fail" symbol="✕" />);
    expect([container.querySelector(".badge")?.textContent, container.querySelector(".badge")?.getAttribute("data-tone"), container.querySelector(".badge")?.getAttribute("aria-hidden")]).toEqual(["✕", "fail", "true"]);
  });

  it("shows a ! instead of the count when given one", () => {
    render(<Badge count={1} tone="warn" symbol="!" />);
    expect(container.querySelector(".badge")?.textContent).toBe("!");
  });
});

describe("StatusCounts", () => {
  it("shows symbol and count per kind, says the words to screen readers and in the shared tooltip while the row has the pointer or focus", () => {
    render(
      <StatusCounts
        counts={[
          { kind: "needs", symbol: "⏸", count: 2, word: "need you" },
          { kind: "failed", symbol: "✕", count: 1, word: "failed" },
        ]}
      />,
    );
    const counts = [...container.querySelectorAll(".status-count")];
    expect(counts.map((el) => el.querySelector("[aria-hidden]")?.textContent)).toEqual(["⏸ 2", "✕ 1"]);
    expect(counts.map((el) => el.querySelector(".visually-hidden")?.textContent)).toEqual(["2 need you", "1 failed"]);
    expect(counts.map((el) => el.hasAttribute("title"))).toEqual([false, false]);
  });

  it("lets go of the pointer and the focus when the counts go, so no tooltip opens later by itself", () => {
    vi.useFakeTimers();
    const some = [{ kind: "needs", symbol: "⏸", count: 2, word: "need you" }] as const;
    render(
      <button type="button" className="host">
        <StatusCounts counts={some} />
      </button>,
    );
    const host = container.querySelector<HTMLElement>(".host")!;
    act(() => void host.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')).not.toBeNull();
    render(
      <button type="button" className="host">
        <StatusCounts counts={[]} />
      </button>,
    );
    act(() => void vi.advanceTimersByTime(TIP_CLOSE_MS + 10));
    render(
      <button type="button" className="host">
        <StatusCounts counts={some} />
      </button>,
    );
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    vi.useRealTimers();
  });

  it("opens the tooltip with the words while the pointer is on the row's button or the focus is in it, and not otherwise", () => {
    vi.useFakeTimers();
    render(
      <button type="button" className="host">
        <StatusCounts counts={[{ kind: "needs", symbol: "⏸", count: 2, word: "need you" }, { kind: "failed", symbol: "✕", count: 1, word: "failed" }]} />
      </button>,
    );
    const host = container.querySelector<HTMLElement>(".host")!;
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    act(() => void host.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("2 need you · 1 failed");
    act(() => void host.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    act(() => void vi.advanceTimersByTime(TIP_CLOSE_MS + 10));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    act(() => void host.dispatchEvent(new MouseEvent("mouseenter")));
    act(() => void vi.advanceTimersByTime(TIP_OPEN_MS + 10));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("2 need you · 1 failed");
    vi.useRealTimers();
  });

  it("renders nothing without counts", () => {
    render(<StatusCounts counts={[]} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("Pill", () => {
  it("is a text label, a code element for commands, with an accent and a round form", () => {
    render(
      <>
        <Pill>App Insights</Pill>
        <Pill as="code" tone="accent" round className="mono">
          pnpm test
        </Pill>
      </>,
    );
    const [plain, code] = [...container.querySelectorAll(".pill")];
    expect(plain?.tagName).toBe("SPAN");
    expect(plain?.hasAttribute("data-tone")).toBe(false);
    expect(code?.tagName).toBe("CODE");
    expect(code?.className).toBe("pill mono");
    expect(code?.getAttribute("data-tone")).toBe("accent");
    expect(code?.hasAttribute("data-round")).toBe(true);
  });
});
