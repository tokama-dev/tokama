import { type DiagnosticEntry, type DiagnosticsSettings, sampleEvents, SHARING_LIST_VERSION } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { answerIsShare, idsToDeleteOnTurnOff, manualSendable, sharesNow } from "./sharing-rules.js";

const SUPPORT_ID = "support_00000000-0000-4000-8000-000000000001";
const settings = (patch: Partial<DiagnosticsSettings> = {}): DiagnosticsSettings => ({
  collect: true,
  crashWaiting: false,
  sharing: { answer: "share", listVersion: SHARING_LIST_VERSION, answeredAt: 1000, asked: 0 },
  supportId: SUPPORT_ID as DiagnosticsSettings["supportId"],
  sharingSince: 1000,
  canIncludeEarlier: true,
  pendingForget: [],
  ...patch,
});
const dontShare: DiagnosticsSettings = settings({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 2000, asked: 0 }, supportId: null, sharingSince: null, canIncludeEarlier: false });
const entries: DiagnosticEntry[] = sampleEvents();

describe("sharesNow", () => {
  it("needs the answer Share, the current list version and an id", () => {
    expect(sharesNow(settings())).toBe(true);
    expect(sharesNow(dontShare)).toBe(false);
    expect(sharesNow(settings({ sharing: { answer: null, listVersion: null, answeredAt: null, asked: 1 }, supportId: null, sharingSince: null }))).toBe(false);
    expect(sharesNow(settings({ sharing: { answer: "share", listVersion: SHARING_LIST_VERSION + 1, answeredAt: 1, asked: 0 } }))).toBe(false);
    expect(sharesNow(settings({ supportId: null }))).toBe(false);
  });

  it("answerIsShare ignores the list version: a user who shares has no Send all while sending waits for the newer list", () => {
    expect(answerIsShare(settings({ sharing: { answer: "share", listVersion: SHARING_LIST_VERSION + 1, answeredAt: 1, asked: 0 } }))).toBe(true);
    expect(answerIsShare(dontShare)).toBe(false);
  });
});

describe("idsToDeleteOnTurnOff", () => {
  it("deletes every entry of the sharing period that was not sent", () => {
    expect(idsToDeleteOnTurnOff(settings(), entries)).toEqual(entries.map((entry) => entry.id));
  });

  it("deletes nothing when sharing was not on: every older entry is unsent then", () => {
    expect(idsToDeleteOnTurnOff(dontShare, entries)).toEqual([]);
    expect(idsToDeleteOnTurnOff(settings({ sharingSince: null }), entries)).toEqual([]);
  });
});

describe("manualSendable", () => {
  it("never takes an entry a shared batch took", () => {
    const [sent, ...rest] = entries as [DiagnosticEntry, ...DiagnosticEntry[]];
    expect(manualSendable(entries, { [sent.id]: { state: "sent", at: 5 } })).toEqual(rest);
  });

  it("takes an entry that was refused three times: the receiver never stored it", () => {
    const [refused] = entries as [DiagnosticEntry, ...DiagnosticEntry[]];
    expect(manualSendable(entries, { [refused.id]: { state: "not_sent", at: 5 } })).toEqual(entries);
  });
});
