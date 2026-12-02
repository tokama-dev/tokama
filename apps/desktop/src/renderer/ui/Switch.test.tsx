// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Switch } from "./Switch.js";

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

const button = () => container.querySelector<HTMLButtonElement>("[role=switch]")!;

describe("Switch", () => {
  it("shows its label and is named by it", () => {
    act(() => root.render(<Switch label="Shell" on onFlip={() => undefined} />));
    const label = container.querySelector(".switch > span")!;
    expect(label.textContent).toBe("Shell");
    expect(button().getAttribute("aria-labelledby")).toBe(label.id);
    expect(button().textContent).toContain("On");
  });

  it("is named by a heading next to it with labelledBy, and shows no label of its own", () => {
    act(() =>
      root.render(
        <div>
          <h2 id="title">AI suggestions</h2>
          <Switch labelledBy="title" on={false} onFlip={() => undefined} />
        </div>,
      ),
    );
    expect(container.querySelector(".switch > span")).toBeNull();
    expect(button().getAttribute("aria-labelledby")).toBe("title");
    expect(button().textContent).toContain("Off");
  });

  it("flips on a click", () => {
    const onFlip = vi.fn();
    act(() => root.render(<Switch label="Web" on={false} onFlip={onFlip} />));
    act(() => button().click());
    expect(onFlip).toHaveBeenCalledOnce();
  });
});
