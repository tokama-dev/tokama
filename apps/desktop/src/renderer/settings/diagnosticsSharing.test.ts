import { type DiagnosticEntry, type DiagnosticsSettings, entryText, sampleEvents, SupportIdSchema } from "@tokama/core";
import { describe, expect, it } from "vitest";
import type { DiagnosticsItem, SharingInfo, SharingStatus } from "../../shared/bridge.js";
import { NOW } from "../testing/sample.js";
import { earlierItems, inTime, manualItems, sentCell, sharingLine, sharingPhase, waitingItems, when } from "./diagnosticsSharing.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SUPPORT_ID = SupportIdSchema.parse("support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60");
const SINCE = NOW - HOUR;
const INFO: SharingInfo = { available: true, listVersion: 1 };
const IDLE: SharingStatus = { sending: false };

const base = sampleEvents()[4] as DiagnosticEntry;
let counter = 0;
/** An entry recorded `ago` before NOW, with an optional mark. */
const item = (ago: number, mark?: DiagnosticsItem["mark"]): DiagnosticsItem => {
  const entry = { ...base, id: `diag_00000000-0000-7000-8000-${String(++counter).padStart(12, "0")}`, at: NOW - ago } as DiagnosticEntry;
  return { entry, text: entryText(entry), ...(mark !== undefined && { mark }) };
};

const settings = (override: Partial<DiagnosticsSettings> = {}): DiagnosticsSettings => ({
  collect: true,
  crashWaiting: false,
  sharing: { answer: "share", listVersion: 1, answeredAt: SINCE, asked: 0 },
  supportId: SUPPORT_ID,
  sharingSince: SINCE,
  canIncludeEarlier: false,
  pendingForget: [],
  ...override,
});
const OFF = settings({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 1, asked: 0 }, supportId: null, sharingSince: null });

describe("sharingPhase", () => {
  it("is on for the current list with an id, paused for another list or a closed door, off for Don't share, unknown until read", () => {
    expect(sharingPhase(settings(), INFO)).toBe("on");
    expect(sharingPhase(settings(), { available: true, listVersion: 2 })).toBe("paused");
    expect(sharingPhase(settings(), { available: false, listVersion: 1 })).toBe("paused");
    expect(sharingPhase(OFF, INFO)).toBe("off");
    expect(sharingPhase(settings({ sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 }, supportId: null }), INFO)).toBe("off");
    expect(sharingPhase(undefined, INFO)).toBe("unknown");
    expect(sharingPhase(settings(), undefined)).toBe("unknown");
  });
});

describe("sentCell", () => {
  const cell = (entry: DiagnosticsItem, s = settings(), phase = sharingPhase(s, INFO)) => sentCell(entry, s, phase, NOW);

  it("says a time for an entry a send took, today as a clock and another day as a date, in every phase", () => {
    expect(cell(item(HOUR, { state: "sent", at: NOW - 25 * 60_000 }))).toMatchObject({ state: "sent", word: "14:35" });
    expect(cell(item(HOUR, { state: "sent", at: NOW - 3 * DAY }), OFF)).toMatchObject({ state: "sent", word: "17 Oct" });
  });

  it("says Not sent for an entry the receiver refused three times", () => {
    expect(cell(item(HOUR, { state: "not_sent", at: NOW }))).toMatchObject({ state: "not_sent", word: "Not sent", gloss: expect.stringContaining("refused it three times") });
  });

  it("says Waiting for an entry after the answer and Not sent for one before it, and nothing at all while sharing is off", () => {
    expect(cell(item(30 * 60_000))).toMatchObject({ state: "waiting", word: "Waiting" });
    expect(cell(item(2 * HOUR))).toMatchObject({ state: "not_sent", gloss: "Recorded before sharing was on." });
    expect(cell(item(30 * 60_000), OFF)).toBeUndefined();
    expect(cell(item(30 * 60_000), settings(), "paused")).toBeUndefined();
  });

  it("takes every entry as waiting once the earlier ones are included (the engine sets the start to 0)", () => {
    expect(cell(item(10 * DAY), settings({ sharingSince: 0 }))).toMatchObject({ state: "waiting" });
  });

  it("gives every state a symbol and a word, so colour is never the only signal", () => {
    for (const entry of [item(HOUR, { state: "sent", at: NOW }), item(HOUR, { state: "not_sent", at: NOW }), item(60_000), item(2 * HOUR)]) {
      const found = cell(entry);
      expect(found?.mark.symbol).toMatch(/\S/);
      expect(found?.word).toMatch(/\S/);
    }
  });
});

describe("what Send all and Send now take", () => {
  it("Send all leaves out an entry a send took and keeps one refused", () => {
    const sent = item(HOUR, { state: "sent", at: NOW });
    const refused = item(HOUR, { state: "not_sent", at: NOW });
    const plain = item(HOUR);
    expect(manualItems([sent, refused, plain])).toEqual([refused, plain]);
  });

  it("an entry marked sent no longer counts as waiting", () => {
    const sent = item(10 * 60_000, { state: "sent", at: NOW });
    const waiting = item(10 * 60_000);
    expect(waitingItems([sent, waiting], settings(), "on", NOW)).toEqual([waiting]);
  });

  it("the earlier entries are the ones before the answer that no send marked", () => {
    const early = item(2 * HOUR);
    const sentEarly = item(2 * HOUR, { state: "sent", at: NOW });
    expect(earlierItems([early, sentEarly, item(HOUR / 2)], settings())).toEqual([early]);
    expect(earlierItems([early], settings({ sharingSince: 0 }))).toEqual([]);
    expect(earlierItems([early], OFF)).toEqual([]);
  });
});

describe("when and inTime", () => {
  it("writes a time inside a sentence", () => {
    expect(when(NOW - 25 * 60_000, NOW)).toBe("today 14:35");
    expect(when(NOW - DAY, NOW)).toBe("yesterday 15:00");
    expect(when(NOW - 5 * DAY, NOW)).toMatch(/^[A-Z][a-z]{2} \d+ [A-Z][a-z]{2} \d\d:\d\d$/);
  });

  it("rounds a wait up and never says zero", () => {
    expect(inTime(0)).toBe("a minute");
    expect(inTime(50_000)).toBe("a minute");
    expect(inTime(61_000)).toBe("2 minutes");
    expect(inTime(5 * 60_000)).toBe("5 minutes");
    expect(inTime(HOUR)).toBe("1 hour");
    expect(inTime(2 * HOUR - 1000)).toBe("2 hours");
    expect(inTime(4 * HOUR)).toBe("4 hours");
  });
});

describe("sharingLine", () => {
  const line = (over: Partial<Parameters<typeof sharingLine>[0]> = {}) => sharingLine({ settings: settings(), info: INFO, status: IDLE, items: [], now: NOW, ...over });

  it("says nothing until the settings and the sharing info are read", () => {
    expect(line({ settings: undefined })).toBeUndefined();
    expect(line({ info: undefined })).toBeUndefined();
  });

  it("sharing off: says so, and points to Settings > Privacy when this build can share", () => {
    expect(line({ settings: OFF })).toMatchObject({ lead: "Sharing is off.", text: "Nothing is sent until you press Send all.", action: { kind: "privacy", label: "Turn on sharing in Settings › Privacy" } });
    expect(line({ settings: OFF, info: { available: false, listVersion: 1 } })?.action).toBeUndefined();
  });

  it("sharing on: the last send and what waits", () => {
    const sent = item(30 * 60_000, { state: "sent", at: NOW - 25 * 60_000 });
    expect(line({ items: [sent, item(10 * 60_000), item(5 * 60_000)] })).toMatchObject({
      lead: "Sharing is on.",
      text: "Entries are sent by themselves, about every 30 minutes.",
      tail: "Last sent today 14:35 · 2 waiting",
    });
    expect(line({ items: [sent] })?.tail).toBe("Last sent today 14:35 · nothing waiting");
    expect(line({ items: [item(60_000)] })?.tail).toBe("Nothing sent yet · 1 waiting");
  });

  it("a send in progress: Sending N entries…, from the sender or from Send now", () => {
    const waiting = [item(60_000), item(120_000)];
    expect(line({ items: waiting, status: { sending: true } })).toMatchObject({ lead: "Sending 2 entries…" });
    expect(line({ items: waiting, sendingNow: 1 })).toMatchObject({ lead: "Sending 1 entry…" });
  });

  it("could not send: since when, why, what waits, when it tries again, and Try now", () => {
    const status: SharingStatus = { sending: false, failing: { since: NOW - DAY - 20 * 60_000, reason: "network", retryAt: NOW + HOUR } };
    expect(line({ items: Array.from({ length: 41 }, () => item(60_000)), status })).toEqual({
      mark: expect.objectContaining({ symbol: "!" }),
      lead: "Could not send since yesterday 14:40.",
      text: "api.tokama.dev did not answer. 41 entries wait here. Tokama tries again in 1 hour.",
      action: { kind: "try_now", label: "Try now" },
    });
    expect(line({ items: [item(60_000)], status: { sending: false, failing: { since: NOW - 60_000, reason: "busy_today", retryAt: NOW + 2 * HOUR } } })?.text).toBe("The server is busy today; try tomorrow. 1 entry waits here. Tokama tries again in 2 hours.");
  });

  it("no connection for 30 days: the oldest entries were dropped and never sent", () => {
    const failing = (daysAgo: number): SharingStatus => ({ sending: false, failing: { since: NOW - daysAgo * DAY, reason: "network", retryAt: NOW + HOUR } });
    expect(line({ status: failing(40), items: [item(60_000)] })).toMatchObject({ lead: "No connection for 30 days or more.", text: "The oldest entries were dropped to stay within 30 days and 2 MB. They were never sent." });
    // A failure of 3 days is the plain "Could not send". With nothing waiting there is nothing to say.
    expect(line({ status: failing(3), items: [item(60_000)] })?.lead).toMatch(/^Could not send since/);
    // Once the list is cleared the failure shows nothing: the line goes back to "Sharing is on".
    expect(line({ status: failing(40), items: [] })?.lead).toBe("Sharing is on.");
    // An old answer with no failure the sender saw (the app was closed for a month) is not a lost connection.
    const old = settings({ sharing: { answer: "share", listVersion: 1, answeredAt: NOW - 40 * DAY, asked: 0 }, sharingSince: NOW - 40 * DAY });
    expect(line({ settings: old, items: [item(60_000)] })?.lead).toBe("Sharing is on.");
  });

  it("entries from before sharing was on: offers to send them too", () => {
    const early = [item(2 * HOUR), item(3 * HOUR)];
    expect(line({ settings: settings({ canIncludeEarlier: true }), items: early })).toMatchObject({
      lead: "Sharing is on since today 14:00.",
      text: "2 entries from before that are still here and were not sent.",
      action: { kind: "include_earlier", label: "Send these 2 too" },
    });
    // Without the offer (a second id was made) the line is the plain one.
    expect(line({ items: early })?.lead).toBe("Sharing is on.");
  });

  it("a failure that is being retried comes before the offer, and a notice before both", () => {
    const failing: SharingStatus = { sending: false, failing: { since: NOW - 60_000, reason: "server", retryAt: NOW + HOUR } };
    expect(line({ settings: settings({ canIncludeEarlier: true }), items: [item(2 * HOUR), item(60_000)], status: failing })?.lead).toMatch(/^Could not send since/);
    expect(line({ status: failing, notice: "Couldn’t add them. Try again." })).toMatchObject({ lead: "Couldn’t add them. Try again.", mark: expect.objectContaining({ symbol: "✕" }) });
  });

  it("sharing paused: says why and offers no send", () => {
    expect(line({ info: { available: true, listVersion: 2 } })).toMatchObject({ lead: "Sharing is paused.", action: { kind: "privacy" } });
    expect(line({ info: { available: false, listVersion: 1 } })).toMatchObject({ lead: "Sharing is paused.", text: expect.stringContaining("TOKAMA_TELEMETRY=0") });
    expect(line({ info: { available: false, listVersion: 1 } })?.action).toBeUndefined();
  });
});
