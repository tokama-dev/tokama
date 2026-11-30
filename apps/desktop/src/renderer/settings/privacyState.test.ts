import type { DiagnosticsSettings } from "@tokama/core";
import { describe, expect, it } from "vitest";
import type { UpdateState } from "../../shared/update.js";
import { GROUPS, type RowId } from "./privacyFacts.js";
import { sharingState, stateOf } from "./privacyState.js";

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const ID = "support_3f9a2c1e-7b40-4d18-9e55-0c6d1a82f4b7";
const settings = (change: Partial<DiagnosticsSettings> = {}): DiagnosticsSettings => ({
  collect: true,
  crashWaiting: false,
  sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 },
  supportId: null,
  sharingSince: null,
  canIncludeEarlier: false,
  pendingForget: [],
  ...change,
});
const sharing = (answeredAt = new Date(2026, 10, 28, 9, 0).getTime()): Partial<DiagnosticsSettings> => ({ sharing: { answer: "share", listVersion: 1, answeredAt, asked: 0 }, supportId: ID as never, sharingSince: answeredAt });
const info = { available: true, listVersion: 1 };
const view = (value: DiagnosticsSettings | undefined, deleted = false, shown = info) => sharingState({ settings: value, info: shown, deleted });
const update = (state: UpdateState) => stateOf("updates", { update: state, now: NOW });

describe("update checks", () => {
  it("say when the last check was, and that it is up to date", () => {
    expect(update({ status: "idle", checkedAt: new Date(2026, 10, 28, 14, 2).getTime() })).toMatchObject({ word: "On", note: "Last check today 14:02 · up to date", link: { to: "about" } });
    expect(update({ status: "idle", checkedAt: new Date(2026, 10, 27, 14, 2).getTime() }).note).toBe("Last check 27 Nov 14:02 · up to date");
    expect(update({ status: "idle" }).note).toBeUndefined();
  });

  it("say a failed check in words, with the address and the retry time", () => {
    expect(update({ status: "error", stage: "check", at: NOW })).toMatchObject({ mark: { symbol: "!" }, word: "Last check failed", note: "updates.tokama.dev did not answer. Tokama tries again in 6 hours." });
  });

  it("say that a build from source checks nothing", () => {
    expect(update({ status: "unavailable", reason: "development" })).toMatchObject({ mark: { symbol: "–" }, word: "Not in this build" });
    expect(update({ status: "unavailable", reason: "platform" }).word).toBe("Not checking");
    expect(update({ status: "unavailable", reason: "not_in_applications" }).word).toBe("Not checking yet");
  });

  it("stay On while an update is checked, downloaded, ready or installing", () => {
    for (const state of [{ status: "checking" }, { status: "downloading", version: "0.2.0", percent: 5, transferred: 1, total: 20 }, { status: "ready", version: "0.2.0" }, { status: "installing", version: "0.2.0" }] as const) {
      expect(update(state).mark?.symbol).toBe("●");
    }
  });

  it("warn when a download or an install failed or stalled", () => {
    expect(update({ status: "error", stage: "download", at: NOW }).word).toBe("Last download failed");
    expect(update({ status: "error", stage: "install", at: NOW }).word).toBe("Update didn't install");
    expect(update({ status: "stalled", version: "0.2.0" }).mark?.symbol).toBe("!");
  });

  it("wait for the update state without claiming anything", () => {
    expect(update(undefined as never).word).toBe("Reading");
  });
});

describe("the other rows", () => {
  it("give every row but Usage and diagnostics a state, with the link its page owns", () => {
    const rows = GROUPS.flatMap((group) => group.rows.map((row) => row.id)).filter((id): id is Exclude<RowId, "diagnostics"> => id !== "diagnostics");
    const states = Object.fromEntries(rows.map((id) => [id, stateOf(id, { update: undefined, now: NOW })]));
    expect(states["plan_limits"]).toMatchObject({ word: "On", link: { to: "insights" } });
    expect(states["agent_web"]).toMatchObject({ mark: { symbol: "!" }, word: "Not limited by Tokama" });
    expect(states["login_ai"]).toMatchObject({ link: { to: "ai-clis" } });
    expect(states["repo_commands"]).toMatchObject({ mark: { symbol: "!" }, word: "Not limited yet", link: { to: "repos" } });
    expect(states["agent_commands"]).toMatchObject({ mark: { symbol: "!" }, word: "Not limited by Tokama" });
    expect(states["agent_commands"]).not.toHaveProperty("note");
    for (const state of Object.values(states)) expect(state.word).not.toBe("");
  });
});

describe("usage and diagnostics", () => {
  it("is on since the day of the answer, with the support id", () => {
    expect(view(settings(sharing()))).toMatchObject({ available: true, on: true, supportId: ID, state: { word: "On since 28 Nov 2026" } });
  });

  it("is off with no id, and says nothing is sent by itself", () => {
    expect(view(settings({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 1, asked: 0 } }))).toMatchObject({ on: false, supportId: null, state: { word: "Nothing is sent by itself." } });
    expect(view(settings())).toMatchObject({ on: false, supportId: null });
  });

  it("says when a crash report waits, and when collecting is off", () => {
    expect(view(settings({ crashWaiting: true })).state).toMatchObject({ mark: { symbol: "!" }, word: "A crash report is waiting" });
    expect(view(settings({ collect: false })).state).toMatchObject({ mark: { symbol: "–" }, word: "Collecting is off" });
  });

  it("pauses for a changed list and asks for a review, with no id shown", () => {
    const old = settings({ ...sharing(), sharing: { answer: "share", listVersion: 1, answeredAt: 1, asked: 0 } });
    expect(view(old, false, { available: true, listVersion: 2 })).toMatchObject({ on: false, review: true, supportId: null, state: { word: "Off · the list of what is shared changed" } });
  });

  it("says what was deleted, and what is still waiting for the server", () => {
    expect(view(settings(), true).state).toMatchObject({ mark: { symbol: "✓" }, word: "Off · what was sent is deleted" });
    expect(view(settings({ pendingForget: [ID as never] }), true).state).toMatchObject({ mark: { symbol: "!" }, word: "Off · deleting what was sent is waiting", note: "api.tokama.dev did not answer. Tokama tries again by itself." });
  });

  it("has no switch and no id in a build that cannot send", () => {
    expect(view(settings(), false, { available: false, listVersion: 1 })).toMatchObject({ available: false, supportId: null, state: { word: "Not in this build" } });
  });

  it("waits for the settings without claiming a state", () => {
    expect(view(undefined)).toMatchObject({ available: true, on: undefined, state: { word: "Reading" } });
  });
});
