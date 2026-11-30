// @vitest-environment happy-dom
import { SHARING_DIALOG_V1 } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SharingAnswerResult, WhatsNewInfo } from "../../shared/bridge.js";
import { DEFAULT_DESKTOP_STATE } from "../../shared/desktop-state.js";
import type { Note } from "../../shared/whats-new.js";
import { App } from "../App.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { NOW } from "../testing/sample.js";
import { LINE_MS } from "./words.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
});

const dialog = () => container.querySelector("dialog[aria-labelledby='sharing-question-title']");
const crashDialog = () => container.querySelector("dialog[aria-label='Tokama stopped unexpectedly']");
const line = () => container.querySelector(".sharing-line");
const buttons = () => [...(dialog()?.querySelectorAll("button") ?? [])];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const press = (key: string) => act(async () => void dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

type Sharing = { answer: "share" | "dont_share" | null; listVersion: number | null; asked: number };
const NOTE: Note = { version: "1.2.3", date: "2026-12-03", security: false, highlights: [{ title: "Sounds", text: "A soft chirp." }], fixes: 2 };
const CARD: WhatsNewInfo = { appVersion: "1.2.3", notes: [NOTE], due: { card: "1.2.3" } };

function start(sharing: Sharing = { answer: null, listVersion: null, asked: 0 }, options: { used?: boolean; crash?: boolean; available?: boolean; setSharing?: () => Promise<SharingAnswerResult>; card?: boolean } = {}) {
  const fake = fakeBridge(CONNECTED, {
    sharing: { available: options.available ?? true, listVersion: 1 },
    ...(options.setSharing !== undefined && { setSharing: options.setSharing }),
    ...(options.card === true && { whatsNew: CARD }),
    reply: (query): Reply | undefined => {
      if (query.type === "diagnostics_list") return { ok: true, data: { entries: options.crash === true ? [{ type: "crash" }] : [], truncated: false } };
      if (query.type !== "diagnostics_settings") return undefined;
      return { ok: true, data: { collect: true, crashWaiting: options.crash === true, sharing: { ...sharing, answeredAt: sharing.answer === null ? null : 1 }, supportId: null, sharingSince: null, pendingForget: [] } };
    },
    commandReply: () => ({ ok: true, data: null }),
  });
  const state = { ...DEFAULT_DESKTOP_STATE, getStarted: { done: options.used === true, lineClosed: false } };
  const show = () => act(async () => root.render(<App bridge={fake.bridge} now={NOW} initial={state} />));
  const setSharing = fake.bridge.setSharing as unknown as ReturnType<typeof vi.fn>;
  return { ...fake, show, setSharing };
}

describe("the sharing question", () => {
  it("asks on the first start with the pinned words, in four lines of what is shared, and counts the asking", async () => {
    const app = start();
    await app.show();
    const text = dialog()?.textContent ?? "";
    expect(dialog()?.querySelector("h2")?.textContent).toBe(SHARING_DIALOG_V1.title);
    for (const piece of [SHARING_DIALOG_V1.intro, SHARING_DIALOG_V1.sharedLabel, ...SHARING_DIALOG_V1.shared, SHARING_DIALOG_V1.neverLabel, SHARING_DIALOG_V1.never, SHARING_DIALOG_V1.closing, SHARING_DIALOG_V1.privacyLink]) {
      expect(text).toContain(piece);
    }
    expect(dialog()?.querySelectorAll(".sq-list li")).toHaveLength(4);
    expect(text).toContain("To report a problem, send your support id to hello@tokama.dev ↗. Do not post it in a public issue.");
    expect(dialog()?.querySelector("a[href='mailto:hello@tokama.dev']")).not.toBeNull();
    expect(text).not.toContain(SHARING_DIALOG_V1.updateNote);
    expect(app.command.mock.calls.filter(([command]) => (command as { asked?: true }).asked === true)).toHaveLength(1);
    expect(app.setSharing).not.toHaveBeenCalled();
  });

  it("shows the dialog only after the asking is stored, so a quit right after it appears keeps the count", async () => {
    const app = start();
    let stored!: () => void;
    app.command.mockImplementation(() => new Promise((done) => (stored = () => done({ ok: true, data: null }))));
    await app.show();
    expect(app.command).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    await act(async () => stored());
    expect(dialog()).not.toBeNull();
  });

  it("does not show the dialog when the asking is not stored, so it comes at the next start", async () => {
    for (const reply of [async () => ({ ok: false, error: { code: "timeout", message: "no reply" } }), async () => Promise.reject(new Error("gone"))]) {
      const app = start();
      app.command.mockImplementation(reply);
      await app.show();
      expect(app.command).toHaveBeenCalledTimes(1);
      expect(dialog()).toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it("has two outlined buttons of one kind and none focused: the focus is on the title", async () => {
    const app = start();
    await app.show();
    const [dontShare, share] = [...(dialog()?.querySelectorAll(".dlg-foot .btn") ?? [])];
    expect([dontShare?.textContent, share?.textContent]).toEqual([SHARING_DIALOG_V1.dontShare, SHARING_DIALOG_V1.share]);
    expect(dontShare?.className).toBe(share?.className);
    expect(dontShare?.classList.contains("btn-secondary")).toBe(true);
    expect(dontShare?.classList.contains("btn-primary")).toBe(false);
    expect(document.activeElement).toBe(dialog()?.querySelector("h2"));
    expect(document.activeElement?.tagName).toBe("H2");
    // The links go to the support address and to the privacy notice.
    const links = [...(dialog()?.querySelectorAll("a") ?? [])];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["mailto:hello@tokama.dev", "https://tokama.dev/privacy/"]);
  });

  it("adds the line on what changes for a user who used Tokama before sharing existed", async () => {
    const app = start(undefined, { used: true });
    await app.show();
    expect(dialog()?.querySelector(".sq-note")?.textContent).toBe(SHARING_DIALOG_V1.updateNote);
  });

  it("Share and Don't share send the answer, close the dialog and show the line, which goes after 8 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const app = start();
    await app.show();
    await click(buttons().find((b) => b.textContent === "Share"));
    expect(app.setSharing).toHaveBeenCalledWith("share");
    expect(dialog()).toBeNull();
    expect(line()?.textContent).toBe("✓Sharing is on. You can turn it off in Settings › Privacy.");
    expect(line()?.getAttribute("role")).toBe("status");
    await act(async () => void vi.advanceTimersByTime(LINE_MS - 1));
    expect(line()).not.toBeNull();
    await act(async () => void vi.advanceTimersByTime(1));
    expect(line()).toBeNull();
  });

  it.each([
    ["Don’t share", (): Promise<void> => click([...document.querySelectorAll("dialog button")].find((b) => b.textContent === "Don’t share"))],
    ["✕", (): Promise<void> => click(document.querySelector("dialog .dlg-close"))],
    ["Esc", (): Promise<void> => press("Escape")],
  ])("%s means Don't share", async (_name, act_) => {
    const app = start();
    await app.show();
    await act_();
    expect(app.setSharing).toHaveBeenCalledTimes(1);
    expect(app.setSharing).toHaveBeenCalledWith("dont_share");
    expect(dialog()).toBeNull();
    expect(line()?.textContent).toBe("–Nothing is shared. You can turn it on in Settings › Privacy.");
  });

  it("names what ✕ does", async () => {
    const app = start();
    await app.show();
    expect(document.querySelector("dialog .dlg-close")?.getAttribute("aria-label")).toBe("Close. Nothing is shared.");
  });

  it("does nothing on a click outside", async () => {
    const app = start();
    await app.show();
    await click(dialog());
    await act(async () => void dialog()?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(app.setSharing).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("stays when the answer could not be applied, and Esc works again", async () => {
    let calls = 0;
    const app = start(undefined, { setSharing: async () => (++calls === 1 ? { ok: false, reason: "failed" } : { ok: true }) });
    await app.show();
    await press("Escape");
    expect(dialog()).not.toBeNull();
    expect(line()).toBeNull();
    await press("Escape");
    expect(dialog()).toBeNull();
    expect(app.setSharing).toHaveBeenCalledTimes(2);
  });

  it("asks once more after a start with no answer, and never after that", async () => {
    await start({ answer: null, listVersion: null, asked: 1 }).show();
    expect(dialog()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await start({ answer: null, listVersion: null, asked: 2 }).show();
    expect(dialog()).toBeNull();
  });

  it("does not ask a user who answered, but asks a user who shares for an older list", async () => {
    await start({ answer: "dont_share", listVersion: null, asked: 0 }).show();
    expect(dialog()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await start({ answer: "share", listVersion: 1, asked: 0 }).show();
    expect(dialog()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    const older = start({ answer: "share", listVersion: 0, asked: 0 }, { used: true });
    await older.show();
    expect(dialog()).not.toBeNull();
    // A newer list is not the update that adds sharing: no line about what changes.
    expect(dialog()?.querySelector(".sq-note")).toBeNull();
  });

  it("is never asked with TOKAMA_TELEMETRY=0", async () => {
    const app = start(undefined, { available: false });
    await app.show();
    expect(dialog()).toBeNull();
    expect(app.command).not.toHaveBeenCalled();
  });

  it("does not stop the app when the settings cannot be read", async () => {
    const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "diagnostics_settings" ? { ok: false, error: { code: "unavailable", message: "no" } } : undefined) });
    await act(async () => root.render(<App bridge={fake.bridge} now={NOW} initial={DEFAULT_DESKTOP_STATE} />));
    expect(dialog()).toBeNull();
  });
});

describe("the order of the first start", () => {
  it("holds the crash prompt until the question is answered", async () => {
    const app = start(undefined, { crash: true });
    await app.show();
    expect(dialog()).not.toBeNull();
    expect(crashDialog()).toBeNull();
    await click(buttons().find((b) => b.textContent === "Don’t share"));
    expect(dialog()).toBeNull();
    expect(crashDialog()).not.toBeNull();
  });

  it("holds the What's new card until the question is answered", async () => {
    const app = start(undefined, { card: true });
    await app.show();
    expect(dialog()).not.toBeNull();
    expect(container.querySelector('aside [role="region"]')).toBeNull();
    await click(buttons().find((b) => b.textContent === "Share"));
    expect(container.querySelector('aside [role="region"]')).not.toBeNull();
  });

  it("shows both at once when there is nothing to ask", async () => {
    const app = start({ answer: "dont_share", listVersion: null, asked: 0 }, { crash: true, card: true });
    await app.show();
    expect(dialog()).toBeNull();
    expect(crashDialog()).not.toBeNull();
    expect(container.querySelector('aside [role="region"]')).not.toBeNull();
  });
});
