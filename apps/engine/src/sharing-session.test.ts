// When the engine records the start of a session, and when it records an item's outcome.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostIdSchema, type Health, ItemStore, loadBuiltins, type MachineFacts, manualClock, type ManualClock, type WorkflowRecord } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EngineDiagnostics, type SessionFacts } from "./diagnostics.js";

const MACHINE: MachineFacts = { os: "linux", osVersion: "24.04", distro: "ubuntu", arch: "x64", cpu: { family: "AMD Ryzen 7", cores: 16 }, ramGb: "16-32", gpu: null };
const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
const HEALTHY: Health = { git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }, { cliId: "codex-cli", installed: false, loggedIn: false }], config: [] };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

let dir: string;
let clock: ManualClock;
let opened: EngineDiagnostics[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tk-session-"));
  clock = manualClock(1_800_000_000_000);
});
afterEach(() => {
  for (const diagnostics of opened) diagnostics.close();
  opened = [];
  rmSync(dir, { recursive: true, force: true });
});

async function open(): Promise<EngineDiagnostics> {
  const diagnostics = await EngineDiagnostics.open({ home: dir, userHome: join(dir, "user"), codeRoots: [], engineVersion: "0.2.0", machine: MACHINE, clock, onChange: () => {}, log: () => {} });
  opened.push(diagnostics);
  return diagnostics;
}

const facts = (over: Partial<SessionFacts> = {}): SessionFacts => ({ health: async () => HEALTHY, sandboxOk: async () => true, ...over });
const starts = (diagnostics: EngineDiagnostics) => diagnostics.store.list({ types: ["session_start"] }).entries.flatMap((entry) => (entry.type === "session_start" ? [entry] : []));
const report = (diagnostics: EngineDiagnostics, appVersion = "0.2.0") => diagnostics.command({ type: "report_diagnostic", report: { type: "usage", action: "expand_view" }, appVersion });
const settings = (diagnostics: EngineDiagnostics, change: object) => diagnostics.command({ type: "diagnostics_settings", ...change } as never);

describe("the start of a session", () => {
  it("is recorded once a client has reported, with the facts of the setup", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts({ sandboxOk: async () => false }));
    expect(starts(diagnostics)).toEqual([]);
    report(diagnostics);
    await settle();
    expect(starts(diagnostics)).toEqual([
      expect.objectContaining({
        reason: "first_run",
        client: "desktop",
        previousAppVersion: null,
        appVersion: "0.2.0",
        setup: { clis: [{ cliId: "claude-code", state: "ready" }, { cliId: "codex-cli", state: "not_installed" }], git: "ok", sandbox: "unavailable", repos: "0" },
      }),
    ]);
    // A second report, or the two minutes after it, record nothing more.
    report(diagnostics);
    clock.advance(5 * 60_000);
    await settle();
    expect(starts(diagnostics)).toHaveLength(1);
  });

  it("is recorded when the client reported before the engine was ready to look", async () => {
    const diagnostics = await open();
    report(diagnostics);
    await settle();
    expect(starts(diagnostics)).toEqual([]);
    diagnostics.beginSession(facts());
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ client: "desktop" })]);
  });

  it("is recorded after two minutes with no client, which then is none", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    clock.advance(2 * 60_000 - 1);
    await settle();
    expect(starts(diagnostics)).toEqual([]);
    clock.advance(1);
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ reason: "first_run", client: "none", appVersion: null })]);
    // A client that reports later does not add a second start.
    report(diagnostics);
    await settle();
    expect(starts(diagnostics)).toHaveLength(1);
  });

  it("reads git as too old when it printed a version and missing when it did not", async () => {
    const tooOld = await open();
    tooOld.beginSession(facts({ health: async () => ({ ...HEALTHY, git: { ok: false, version: "git version 2.20.0", message: "too old" } }) }));
    report(tooOld);
    await settle();
    expect(starts(tooOld)[0]?.setup.git).toBe("too_old");
    tooOld.close();
    rmSync(join(dir, "diagnostics"), { recursive: true });

    const missing = await open();
    missing.beginSession(facts({ health: async () => ({ ...HEALTHY, git: { ok: false, message: "no git" } }) }));
    report(missing);
    await settle();
    expect(starts(missing)[0]?.setup.git).toBe("missing");
  });

  it("is not recorded when the checks fail, and the engine goes on", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts({ health: async () => Promise.reject(new Error("no checks")) }));
    report(diagnostics);
    await settle();
    expect(starts(diagnostics)).toEqual([]);
  });

  it("is recorded by an app_start report with the real client and app version, and no usage is counted for it", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    diagnostics.command({ type: "report_diagnostic", report: { type: "usage", action: "app_start" }, appVersion: "0.3.0" });
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ client: "desktop", appVersion: "0.3.0" })]);
    diagnostics.store.flushUsage();
    expect(diagnostics.store.list({ types: ["usage"] }).entries).toEqual([]);
    // Next to a real count, app_start stays out of the day's counts.
    report(diagnostics);
    diagnostics.command({ type: "report_diagnostic", report: { type: "usage", action: "app_start" }, appVersion: "0.3.0" });
    diagnostics.store.flushUsage();
    expect(diagnostics.store.list({ types: ["usage"] }).entries).toEqual([expect.objectContaining({ counts: [{ action: "expand_view", count: 1 }] })]);
  });

  it("is recorded again, with the run's reason, when the first Share begins a new session, and it is the first the new id sends", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    report(diagnostics);
    await settle();
    clock.advance(1000);
    const shared = settings(diagnostics, { sharing: "share" });
    await settle();
    expect(shared).toMatchObject({ ok: true, data: { sharing: { answer: "share" } } });
    const all = starts(diagnostics);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ reason: "first_run", client: "desktop" });
    expect(all[0]?.sessionId).not.toBe(all[1]?.sessionId);
    // The new id sends it: it is after the moment the id was made, not at it.
    const { sharingSince } = diagnostics.store.settings();
    expect(all[0]!.at).toBeGreaterThan(sharingSince!);
    expect(diagnostics.store.list({ unsent: true, types: ["session_start"] }).entries).toEqual([all[0]]);
  });

  it("keeps the run's reason for the first new id only: a later one is a plain start", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    report(diagnostics);
    await settle();
    settings(diagnostics, { sharing: "share" });
    await settle();
    clock.advance(1000);
    settings(diagnostics, { resetSupportId: true });
    await settle();
    expect(starts(diagnostics).map((entry) => entry.reason).sort()).toEqual(["first_run", "first_run", "start"]);
  });

  it("is a plain start for a Reset when the user already shared at the start of an update run", async () => {
    const before = await open();
    before.beginSession(facts());
    report(before, "0.1.0");
    await settle();
    settings(before, { sharing: "share" });
    await settle();
    before.close();

    const diagnostics = await open();
    diagnostics.beginSession(facts());
    report(diagnostics, "0.2.0");
    await settle();
    clock.advance(1000);
    settings(diagnostics, { resetSupportId: true });
    await settle();
    expect(starts(diagnostics).map((entry) => entry.reason).filter((reason) => reason !== "first_run")).toEqual(["start", "after_update"]);
  });

  it("is not recorded twice for a new id before the first start: the pending one lands under the new id", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    settings(diagnostics, { sharing: "share" });
    await settle();
    expect(starts(diagnostics)).toEqual([]);
    report(diagnostics);
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ reason: "first_run", sessionId: diagnostics.store.sessionId })]);
  });

  it("is not written twice when a new id comes while the first start is still being read", async () => {
    const diagnostics = await open();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    report(diagnostics);
    await settle();
    settings(diagnostics, { sharing: "share" });
    release();
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ reason: "first_run", sessionId: diagnostics.store.sessionId })]);
    // The pending start used the run's reason, so a later new id is a plain start.
    clock.advance(1000);
    settings(diagnostics, { resetSupportId: true });
    await settle();
    expect(starts(diagnostics).map((entry) => entry.reason).sort()).toEqual(["first_run", "start"]);
  });

  it("is written once when Share and then Reset come while the start of the first new id is still being read", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    report(diagnostics);
    await settle();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    // Only the starts of the new ids wait.
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    settings(diagnostics, { sharing: "share" });
    clock.advance(1000);
    settings(diagnostics, { resetSupportId: true });
    release();
    await settle();
    const underLast = starts(diagnostics).filter((entry) => entry.sessionId === diagnostics.store.sessionId);
    expect(underLast).toHaveLength(1);
    // The skipped start passed the run's reason on.
    expect(underLast[0]?.reason).toBe("first_run");
  });

  it("is not written when the user deletes all entries while it is still being read", async () => {
    const diagnostics = await open();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    report(diagnostics);
    await settle();
    diagnostics.command({ type: "diagnostics_delete", all: true });
    release();
    await settle();
    expect(starts(diagnostics)).toEqual([]);
  });

  it("is still written for a new id that came after the delete of all entries", async () => {
    const diagnostics = await open();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    report(diagnostics);
    await settle();
    diagnostics.command({ type: "diagnostics_delete", all: true });
    settings(diagnostics, { sharing: "share" });
    release();
    await settle();
    expect(starts(diagnostics)).toEqual([expect.objectContaining({ sessionId: diagnostics.store.sessionId })]);
  });

  it("is not written when a new id came before the delete of all entries", async () => {
    const diagnostics = await open();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    report(diagnostics);
    await settle();
    settings(diagnostics, { sharing: "share" });
    diagnostics.command({ type: "diagnostics_delete", all: true });
    release();
    await settle();
    expect(starts(diagnostics)).toEqual([]);
  });

  it("is not written when sharing is turned off after the delete of all entries", async () => {
    const diagnostics = await open();
    settings(diagnostics, { sharing: "share" });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    diagnostics.beginSession(facts({ health: async () => (await slow, HEALTHY) }));
    report(diagnostics);
    await settle();
    diagnostics.command({ type: "diagnostics_delete", all: true });
    settings(diagnostics, { sharing: "dont_share" });
    release();
    await settle();
    expect(starts(diagnostics)).toEqual([]);
  });

  it("is not recorded for turning sharing off, which makes no id", async () => {
    const diagnostics = await open();
    diagnostics.beginSession(facts());
    report(diagnostics);
    await settle();
    settings(diagnostics, { sharing: "share" });
    await settle();
    settings(diagnostics, { sharing: "dont_share" });
    await settle();
    expect(starts(diagnostics)).toHaveLength(2);
  });
});

describe("the outcome of an item", () => {
  let workflow: WorkflowRecord;
  beforeEach(async () => {
    const load = (await loadBuiltins(new Map([["builder", { cloud: true }]]))).find((candidate) => candidate.ok && candidate.workflow.id === "quick-change");
    if (load === undefined || !load.ok) throw new Error("no quick-change");
    workflow = load.workflow;
  });

  const outcomes = (diagnostics: EngineDiagnostics) => diagnostics.store.list({ types: ["item_outcome"] }).entries;

  it("is recorded the first time an item has one, and not for items that had ended when it began to watch", async () => {
    const diagnostics = await open();
    const items = ItemStore.open({ home: dir, hostId: HOST, clock }).store;
    const make = () => {
      const created = items.create({ workflow, title: "A task", text: "Fix the thing", repoIds: ["orders-api" as never] });
      if (!created.ok) throw new Error(created.error.message);
      return created.value.id;
    };
    const ended = make();
    const running = make();
    expect(items.append(ended, [{ type: "item_ended", outcome: "failed" }]).ok).toBe(true);

    diagnostics.watchItems(items);
    expect(outcomes(diagnostics)).toEqual([]);
    clock.advance(1000);
    expect(items.append(running, [{ type: "item_ended", outcome: "stopped" }]).ok).toBe(true);
    expect(outcomes(diagnostics)).toEqual([expect.objectContaining({ outcome: "stopped", reason: "user_stopped" })]);
    // Later events of the same item (a stopped call's usage arrives after the end) add nothing.
    expect(outcomes(diagnostics)[0]).toMatchObject({ item: diagnostics.store.itemCode(running) });
    expect(items.append(running, [{ type: "tombstone" }]).ok).toBe(true);
    expect(outcomes(diagnostics)).toHaveLength(1);
  });

  it("stops watching when closed", async () => {
    const diagnostics = await open();
    const items = ItemStore.open({ home: dir, hostId: HOST, clock }).store;
    const created = items.create({ workflow, title: "A task", text: "Fix the thing", repoIds: ["orders-api" as never] });
    if (!created.ok) throw new Error(created.error.message);
    diagnostics.watchItems(items);
    diagnostics.close();
    items.append(created.value.id, [{ type: "item_ended", outcome: "failed" }]);
    expect(diagnostics.store.list({ types: ["item_outcome"] }).entries).toEqual([]);
  });
});
