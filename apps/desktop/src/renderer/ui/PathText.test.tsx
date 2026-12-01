// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathText } from "./PathText.js";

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

describe("PathText", () => {
  it("keeps the path as it is and offers a line break after each slash", () => {
    act(() => root.render(<PathText path="src/renderer/drawer/SaidNotes.tsx:12" />));
    expect(container.textContent).toBe("src/renderer/drawer/SaidNotes.tsx:12");
    expect(container.querySelectorAll("wbr")).toHaveLength(3);
    expect(container.innerHTML.startsWith("src/<wbr>renderer/")).toBe(true);
  });

  it("draws markup in a path as text", () => {
    act(() => root.render(<PathText path="<img src=x onerror=alert(1)>/a" />));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("<img src=x onerror=alert(1)>/a");
  });

  it("has no break for a name with no slash", () => {
    act(() => root.render(<PathText path="README.md" />));
    expect(container.querySelectorAll("wbr")).toHaveLength(0);
  });
});
