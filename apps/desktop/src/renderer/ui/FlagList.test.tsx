// @vitest-environment happy-dom
import type { Flag, FlagKind } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flagsView } from "../../shared/flag-words.js";
import { FlagLine, FlagList } from "./FlagList.js";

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

const flag = (kind: FlagKind, count: number, paths: string[], names?: string[]): Flag => ({ kind, count, paths, more: 0, ...(names !== undefined && { names }) });
const FOUR: Flag[] = [
  flag("tests_edited", 1, ["src/receipt/format.test.js"]),
  flag("checks_off", 2, ["src/receipt/format.js"]),
  flag("new_packages", 1, ["package.json"], ["left-pad 1.3.0"]),
  flag("deps", 2, ["package.json", "package-lock.json"]),
];
const rows = () => [...container.querySelectorAll(".flag-row")];

describe("FlagList", () => {
  it("draws each flag with its symbol, its words, what it names and its count, the ones that raise the risk first", () => {
    render(<FlagList view={flagsView({ files: 6, flags: FOUR })!} />);
    expect(container.querySelector("ul")?.getAttribute("aria-label")).toBe("Flags");
    expect(rows().map((row) => row.textContent)).toEqual([
      "!raises the risk: Checks switched off" + "src/receipt/format.js" + "2 lines",
      "!raises the risk: New packages" + "left-pad 1.3.0" + "1 package",
      "flag: Tests edited" + "src/receipt/format.test.js" + "1 file",
      "flag: Dependencies changed" + "package.json, package-lock.json" + "2 files",
    ]);
  });

  it("is a button for each flag when it can be picked: pressed for the picked one, and a click names the kind", () => {
    const onSelect = vi.fn();
    render(<FlagList view={flagsView({ files: 6, flags: FOUR })!} selected="checks_off" onSelect={onSelect} />);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.flag-row")];
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false"]);
    act(() => buttons[1]!.click());
    expect(onSelect).toHaveBeenCalledWith("new_packages");
  });

  it("draws no pressed state when no `selected` is given, and an unpressed one when it is given as undefined", () => {
    render(<FlagList view={flagsView({ files: 6, flags: FOUR })!} onSelect={vi.fn()} />);
    expect([...container.querySelectorAll("button.flag-row")].map((button) => button.getAttribute("aria-pressed"))).toEqual([null, null, null, null]);
    render(<FlagList view={flagsView({ files: 6, flags: FOUR })!} selected={undefined} onSelect={vi.fn()} />);
    expect([...container.querySelectorAll("button.flag-row")].map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "false", "false", "false"]);
  });

  it("is plain lines without a handler", () => {
    render(<FlagList view={flagsView({ files: 6, flags: FOUR })!} />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows six flags and then 'N more flags', which opens the rest", () => {
    const eight = ["ci", "tests_skipped", "snapshots", "test_config", "tokama_files", "migrations", "secrets", "sign_in"].map((kind) => flag(kind as FlagKind, 1, [`${kind}.txt`]));
    render(<FlagList view={flagsView({ files: 9, flags: eight })!} />);
    expect(rows()).toHaveLength(6);
    const more = [...container.querySelectorAll("button")].find((button) => button.textContent === "2 more flags")!;
    act(() => more.click());
    expect(rows()).toHaveLength(8);
    expect(container.textContent).not.toContain("more flags");
  });

  it("names three files and counts the rest", () => {
    render(<FlagList view={flagsView({ files: 30, flags: [{ ...flag("tests_edited", 25, ["a", "b", "c", "d", "e"]), more: 20 }] })!} />);
    expect(rows()[0]!.querySelector(".flag-named")?.textContent).toBe("a, b, c and 22 more");
  });

  it("draws a path as text and shows a control character as an escape", () => {
    render(<FlagList view={flagsView({ files: 1, flags: [flag("secrets", 1, ["<img src=x onerror=alert(1)>.env", "a\nb"])] })!} />);
    expect(container.querySelector("img")).toBeNull();
    expect(rows()[0]!.textContent).toContain("<img src=x onerror=alert(1)>.env");
    expect(rows()[0]!.textContent).toContain('"a\\nb"');
  });
});

describe("FlagLine", () => {
  it("is the short form: symbol, words and number for each flag, then 'N more flags'", () => {
    render(<FlagLine flags={flagsView({ files: 6, flags: FOUR }, 2)!.shown} more={2} />);
    expect([...container.querySelectorAll(".flag-item")].map((item) => item.textContent)).toEqual(["!raises the risk: Checks switched off2 lines", "!raises the risk: New packages1 package", "2 more flags"]);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("makes each flag a button when it can be picked", () => {
    const onSelect = vi.fn();
    render(<FlagLine flags={FOUR} more={0} onSelect={onSelect} />);
    act(() => container.querySelectorAll<HTMLButtonElement>("button")[2]!.click());
    expect(onSelect).toHaveBeenCalledWith("new_packages");
  });
});
