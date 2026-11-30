// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCutNote, OutputText } from "./OutputText.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const READ_NOTE = "[This line was longer than Tokama reads (8 Mi characters). Its first 2,000 characters follow; the rest was not read.]";
const SHOWN_NOTE = "[One line here is 9.2 MB long, more than Tokama shows. Its last 2,000 characters follow. Open the file for all of it.]";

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

describe("isCutNote", () => {
  it("is true for the two lines Tokama writes, with a size in KB or MB", () => {
    expect(isCutNote(READ_NOTE)).toBe(true);
    expect(isCutNote(SHOWN_NOTE)).toBe(true);
    expect(isCutNote(SHOWN_NOTE.replace("9.2 MB", "96 KB"))).toBe(true);
  });

  it("is false for any other line, also one that starts the same or only holds the words", () => {
    expect(isCutNote("[One line here is big]")).toBe(false);
    expect(isCutNote(`${SHOWN_NOTE} and more`)).toBe(false);
    expect(isCutNote(` ${READ_NOTE}`)).toBe(false);
    expect(isCutNote(READ_NOTE.slice(1, -1))).toBe(false);
    expect(isCutNote("[One line here is 9.2 GB long, more than Tokama shows. Its last 2,000 characters follow. Open the file for all of it.]")).toBe(false);
  });
});

describe("OutputText", () => {
  it("shows the text unchanged in a pre, and draws only a note line in the muted class", () => {
    const text = `FAIL one\n${READ_NOTE}\n<img src=x onerror=alert(1)>\n${SHOWN_NOTE}`;
    act(() => root.render(<OutputText className="ck-lines" aria-label="Output" text={text} />));
    const pre = container.querySelector("pre")!;
    expect(pre.className).toBe("ck-lines");
    expect(pre.getAttribute("aria-label")).toBe("Output");
    expect(pre.textContent).toBe(text);
    expect([...pre.querySelectorAll(".out-note")].map((line) => line.textContent)).toEqual([READ_NOTE, SHOWN_NOTE]);
    expect(pre.querySelector("img")).toBeNull();
  });

  it("keeps empty lines and the line breaks between lines", () => {
    act(() => root.render(<OutputText text={"a\n\nb\n"} />));
    expect(container.querySelector("pre")?.textContent).toBe("a\n\nb\n");
    expect(container.querySelector(".out-note")).toBeNull();
  });
});
