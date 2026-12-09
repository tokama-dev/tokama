// @vitest-environment happy-dom
import { type DiagnosticEntry, DiagnosticEntrySchema, type DiagnosticsSettings, entryText, sampleEvents, SupportIdSchema } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionState, DiagnosticsItem, DiagnosticsSendResult, SharingAnswerResult, SharingInfo, SharingSendResult, SharingStatus } from "../../shared/bridge.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { NOW } from "../testing/sample.js";
import { DiagnosticsPage } from "./DiagnosticsPage.js";
import { STATUS_EVERY_MS } from "./useDiagnostics.js";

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

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (name: string) => $$("button").find((b) => b.textContent === name) as HTMLButtonElement | undefined;
const HOUR = 60 * 60 * 1000;

const envelope = {
  schemaVersion: 2,
  sessionId: "session_00000000-0000-7000-8000-000000000002",
  appVersion: "0.1.0",
  engineVersion: "0.1.0",
};
const id = (n: number) => `diag_00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const make = (n: number, ago: number, body: object): DiagnosticsItem => {
  const entry: DiagnosticEntry = DiagnosticEntrySchema.parse({ ...envelope, id: id(n), at: NOW - ago, ...body });
  return { entry, text: entryText(entry) };
};
const ITEMS: DiagnosticsItem[] = [
  make(1, HOUR, { type: "error", source: "engine", where: "request", name: "TypeError", fingerprint: "0123456789abcdef", stack: "TypeError: <b>not html</b>\n    at run (<path>/engine.js:1:1)" }),
  make(2, 2 * HOUR, { type: "warning", source: "renderer", code: "renderer_unresponsive" }),
  make(3, 3 * HOUR, { type: "crash", source: "engine", kind: "unclean_exit" }),
  make(4, 3 * 24 * HOUR, { type: "usage", day: "2025-10-17", counts: [{ action: "approve", count: 2 }] }),
];

const SUPPORT_ID = SupportIdSchema.parse("support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60");
/** Sharing on since 14:02 today, with the first id in use. */
const SHARING_SINCE = NOW - HOUR + 2 * 60 * 1000;
const SHARING_ON: Partial<DiagnosticsSettings> = { sharing: { answer: "share", listVersion: 1, answeredAt: SHARING_SINCE, asked: 0 }, supportId: SUPPORT_ID, sharingSince: SHARING_SINCE, canIncludeEarlier: false };

interface RenderOptions {
  items?: DiagnosticsItem[];
  collect?: boolean;
  connection?: ConnectionState;
  send?: () => Promise<DiagnosticsSendResult>;
  /** Overrides of the diagnostics settings, such as SHARING_ON. */
  settings?: Partial<DiagnosticsSettings>;
  sharingStatus?: SharingStatus;
  sendNow?: () => Promise<SharingSendResult>;
  includeEarlier?: () => Promise<SharingAnswerResult>;
  info?: SharingInfo;
  onOpenPrivacy?: () => void;
}

function render(options: RenderOptions = {}) {
  let items = options.items ?? ITEMS;
  let collect = options.collect ?? true;
  const fake = fakeBridge(options.connection ?? CONNECTED, {
    loadDiagnostics: async () => ({ ok: true, items }),
    ...(options.sharingStatus !== undefined && { sharingStatus: options.sharingStatus }),
    ...(options.sendNow !== undefined && { sendSharingNow: options.sendNow }),
    ...(options.includeEarlier !== undefined && { includeEarlier: options.includeEarlier }),
    ...(options.info !== undefined && { sharing: options.info }),
    reply: (query): Reply | undefined =>
      query.type === "diagnostics_settings"
        ? { ok: true, data: { collect, crashWaiting: false, sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 }, supportId: null, sharingSince: null, canIncludeEarlier: false, pendingForget: [], ...options.settings } }
        : undefined,
    commandReply: (command) => {
      const c = command as { type: string; collect?: boolean; all?: true };
      if (c.type === "diagnostics_settings" && c.collect !== undefined) collect = c.collect;
      if (c.type === "diagnostics_delete") items = [];
      return { ok: true, data: null };
    },
    ...(options.send !== undefined && { sendDiagnostics: options.send }),
    saveDiagnostics: async () => ({ ok: true }),
  });
  const setItems = (next: DiagnosticsItem[]) => (items = next);
  return { ...fake, setItems, show: () => act(async () => root.render(<DiagnosticsPage bridge={fake.bridge} connection={options.connection ?? CONNECTED} now={NOW} {...(options.onOpenPrivacy !== undefined && { onOpenPrivacy: options.onOpenPrivacy })} />)) };
}

describe("DiagnosticsPage", () => {
  it("lists the entries with time, type and summary, and shows the exact text of the chosen one as text", async () => {
    const page = render();
    await page.show();
    expect($("h1")?.textContent).toBe("Diagnostics");
    expect(container.textContent).toContain("Kept on this computer: last 30 days, up to 2 MB.");
    expect(container.textContent).toContain("What you read here is exactly what is sent.");
    const rows = $$(".dg-entry");
    // Last 7 days: all four; sharing is off, so the Sent column is empty.
    expect(rows.map((row) => row.textContent)).toEqual([
      "Today 14:00ErrorTypeError in the engine, while answering a request",
      "Today 13:00WarningThe window stopped answering for a while",
      "Today 12:00ErrorEngine stopped unexpectedly",
      "Fri 17 OctUsageDaily usage summary for 17 Oct",
    ]);
    expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
    expect($(".dg-exact")?.textContent).toBe("Exactly what is sent");
    expect($(".dg-text")?.textContent).toBe(ITEMS[0]?.text);
    expect($(".dg-text b")).toBeNull();
    await click(rows[3]);
    expect($(".dg-detail-title")?.textContent).toBe("Daily usage summary for 17 Oct");
    expect($(".dg-text")?.textContent).toBe(ITEMS[3]?.text);
    expect($(".dg-size")?.textContent).toMatch(/^\d+\.\d KB$/);
  });

  it("filters only the view: crashes count as errors, and Send all still names every entry", async () => {
    const page = render();
    await page.show();
    expect($$(".segmented-option").map((b) => b.textContent)).toEqual(["✓All4", "Agent run0", "Error2", "Warning1", "Usage1"]);
    expect(container.textContent).toContain("Filters only change what you see; Send all sends everything.");
    await click($$(".segmented-option")[2]);
    expect($$(".dg-entry").map((row) => row.querySelector(".dg-summary")?.textContent)).toEqual(["TypeError in the engine, while answering a request", "Engine stopped unexpectedly"]);
    await act(async () => {
      const select = $(".dg-date select") as HTMLSelectElement;
      select.value = "today";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click($$(".segmented-option")[0]);
    expect($$(".dg-entry")).toHaveLength(3);
    expect(button("Send all (4)")).toBeDefined();
    await click(button("Send all (4)"));
    expect(page.bridge.sendDiagnostics).toHaveBeenCalledWith(ITEMS.map((item) => item.entry.id));
  });

  it("disables the buttons while sending, then says the entries were sent and removed", async () => {
    let finish: (result: DiagnosticsSendResult) => void = () => undefined;
    const page = render({ send: () => new Promise((resolve) => (finish = resolve)) });
    await page.show();
    await click(button("Send all (4)"));
    expect($(".dg-status")?.textContent).toBe("◐Sending all 4 entries…");
    expect(["Send all (4)", "Clear all", "Save as file…"].map((name) => button(name)?.disabled)).toEqual([true, true, true]);
    page.setItems([]);
    await act(async () => finish({ ok: true, sent: 4, reports: ["rep_1"] }));
    // Sharing is off: the result ends with the report id and a Copy button.
    expect($(".dg-status")?.textContent).toBe("✓Sent 4 entries. They were removed from this computer.Report idrep_1CopySend this id to hello@tokama.dev ↗ when you report a problem. Do not post it in a public issue.");
    expect($(".dg-status a")?.getAttribute("href")).toBe("mailto:hello@tokama.dev");
    expect($(".dg-report")?.textContent).toBe("rep_1");
    expect(button("Send all (0)")?.disabled).toBe(true);
    expect(container.textContent).toContain("Nothing waiting");
  });

  it("says why a send failed, keeps everything, and lets you try again", async () => {
    const page = render({ send: async () => ({ ok: false, reason: "timeout", count: 4 }) });
    await page.show();
    await click(button("Send all (4)"));
    expect($(".dg-status")?.textContent).toBe("✕Couldn’t send 4 entries. tokama.dev didn’t answer within 30 seconds. They are kept here.");
    expect($$(".dg-entry")).toHaveLength(4);
    expect(button("Send all (4)")?.disabled).toBe(false);
  });

  it.each([
    [{ reason: "rate_limited" }, "tokama.dev has too many reports right now; try again in a minute."],
    [{ reason: "busy_today" }, "The server is busy today; try tomorrow."],
    [{ reason: "rejected", detail: "entries[0].code: not a known code" }, "tokama.dev didn’t accept them: entries[0].code: not a known code."],
    [{ reason: "network" }, "tokama.dev couldn’t be reached. Check the connection."],
  ] as const)("says in plain words why the receiver refused: %j", async (failure, words) => {
    const page = render({ send: async () => ({ ok: false, count: 1, ...failure }), items: [ITEMS[0]!] });
    await page.show();
    await click(button("Send all (1)"));
    expect($(".dg-status")?.textContent).toBe(`✕Couldn’t send 1 entry. ${words} It is kept here.`);
    expect($$(".dg-entry")).toHaveLength(1);
  });

  it("says when sent entries could not be removed from this machine", async () => {
    const page = render({ send: async () => ({ ok: true, sent: 4, kept: 4, reports: ["rep_1"] }) });
    await page.show();
    await click(button("Send all (4)"));
    expect($(".dg-status")?.textContent).toContain("✓Sent 4 entries. 4 entries couldn’t be removed from this computer and may be sent again.");
    expect($$(".dg-entry")).toHaveLength(4);
  });

  it("clears every entry with one click, and saves every entry to a file", async () => {
    const page = render();
    await page.show();
    await click(button("Save as file…"));
    expect(page.bridge.saveDiagnostics).toHaveBeenCalledWith(ITEMS.map((item) => item.entry.id));
    await click(button("Clear all"));
    expect(page.command).toHaveBeenCalledWith({ type: "diagnostics_delete", all: true });
    expect(container.textContent).toContain("Nothing waiting");
  });

  it("shows Nothing waiting with only the switch when no entry waits", async () => {
    const page = render({ items: [] });
    await page.show();
    expect($(".dg-empty .empty-state-title")?.textContent).toBe("Nothing waiting");
    expect(container.textContent).toContain("New errors, warnings and the daily usage summary show up here.");
    expect($(".dg-filters")).toBeNull();
    expect(button("Send all (0)")).toBeUndefined();
    expect($("[role=switch]")).not.toBeNull();
  });

  it("reflects the collect switch and flips it through the engine", async () => {
    const page = render({ collect: false });
    await page.show();
    const sw = () => $("[role=switch]") as HTMLButtonElement;
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(sw().textContent).toBe("Off");
    expect(document.getElementById(sw().getAttribute("aria-labelledby")!)?.textContent).toBe("Collect diagnostics");
    await click(sw());
    expect(page.command).toHaveBeenCalledWith({ type: "diagnostics_settings", collect: true });
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect(sw().textContent).toBe("On");
    // Collecting off still lists, sends and clears what waits.
    expect(button("Send all (4)")?.disabled).toBe(false);
  });

  it("offers nothing to send while the engine is not running", async () => {
    const failed: ConnectionState = { status: "failed", reason: "no node", logPath: "/tmp/engine.log", logTail: [] };
    const page = render({ connection: failed });
    await page.show();
    expect(container.textContent).toContain("The engine is not available");
    expect(button("Send all (4)")).toBeUndefined();
    expect(button("Clear all")).toBeUndefined();
    expect(page.bridge.loadDiagnostics).not.toHaveBeenCalled();
  });

  it("loads again when entries change", async () => {
    const page = render({ items: [] });
    await page.show();
    page.setItems([ITEMS[1]!]);
    await page.pushEvent({ type: "diagnostics_changed" });
    expect($$(".dg-entry")).toHaveLength(1);
  });

  it("sharing off: the line says so with a link to Settings > Privacy, Send all stays filled, and the Sent column is empty", async () => {
    let opened = 0;
    const page = render({ onOpenPrivacy: () => opened++ });
    await page.show();
    expect($(".dg-line")?.textContent).toBe("–Sharing is off. Nothing is sent until you press Send all.Turn on sharing in Settings › Privacy");
    await click(button("Turn on sharing in Settings › Privacy"));
    expect(opened).toBe(1);
    expect(button("Send all (4)")?.className).toContain("btn-primary");
    expect(button("Send now (0 waiting)")).toBeUndefined();
    expect($$(".dg-sent").map((cell) => cell.textContent)).toEqual(["", "", "", ""]);
    expect($("[role=switch]")).not.toBeNull();
  });

  it("sharing off: entries a send took stay listed with their time, and Send all counts and sends only the others", async () => {
    const sent: DiagnosticsItem = { ...ITEMS[3]!, mark: { state: "sent", at: NOW - 25 * 60_000 } };
    const page = render({ items: [ITEMS[0]!, sent] });
    await page.show();
    expect($$(".dg-sent").map((cell) => cell.textContent)).toEqual(["", "✓Sent 14:35"]);
    expect(button("Send all (1)")).toBeDefined();
    await click(button("Send all (1)"));
    expect(page.bridge.sendDiagnostics).toHaveBeenCalledWith([ITEMS[0]!.entry.id]);
  });

  describe("sharing on", () => {
    const [, agentCall, , outcome] = sampleEvents();
    const sampleItem = (n: number, ago: number, entry: DiagnosticEntry | undefined, mark?: DiagnosticsItem["mark"]): DiagnosticsItem => {
      const own = DiagnosticEntrySchema.parse({ ...entry, ...envelope, id: id(n), at: NOW - ago });
      return { entry: own, text: entryText(own), ...(mark !== undefined && { mark }) };
    };
    const SHARED: DiagnosticsItem[] = [
      sampleItem(11, 10 * 60 * 1000, agentCall),
      sampleItem(12, 20 * 60 * 1000, outcome),
      { ...ITEMS[0]!, mark: { state: "sent", at: NOW - 25 * 60 * 1000 } },
      { ...ITEMS[2]!, mark: { state: "not_sent", at: NOW - HOUR } },
    ];

    it("shows the line, the Agent run type and each row's Sent word with a symbol; no Send all, no Collect switch", async () => {
      const page = render({ items: SHARED, settings: SHARING_ON });
      await page.show();
      expect($(".dg-line")?.textContent).toBe("●Sharing is on. Entries are sent by themselves, about every 30 minutes.Last sent today 14:35 · 2 waiting");
      expect($$(".segmented-option").map((b) => b.textContent)).toEqual(["✓All4", "Agent run2", "Error2", "Warning0", "Usage0"]);
      expect($$(".dg-entry").map((row) => [row.querySelector(".dg-type-label")?.textContent, row.querySelector(".dg-sent")?.textContent])).toEqual([
        ["Agent run", "○Waiting"],
        ["Agent run", "○Waiting"],
        ["Error", "✓Sent 14:35"],
        ["Error", "–Not sent"],
      ]);
      expect($$(".dg-summary").map((cell) => cell.textContent)).toEqual(["Build finished · Claude Code 2.1.331", "Item failed: checks failed · at Build", "TypeError in the engine, while answering a request", "Engine stopped unexpectedly"]);
      expect(container.textContent).toContain("Filters only change what you see.");
      expect(container.textContent).not.toContain("Send all");
      expect($("[role=switch]")).toBeNull();
      expect($(".dg-collect-note")?.textContent).toBe("Collecting is on while sharing is on. Turn sharing off");
    });

    it("Send now is an outlined button that names what waits, and the detail says what the Sent word means", async () => {
      const page = render({ items: SHARED, settings: SHARING_ON });
      await page.show();
      expect(button("Send now (2 waiting)")?.className).toContain("btn-secondary");
      expect(["Send now (2 waiting)", "Save as file…", "Clear the list"].map((name) => button(name) !== undefined)).toEqual([true, true, true]);
      expect($(".dg-detail-sent")?.textContent).toBe("○Waiting · Goes with the next send.");
      await click($$(".dg-entry")[3]);
      expect($(".dg-detail-sent")?.textContent).toBe("–Not sent · The server refused it three times. It stays here and does not block the others.");
      await click($$(".dg-entry")[2]);
      expect($(".dg-detail-sent")?.textContent).toContain("✓Sent Today 14:35 · Sent by itself at that time.");
    });

    it("Send now sends through the main process, with the buttons waiting and the line saying Sending", async () => {
      let finish: (result: SharingSendResult) => void = () => undefined;
      const page = render({ items: SHARED, settings: SHARING_ON, sendNow: () => new Promise((resolve) => (finish = resolve)) });
      await page.show();
      await click(button("Send now (2 waiting)"));
      expect(page.bridge.sendSharingNow).toHaveBeenCalledTimes(1);
      expect($(".dg-line")?.textContent).toBe("◐Sending 2 entries…");
      expect(["Send now (2 waiting)", "Save as file…", "Clear the list"].map((name) => button(name)?.disabled)).toEqual([true, true, true]);
      page.setItems(SHARED.map((entry) => (entry.mark === undefined ? { ...entry, mark: { state: "sent" as const, at: NOW } } : entry)));
      await act(async () => finish({ ok: true, sent: 2, dropped: 0 }));
      expect($(".dg-line")?.textContent).toContain("Last sent today 15:00 · nothing waiting");
      expect(button("Send now (0 waiting)")?.disabled).toBe(true);
    });

    it("entries marked sent no longer show as waiting, and Send now does not count them", async () => {
      const page = render({ items: [{ ...SHARED[0]!, mark: { state: "sent", at: NOW - 60_000 } }, SHARED[1]!], settings: SHARING_ON });
      await page.show();
      expect($$(".dg-sent").map((cell) => cell.textContent)).toEqual(["✓Sent 14:59", "○Waiting"]);
      expect(button("Send now (1 waiting)")).toBeDefined();
    });

    it("says when a send by itself failed, and Try now sends at once", async () => {
      const page = render({ items: SHARED, settings: SHARING_ON, sharingStatus: { sending: false, failing: { since: NOW - 26 * HOUR, reason: "network", retryAt: NOW + HOUR } }, sendNow: async () => ({ ok: false, reason: "network" }) });
      await page.show();
      expect($(".dg-line")?.textContent).toBe("!Could not send since yesterday 13:00. api.tokama.dev did not answer. 2 entries wait here. Tokama tries again in 1 hour.Try now");
      await click(button("Try now"));
      expect(page.bridge.sendSharingNow).toHaveBeenCalledTimes(1);
    });

    it("tells a refusal the sender did not record itself, in the line", async () => {
      let result: SharingSendResult = { ok: false, reason: "busy" };
      const page = render({ items: SHARED, settings: SHARING_ON, sendNow: async () => result });
      await page.show();
      await click(button("Send now (2 waiting)"));
      expect($(".dg-line")?.textContent).toBe("✕Couldn’t send 2 entries. A send is running already. They are kept here.");
      result = { ok: true, sent: 2, dropped: 0 };
      await click(button("Send now (2 waiting)"));
      expect($(".dg-line")?.textContent).not.toContain("Couldn’t send");
    });

    it("offers the entries from before sharing was on, and says when that did not work", async () => {
      const early = [make(21, 3 * HOUR, { type: "warning", source: "renderer", code: "renderer_unresponsive" }), make(22, 4 * HOUR, { type: "warning", source: "renderer", code: "renderer_unresponsive" })];
      const result: SharingAnswerResult = { ok: false, reason: "failed" };
      const page = render({ items: early, settings: { ...SHARING_ON, canIncludeEarlier: true }, includeEarlier: async () => result });
      await page.show();
      expect($(".dg-line")?.textContent).toBe("●Sharing is on since today 14:02. 2 entries from before that are still here and were not sent.Send these 2 too");
      expect($$(".dg-sent").map((cell) => cell.textContent)).toEqual(["–Not sent", "–Not sent"]);
      await click(button("Send these 2 too"));
      expect(page.bridge.includeEarlier).toHaveBeenCalledTimes(1);
      expect($(".dg-line")?.textContent).toBe("✕Couldn’t add them. Try again.");
    });

    it("reads the sender's status again while the page is open, because a send by itself makes no engine event", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const page = render({ items: SHARED, settings: SHARING_ON });
        await page.show();
        expect($(".dg-line")?.textContent).toContain("Sharing is on.");
        vi.mocked(page.bridge.getSharingStatus).mockResolvedValue({ sending: true });
        await act(async () => vi.advanceTimersByTimeAsync(STATUS_EVERY_MS));
        expect($(".dg-line")?.textContent).toBe("◐Sending 2 entries…");
        vi.mocked(page.bridge.getSharingStatus).mockResolvedValue({ sending: false });
        await act(async () => vi.advanceTimersByTimeAsync(STATUS_EVERY_MS));
        expect($(".dg-line")?.textContent).toContain("Sharing is on.");
      } finally {
        vi.useRealTimers();
      }
    });

    it("Turn sharing off opens Settings > Privacy", async () => {
      let opened = 0;
      const page = render({ items: SHARED, settings: SHARING_ON, onOpenPrivacy: () => opened++ });
      await page.show();
      await click(button("Turn sharing off"));
      expect(opened).toBe(1);
    });

    it("answer Share with collecting off keeps the switch and shows no note", async () => {
      const page = render({ items: SHARED, settings: { ...SHARING_ON, collect: false } });
      await page.show();
      expect($("[role=switch]")).not.toBeNull();
      expect($(".dg-collect-note")).toBeNull();
    });

    it("with nothing listed, shows the empty state and the note, and no switch", async () => {
      const page = render({ items: [], settings: SHARING_ON });
      await page.show();
      expect(container.textContent).toContain("Nothing waiting");
      expect($(".dg-collect-note")).not.toBeNull();
      expect($("[role=switch]")).toBeNull();
      expect($(".dg-line")?.textContent).toContain("Nothing sent yet · nothing waiting");
    });

    it("paused for a changed list: says so, offers no send, and shows no switch", async () => {
      const page = render({ items: SHARED, settings: SHARING_ON, info: { available: true, listVersion: 2 } });
      await page.show();
      expect($(".dg-line")?.textContent).toBe("–Sharing is paused. The list of what is shared changed. Nothing is sent until you answer.Settings › Privacy");
      expect(container.textContent).not.toContain("Send all");
      expect(container.textContent).not.toContain("Send now");
      expect(button("Clear all")).toBeDefined();
      expect($("[role=switch]")).toBeNull();
    });
  });
});
