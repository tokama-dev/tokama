// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorChoices, OpenInEditorResult, TokamaBridge } from "../../shared/bridge.js";
import { EDITOR_OPTIONS } from "../testing/bridge.js";
import { OpenInEditor } from "./OpenInEditor.js";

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

const FRESH: EditorChoices = { options: EDITOR_OPTIONS, selected: "env", remembered: false };
const REMEMBERED: EditorChoices = { options: EDITOR_OPTIONS, selected: "found:sublime", remembered: true, name: "Sublime Text" };

function mount(choices: EditorChoices, open: OpenInEditorResult = { ok: true }, path: string | null = "src/receipt/format.js") {
  const getEditors = vi.fn<TokamaBridge["getEditors"]>(async () => choices);
  const openInEditor = vi.fn<TokamaBridge["openInEditor"]>(async () => open);
  act(() => root.render(<OpenInEditor bridge={{ getEditors, openInEditor }} itemId="item_x" path={path ?? undefined} />));
  return { getEditors, openInEditor };
}

const settle = () => act(async () => undefined);
const link = () => container.querySelector<HTMLElement>(".oie-link")!;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const dialog = () => container.querySelector("dialog");
const radios = () => [...container.querySelectorAll<HTMLInputElement>('dialog input[type="radio"]')];
const labels = () => [...container.querySelectorAll("dialog .oie-option")].map((el) => el.textContent);
const pickRow = (text: string) => act(async () => radios().find((radio) => radio.closest("label")?.textContent?.startsWith(text))!.click());
const button = (name: string) => [...container.querySelectorAll("dialog button")].find((el) => el.textContent === name);

describe("OpenInEditor", () => {
  it("says 'your editor' and has no arrow beside it until an editor is remembered", async () => {
    mount(FRESH);
    await settle();
    expect(link().textContent).toBe("Open in your editor ↗");
    expect(container.querySelector(".oie-more")).toBeNull();
  });

  it("the first click opens the picker with the first editor found chosen, and opens nothing yet", async () => {
    const { openInEditor } = mount(FRESH);
    await settle();
    await click(link());
    expect(dialog()?.open).toBe(true);
    expect(container.querySelector(".dlg-sub")?.textContent).toBe("src/receipt/format.js");
    expect(labels()).toEqual([
      "Your editor from $VISUALzed",
      "System text editoropens with the text editor your system uses",
      "Sublime Textfound on this computer",
      "Choose an app…pick any editor on this computer",
    ]);
    expect(radios().map((radio) => radio.checked)).toEqual([true, false, false, false]);
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("Open sends the row id and the path, never a command, closes the picker, and then the link names the editor", async () => {
    const { openInEditor, getEditors } = mount(FRESH);
    await settle();
    await click(link());
    await pickRow("Sublime Text");
    getEditors.mockResolvedValue(REMEMBERED);
    await click(button("Open"));
    expect(openInEditor).toHaveBeenCalledWith({ itemId: "item_x", path: "src/receipt/format.js", choice: "found:sublime" });
    expect(dialog()).toBeNull();
    expect(link().textContent).toBe("Open in Sublime Text ↗");
    expect(container.querySelector(".oie-more")?.getAttribute("aria-label")).toBe("Open with another editor");
  });

  it("Cancel closes the picker and opens nothing", async () => {
    const { openInEditor } = mount(FRESH);
    await settle();
    await click(link());
    await click(button("Cancel"));
    expect(dialog()).toBeNull();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("Escape closes the picker and does not reach the page behind it", async () => {
    mount(FRESH);
    await settle();
    await click(link());
    const onPage = vi.fn();
    document.addEventListener("keydown", onPage);
    await act(async () => dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    document.removeEventListener("keydown", onPage);
    expect(dialog()).toBeNull();
    expect(onPage).not.toHaveBeenCalled();
  });

  it("opens straight away in the remembered editor, with no picker, and names no path for a folder", async () => {
    const { openInEditor } = mount(REMEMBERED, { ok: true }, null);
    await settle();
    await click(link());
    expect(openInEditor).toHaveBeenCalledWith({ itemId: "item_x" });
    expect(dialog()).toBeNull();
  });

  it("when the remembered editor did not start, the picker comes back with the reason as text and the next editor chosen", async () => {
    const { openInEditor } = mount(REMEMBERED, { ok: false, message: "Sublime Text did not start: subl: command not found." });
    await settle();
    await click(link());
    expect(openInEditor).toHaveBeenCalledTimes(1);
    expect(container.querySelector('dialog [role="alert"]')?.textContent).toContain("Sublime Text did not start: subl: command not found. Choose another editor.");
    // The row after the failed one is chosen: Choose an app.
    expect(radios().map((radio) => radio.checked)).toEqual([false, false, false, true]);
  });

  it("the arrow opens the picker on the remembered editor without opening a file", async () => {
    const { openInEditor } = mount(REMEMBERED);
    await settle();
    await click(container.querySelector(".oie-more"));
    expect(radios().map((radio) => radio.checked)).toEqual([false, false, true, false]);
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("keeps the picker open without an error when the Choose an app dialog was closed", async () => {
    const { openInEditor } = mount(FRESH, { ok: false, message: "", cancelled: true });
    await settle();
    await click(link());
    await pickRow("Choose an app");
    await click(button("Open"));
    expect(openInEditor).toHaveBeenCalledWith({ itemId: "item_x", path: "src/receipt/format.js", choice: "choose" });
    expect(dialog()?.open).toBe(true);
    expect(container.querySelector('dialog [role="alert"]')).toBeNull();
  });

  it("shows the engine text of a failure as text, never as markup", async () => {
    mount(FRESH, { ok: false, message: "<img src=x onerror=alert(1)> did not start" });
    await settle();
    await click(link());
    await click(button("Open"));
    expect(container.querySelector("dialog img")).toBeNull();
    expect(container.querySelector('dialog [role="alert"]')?.textContent).toContain("<img src=x onerror=alert(1)> did not start");
  });

  it("is a button with a border for a note about a file that is not drawn", async () => {
    act(() => root.render(<OpenInEditor bridge={{ getEditors: async () => FRESH, openInEditor: async () => ({ ok: true }) }} itemId="item_x" path="logo.png" variant="button" />));
    await settle();
    expect(container.querySelector(".btn-secondary")?.textContent).toBe("Open in your editor ↗");
  });

  it("names the system's text editor for a folder as for a file", async () => {
    mount(FRESH, { ok: true }, null);
    await settle();
    await click(link());
    expect(labels()[1]).toMatch(/^System text editoropens/);
    expect(container.querySelector(".dlg-sub")?.textContent).toBe("the project folder");
  });
});
