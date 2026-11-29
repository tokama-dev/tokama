import { appendFileSync, lstatSync,mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock, type ManualClock } from "../../kernel/clock/index.js";
import { DiagnosticEntrySchema, type DiagnosticId, type MachineFacts, MAX_DIAGNOSTICS_BYTES, newId, SHARING_LIST_VERSION } from "../../kernel/schemas/index.js";
import { diagnosticsBody, diagnosticsDirOf, DiagnosticsStore, ENTRIES_FILE, entryBodyBytes, entryText, markStoppedByApp, OUTBOX_FILE, RUNNING_FILE, sampleEvents, SETTINGS_FILE, STOPPED_BY_APP_FILE, STOPPED_BY_APP_MAX_AGE_MS, type DiagnosticsStoreOptions } from "./index.js";
import { FORBIDDEN, SENTINEL, SENTINEL_CONTEXT, sentinelStack } from "./testing.js";

const MACHINE: MachineFacts = { os: "linux", osVersion: "24.04", distro: "ubuntu", arch: "x64", cpu: { family: "AMD Ryzen 7", cores: 16 }, ramGb: "16-32", gpu: null };
const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 25, 10, 0, 0);

let root: string;
let dir: string;
let clock: ManualClock;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-diagnostics-")));
  dir = join(root, "diagnostics");
  clock = manualClock(START);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const open = (options: Partial<DiagnosticsStoreOptions> = {}) =>
  DiagnosticsStore.open({ dir, engineVersion: "0.1.0", machine: MACHINE, redaction: () => SENTINEL_CONTEXT, clock, ...options });

/** Every byte under the diagnostics folder, as text. */
function allFiles(): string {
  return readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
}

function lines(): unknown[] {
  return readFileSync(join(dir, ENTRIES_FILE), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Closes the store, adds `count` copies of its newest entry by one file write, and reopens it. Each
 * copy has its own id and a millisecond after the one before. A `report` per entry is one file append
 * each and can prune: thousands took seconds on a busy machine.
 */
async function fill(store: DiagnosticsStore, count: number, options: Partial<DiagnosticsStoreOptions> = {}): Promise<DiagnosticsStore> {
  store.close();
  const newest = lines().at(-1) as { id: string; at: number };
  const copies = Array.from({ length: count }, () => {
    clock.advance(1);
    return JSON.stringify({ ...newest, id: newId("diag", clock.now()), at: clock.now() });
  });
  appendFileSync(join(dir, ENTRIES_FILE), `${copies.join("\n")}\n`);
  return open(options);
}

/** The body that would send every stored entry, from the file. */
function bodyBytes(): number {
  return Buffer.byteLength(diagnosticsBody(lines().map((line) => entryText(DiagnosticEntrySchema.parse(line)))));
}

function expectNoSentinel(text: string): void {
  for (const fragment of FORBIDDEN) expect(text, `"${fragment}" reached:\n${text}`).not.toContain(fragment);
}

describe("DiagnosticsStore", () => {
  it("writes cleaned errors: no sentinel reaches the file or the list", async () => {
    const store = await open();
    const error = new Error(`cannot read ${SENTINEL.repoPath}/src/billing.ts for ${SENTINEL.email} with ${SENTINEL.github}`);
    error.stack = sentinelStack();
    store.error("engine", "request", error);
    store.error("engine", "uncaught", `thrown text ${SENTINEL.anthropic} ${SENTINEL.home}/x`);
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: sentinelStack() }, "0.2.0");
    store.close();

    expectNoSentinel(allFiles());
    const listed = store.list();
    expectNoSentinel(JSON.stringify(listed));
    expect(listed.entries).toHaveLength(3);
    const [renderer] = listed.entries;
    expect(renderer).toMatchObject({ type: "error", source: "renderer", where: "uncaught", name: "Error", appVersion: "0.2.0", engineVersion: "0.1.0" });
    expect(listed.machine).toEqual(MACHINE);
    for (const line of lines()) expect(DiagnosticEntrySchema.safeParse(line).success).toBe(true);
    expect(lstatSync(join(dir, ENTRIES_FILE)).mode & 0o777).toBe(0o600);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
  });

  it("keeps an error's code when it is a fixed word, from a thrown error and from a reported stack, and never otherwise", async () => {
    const store = await open();
    const enoent = Object.assign(new Error("open /home/northwind-dev/x"), { code: "ENOENT" });
    store.error("engine", "request", enoent);
    store.error("engine", "request", Object.assign(new Error("x"), { code: "orders-api failed" }));
    store.error("engine", "request", Object.assign(new Error("x"), { code: 42 }));
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: "Error [ERR_INVALID_ARG_TYPE]: secret\n    at a (node:fs:1:1)" });
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: "Error [not a code]: y\n    at a (node:fs:1:1)" });
    const codes = store.list({ types: ["error"] }).entries.map((entry) => (entry.type === "error" ? entry.code : "x")).reverse();
    expect(codes).toEqual(["ENOENT", undefined, undefined, "ERR_INVALID_ARG_TYPE", undefined]);
    expectNoSentinel(allFiles());
  });

  it("never keeps a name the redactor would change", async () => {
    const store = await open();
    const error = new Error("boom");
    error.name = "northwind";
    store.error("engine", "request", error);
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: "orders_api: forged" });
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: "OrdersApiError: forged" });
    store.report({ type: "error", source: "renderer", where: "uncaught", stack: "RangeError: fine" });
    const context = { ...SENTINEL_CONTEXT, repoNames: ["OrdersApiError"] };
    const names = (await open({ redaction: () => context })).list({ types: ["error"] }).entries.map((entry) => entry.type === "error" && entry.name);
    expect(store.list({ types: ["error"] }).entries.map((entry) => entry.type === "error" && entry.name)).toEqual(["RangeError", "OrdersApiError", "Error", "Error"]);
    // Checked again on list: a repo added later with that name hides it too.
    expect(names).toEqual(["RangeError", "Error", "Error", "Error"]);
  });

  it("cleans again on list, with repos added after the entry was written", async () => {
    let context = { ...SENTINEL_CONTEXT, repoNames: [] as string[] };
    const store = await open({ redaction: () => context });
    store.report({ type: "error", source: "desktop", where: "uncaught", stack: "Error: build of invoicing-core failed" });
    context = { ...context, repoNames: ["invoicing-core"] };
    expect(JSON.stringify(store.list())).not.toContain("invoicing-core");
  });

  it("gives entries the envelope: id, UTC time, session id, versions; the AI tools and machine are the list's", async () => {
    const store = await open();
    store.setClis([{ cliId: "claude-code", version: "2.1.331" }, { cliId: "codex-cli", version: "not a version!" }, { cliId: "unknown-cli" }]);
    store.warning("engine", "index_rebuilt");
    const listed = store.list();
    const [entry] = listed.entries;
    expect(entry).toEqual({ schemaVersion: 2, id: entry?.id, at: START, sessionId: store.sessionId, appVersion: null, engineVersion: "0.1.0", type: "warning", source: "engine", code: "index_rebuilt" });
    expect(entry?.id).toMatch(/^diag_/);
    expect(listed.clis).toEqual([{ cliId: "claude-code", version: "2.1.331" }, { cliId: "codex-cli", version: null }]);
    expect(listed.machine).toEqual(MACHINE);
    expect(allFiles()).not.toContain("install_");
  });

  it("counts usage per UTC day, written on flush and on a new day", async () => {
    const store = await open();
    store.count("start_task");
    store.count("start_task");
    store.count("approve");
    expect(store.list({ types: ["usage"] }).entries).toEqual([]);
    clock.advance(DAY);
    store.count("finish_merge");
    store.close();
    const usage = store.list({ types: ["usage"] }).entries;
    expect(usage.map((entry) => entry.type === "usage" && { day: entry.day, counts: entry.counts })).toEqual([
      { day: "2026-11-26", counts: [{ action: "finish_merge", count: 1 }] },
      { day: "2026-11-25", counts: [{ action: "start_task", count: 2 }, { action: "approve", count: 1 }] },
    ]);
  });

  it("filters by type and time, newest first, and caps the reply", async () => {
    const store = await open();
    for (let i = 0; i < 5; i++) {
      store.warning("engine", "item_not_loaded");
      clock.advance(1000);
    }
    store.crash("desktop", "unclean_exit");
    expect(store.list({ types: ["crash"] }).entries).toHaveLength(1);
    const ranged = store.list({ types: ["warning"], since: START + 1000, until: START + 3000 });
    expect(ranged.entries.map((entry) => entry.at)).toEqual([START + 3000, START + 2000, START + 1000]);
    expect(store.list({ limit: 2 })).toMatchObject({ truncated: true, entries: [{ type: "crash" }, { type: "warning" }] });
  });

  it("records the update warnings a client reports, with no text beyond the code", async () => {
    const store = await open();
    for (const code of ["update_check_failed", "update_download_failed", "update_install_failed"] as const) {
      store.report({ type: "warning", source: "desktop", code });
    }
    const warnings = store.list({ types: ["warning"] }).entries;
    expect(warnings.map((entry) => (entry.type === "warning" ? entry.code : undefined)).sort()).toEqual(["update_check_failed", "update_download_failed", "update_install_failed"]);
    for (const entry of warnings) expect(DiagnosticEntrySchema.safeParse(entry).success).toBe(true);
  });

  it("deletes by ids and all, on disk too", async () => {
    const store = await open();
    store.warning("engine", "item_not_loaded");
    store.warning("engine", "index_rebuilt");
    store.warning("renderer", "renderer_unresponsive");
    const [first] = store.list().entries;
    expect(store.delete({ ids: [first!.id, "diag_00000000-0000-7000-8000-000000000000" as DiagnosticId] })).toBe(1);
    expect(lines()).toHaveLength(2);
    // The first store is still open, so the second also records a crash; only warnings count here.
    expect((await open()).list({ types: ["warning"] }).entries).toHaveLength(2);
    expect(store.delete({ all: true })).toBe(2);
    expect(readFileSync(join(dir, ENTRIES_FILE), "utf8")).toBe("");
  });

  it("keeps collecting on while the answer is Share", async () => {
    const store = await open();
    store.updateSettings({ collect: false });
    expect(store.updateSettings({ sharing: "share" }).collect).toBe(true);
    expect(store.updateSettings({ collect: false }).collect).toBe(true);
    store.updateSettings({ sharing: "dont_share" });
    expect(store.updateSettings({ collect: false }).collect).toBe(false);
  });

  it("stops writing when collecting is off, and keeps the switch across restarts", async () => {
    const store = await open();
    store.count("approve");
    store.updateSettings({ collect: false });
    store.error("engine", "request", new Error("x"));
    store.warning("engine", "index_rebuilt");
    store.crash("desktop", "unclean_exit");
    store.report({ type: "usage", action: "expand_view" });
    store.close();
    expect(store.list().entries).toEqual([]);
    const again = await open();
    expect(again.settings().collect).toBe(false);
    again.error("engine", "request", new Error("x"));
    expect(again.list().entries).toEqual([]);
  });

  it("tells when entries are recorded or deleted, and not for a delete that removes nothing", async () => {
    let calls = 0;
    const store = await open({ onEntries: () => calls++ });
    store.warning("engine", "index_rebuilt");
    store.count("approve");
    expect(calls).toBe(1);
    store.flushUsage();
    expect(calls).toBe(2);
    store.delete({ ids: ["diag_00000000-0000-7000-8000-000000000000" as DiagnosticId] });
    expect(calls).toBe(2);
    store.delete({ all: true });
    expect(calls).toBe(3);
    store.updateSettings({ collect: false });
    store.warning("engine", "index_rebuilt");
    expect(calls).toBe(3);
  });

  it("detects a crash by the marker a clean stop removes", async () => {
    let changes = 0;
    const first = await open();
    expect(first.crashedLastTime).toBe(false);
    expect(lstatSync(join(dir, RUNNING_FILE)).isFile()).toBe(true);
    // No close(): the engine died.
    const second = await open({ onChange: () => changes++ });
    expect(second.crashedLastTime).toBe(true);
    expect(second.list({ types: ["crash"] }).entries).toMatchObject([{ source: "engine", kind: "unclean_exit" }]);
    expect(second.settings().crashWaiting).toBe(true);
    expect(changes).toBe(1);
    clock.advance(1);
    expect(second.updateSettings({ crashSeen: true }).crashWaiting).toBe(false);
    second.close();
    expect(() => lstatSync(join(dir, RUNNING_FILE))).toThrow();
    const third = await open();
    expect(third.crashedLastTime).toBe(false);
    expect(third.settings().crashWaiting).toBe(false);
  });

  describe("an engine the app killed", () => {
    // Every test store writes the pid of this process into the running marker.
    const killed = async (note: (() => void) | undefined) => {
      await open();
      note?.();
      const next = await open();
      return next;
    };

    it("is not a crash when the app left its note, and the note is used once", async () => {
      const next = await killed(() => expect(markStoppedByApp(dir, process.pid, clock.now())).toBe(true));
      expect(next.crashedLastTime).toBe(false);
      expect(next.list({ types: ["crash"] }).entries).toEqual([]);
      expect(next.settings().crashWaiting).toBe(false);
      expect(() => lstatSync(join(dir, STOPPED_BY_APP_FILE))).toThrow();
      // Killed again with no new note: that one is a crash.
      expect((await open()).list({ types: ["crash"] }).entries).toHaveLength(1);
    });

    it("is a crash with no note, with a note for another engine, or with an old, future or damaged note", async () => {
      const cases: Array<() => void> = [
        () => undefined,
        () => markStoppedByApp(dir, process.pid + 1, clock.now()),
        () => markStoppedByApp(dir, process.pid, clock.now() - STOPPED_BY_APP_MAX_AGE_MS - 1),
        () => markStoppedByApp(dir, process.pid, clock.now() + 10 * 60_000),
        () => writeFileSync(join(dir, STOPPED_BY_APP_FILE), "{not json"),
        () => writeFileSync(join(dir, STOPPED_BY_APP_FILE), JSON.stringify({ pid: String(process.pid), at: clock.now() })),
      ];
      for (const note of cases) {
        rmSync(dir, { recursive: true, force: true });
        const next = await killed(note);
        expect(next.crashedLastTime).toBe(true);
        expect(next.list({ types: ["crash"] }).entries).toHaveLength(1);
        // Used or not, the note is gone.
        expect(() => lstatSync(join(dir, STOPPED_BY_APP_FILE))).toThrow();
      }
    });

    it("honours a note a minute ahead of the clock, and one days old", async () => {
      for (const at of [clock.now() + 60_000, clock.now() - 20 * DAY]) {
        rmSync(dir, { recursive: true, force: true });
        const next = await killed(() => void markStoppedByApp(dir, process.pid, at));
        expect(next.crashedLastTime).toBe(false);
      }
    });

    it("names the diagnostics folder of a home the same for the app and the engine", () => {
      expect(diagnosticsDirOf(root)).toBe(dir);
    });

    it("keeps a note from waiting for a later crash when the last engine stopped cleanly", async () => {
      const first = await open();
      first.close();
      markStoppedByApp(dir, process.pid, clock.now());
      const second = await open();
      expect(second.crashedLastTime).toBe(false);
      expect(() => lstatSync(join(dir, STOPPED_BY_APP_FILE))).toThrow();
      // A real crash after that is recorded.
      expect((await open()).crashedLastTime).toBe(true);
    });

    it("does not follow a link in place of the note, and removes the link", async () => {
      await open();
      const target = join(root, "target.json");
      writeFileSync(target, JSON.stringify({ pid: process.pid, at: clock.now() }));
      symlinkSync(target, join(dir, STOPPED_BY_APP_FILE));
      const next = await open();
      expect(next.crashedLastTime).toBe(true);
      expect(() => lstatSync(join(dir, STOPPED_BY_APP_FILE))).toThrow();
      expect(readFileSync(target, "utf8")).toContain("pid");
    });

    it("writes the note over a link without writing to its target", () => {
      mkdirSync(dir, { recursive: true });
      const target = join(root, "target.txt");
      writeFileSync(target, "keep");
      symlinkSync(target, join(dir, STOPPED_BY_APP_FILE));
      expect(markStoppedByApp(dir, 1, clock.now())).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("keep");
      expect(lstatSync(join(dir, STOPPED_BY_APP_FILE)).isFile()).toBe(true);
    });

    it("cannot write a note where there is no folder", () => {
      expect(markStoppedByApp(join(root, "missing"), 1, clock.now())).toBe(false);
    });
  });

  it("marks only a recorded crash as seen", async () => {
    const savedSeenAt = () => JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8")).crashSeenAt;
    const store = await open();
    // No crash entry: nothing to mark, whatever the time.
    clock.advance(5);
    expect(store.updateSettings({ crashSeen: true }).crashWaiting).toBe(false);
    expect(savedSeenAt()).toBeNull();

    store.crash("desktop", "unclean_exit");
    const crashAt = clock.now();
    expect(store.settings().crashWaiting).toBe(true);
    clock.advance(10);
    expect(store.updateSettings({ crashSeen: true }).crashWaiting).toBe(false);
    expect(savedSeenAt()).toBe(crashAt);

    // Deleting or sending the seen entry never brings the notice back; a later crash does.
    store.delete({ all: true });
    expect(store.settings().crashWaiting).toBe(false);
    clock.advance(1);
    store.crash("desktop", "unclean_exit");
    expect(store.settings().crashWaiting).toBe(true);
  });

  it("marks the newest of several crashes as seen", async () => {
    const store = await open();
    store.crash("desktop", "unclean_exit");
    clock.advance(7);
    store.crash("renderer", "unclean_exit");
    const newest = clock.now();
    clock.advance(100);
    store.updateSettings({ crashSeen: true });
    expect(JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8")).crashSeenAt).toBe(newest);
  });

  it("leaves the seen time alone when collecting is off and no crash was recorded", async () => {
    const store = await open();
    store.updateSettings({ collect: false });
    clock.advance(5);
    store.crash("engine", "unclean_exit");
    expect(store.updateSettings({ crashSeen: true }).crashWaiting).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8")).crashSeenAt).toBeNull();
    store.updateSettings({ collect: true });
    clock.advance(5);
    store.crash("engine", "unclean_exit");
    expect(store.settings().crashWaiting).toBe(true);
  });

  describe("sharing", () => {
    const saved = () => JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8")) as { supportId: string | null; codeSalt: string; pendingForget: unknown[] };

    it("starts unanswered, with no support id and no sharing", async () => {
      const store = await open();
      expect(store.firstUse).toBe(true);
      expect(store.settings()).toEqual({ collect: true, crashWaiting: false, sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 }, supportId: null, sharingSince: null, canIncludeEarlier: false, pendingForget: [] });
      expect((await open()).firstUse).toBe(false);
    });

    it("makes a v4 support id on Share, with a new salt, session and the time sharing began, and keeps it over a reopen", async () => {
      const store = await open();
      const salt = saved().codeSalt;
      const session = store.sessionId;
      clock.advance(5000);
      const shared = store.updateSettings({ sharing: "share" });
      expect(shared.sharing).toEqual({ answer: "share", listVersion: SHARING_LIST_VERSION, answeredAt: START + 5000, asked: 0 });
      expect(shared.supportId).toMatch(/^support_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(shared.sharingSince).toBe(START + 5000);
      expect(saved().codeSalt).not.toBe(salt);
      expect(store.sessionId).not.toBe(session);
      expect((await open()).settings().supportId).toBe(shared.supportId);
    });

    it("keeps the id when the user agrees again, as to a longer list", async () => {
      const store = await open();
      const first = store.updateSettings({ sharing: "share" });
      const session = store.sessionId;
      clock.advance(1000);
      const again = store.updateSettings({ sharing: "share" });
      expect(again.supportId).toBe(first.supportId);
      expect(again.sharingSince).toBe(first.sharingSince);
      expect(store.sessionId).toBe(session);
    });

    it("makes no id for Don't share, and counts how often the question was shown, at most twice", async () => {
      const store = await open();
      store.updateSettings({ asked: true });
      store.updateSettings({ asked: true });
      expect(store.updateSettings({ asked: true }).sharing.asked).toBe(2);
      const answered = store.updateSettings({ sharing: "dont_share" });
      expect(answered).toMatchObject({ sharing: { answer: "dont_share", listVersion: null, answeredAt: START, asked: 0 }, supportId: null, sharingSince: null });
    });

    it("removes the id on Dont share, and makes a new one, salt and session on Share again", async () => {
      const store = await open();
      const first = store.updateSettings({ sharing: "share" });
      const salt = saved().codeSalt;
      const session = store.sessionId;
      const off = store.updateSettings({ sharing: "dont_share" });
      expect(off.supportId).toBeNull();
      expect(saved().supportId).toBeNull();
      expect(allFiles()).not.toContain(first.supportId as string);
      clock.advance(1000);
      const on = store.updateSettings({ sharing: "share" });
      expect(on.supportId).not.toBe(first.supportId);
      expect(on.sharingSince).toBe(START + 1000);
      expect(saved().codeSalt).not.toBe(salt);
      expect(store.sessionId).not.toBe(session);
    });

    it("makes a new salt and session on Dont share, so a later manual send cannot be joined to the old id, and drops the counts", async () => {
      const store = await open();
      store.updateSettings({ sharing: "share" });
      const salt = saved().codeSalt;
      const session = store.sessionId;
      const code = store.itemCode("item_1");
      store.count("start_task");
      store.updateSettings({ sharing: "dont_share" });
      expect(saved().codeSalt).not.toBe(salt);
      expect(store.sessionId).not.toBe(session);
      expect(store.itemCode("item_1")).not.toBe(code);
      store.flushUsage();
      expect(store.list({ types: ["usage"] }).entries).toEqual([]);
      // Without an id there was nothing to renew: a repeated answer changes nothing.
      const next = store.sessionId;
      store.updateSettings({ sharing: "dont_share" });
      expect(store.sessionId).toBe(next);
    });

    it("tells whether the earlier entries can still be added", async () => {
      const store = await open();
      expect(store.updateSettings({ sharing: "share" }).canIncludeEarlier).toBe(true);
      expect(store.updateSettings({ resetSupportId: true }).canIncludeEarlier).toBe(false);
      expect(store.updateSettings({ sharing: "dont_share" }).canIncludeEarlier).toBe(false);
      expect(store.updateSettings({ sharing: "share" }).canIncludeEarlier).toBe(false);
      const fresh = await open({ dir: join(root, "other") });
      fresh.updateSettings({ sharing: "share" });
      expect(fresh.updateSettings({ includeEarlier: true }).canIncludeEarlier).toBe(false);
    });

    it("lists as unsent only entries after the sharing period began, not those of the same millisecond", async () => {
      const store = await open();
      store.warning("engine", "index_rebuilt");
      store.updateSettings({ sharing: "share" });
      expect(store.list({ unsent: true }).entries).toEqual([]);
      clock.advance(1);
      store.warning("engine", "index_rebuilt");
      expect(store.list({ unsent: true }).entries).toHaveLength(1);
      expect(store.list().entries).toHaveLength(2);
      // With includeEarlier the earlier entries are taken too; with sharing off nothing is cut.
      store.updateSettings({ includeEarlier: true });
      expect(store.list({ unsent: true }).entries).toHaveLength(2);
      store.updateSettings({ sharing: "dont_share" });
      expect(store.list({ unsent: true }).entries).toHaveLength(2);
    });

    it("gives the start of a session recorded the moment a new id was made a time after it, so the new id sends it", async () => {
      const store = await open();
      store.updateSettings({ sharing: "share" });
      const { sharingSince } = store.settings();
      store.sessionStart({ reason: "start", previousAppVersion: null, client: "desktop", setup: { clis: [], git: "ok", sandbox: "ok", repos: "0" } });
      store.warning("engine", "index_rebuilt");
      const [warning, start] = [store.list({ types: ["warning"] }).entries[0]!, store.list({ types: ["session_start"] }).entries[0]!];
      expect(start.at).toBe(sharingSince! + 1);
      // Only the start is moved: any other entry keeps the time it was recorded.
      expect(warning.at).toBe(sharingSince);
      expect(store.list({ unsent: true }).entries).toEqual([start]);
    });

    it("tells the version an AI CLI printed as it was last set, and null when it is not known or does not fit", async () => {
      const store = await open();
      store.setClis([{ cliId: "claude-code", version: "2.1.331" }, { cliId: "codex-cli", version: "has spaces and /paths" }]);
      expect(store.cliVersion("claude-code")).toBe("2.1.331");
      expect(store.cliVersion("codex-cli")).toBeNull();
      expect(store.cliVersion("ollama")).toBeNull();
    });

    it("keeps the id of a user who wants what was sent deleted aside until the receiver confirms, over a reopen and a new Share", async () => {
      const store = await open();
      const first = store.updateSettings({ sharing: "share" });
      const off = store.updateSettings({ sharing: "dont_share", forget: true });
      expect(off).toMatchObject({ supportId: null, pendingForget: [first.supportId] });
      expect((await open()).settings().pendingForget).toEqual([first.supportId]);
      const on = store.updateSettings({ sharing: "share" });
      expect(on.pendingForget).toEqual([first.supportId]);
      expect(on.supportId).not.toBe(first.supportId);
      expect(store.updateSettings({ forgetDone: first.supportId as string }).pendingForget).toEqual([]);
      expect(saved().pendingForget).toEqual([]);
    });

    it("keeps every request to forget: a second one does not replace the first, and a confirmation clears only its own id", async () => {
      const store = await open();
      const a = store.updateSettings({ sharing: "share" }).supportId as string;
      store.updateSettings({ sharing: "dont_share", forget: true });
      const b = store.updateSettings({ sharing: "share" }).supportId as string;
      expect(store.updateSettings({ sharing: "dont_share", forget: true }).pendingForget).toEqual([a, b]);
      expect(store.updateSettings({ forgetDone: a }).pendingForget).toEqual([b]);
      expect(store.updateSettings({ forgetDone: a }).pendingForget).toEqual([b]);
      expect(store.updateSettings({ forgetDone: b }).pendingForget).toEqual([]);
    });

    it("leaves a settings file that does not load as it is, however many reports carry the app version", async () => {
      const store = await open();
      store.close();
      const newer = JSON.stringify({ schemaVersion: 3, collect: true, pendingForget: ["support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60"] });
      writeFileSync(join(dir, SETTINGS_FILE), newer);
      const again = await open();
      again.setAppVersion("0.1.1");
      expect(again.settings().pendingForget).toEqual([]);
      expect(readFileSync(join(dir, SETTINGS_FILE), "utf8")).toBe(newer);
      // The user's own choice replaces it.
      again.updateSettings({ collect: true });
      expect(JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8")).schemaVersion).toBe(2);
    });

    it("keeps the request to forget for 90 days, however long the computer cannot send, and drops it after", async () => {
      const store = await open();
      const first = store.updateSettings({ sharing: "share" });
      store.updateSettings({ sharing: "dont_share", forget: true });
      clock.advance(89 * DAY);
      expect((await open()).settings().pendingForget).toEqual([first.supportId]);
      clock.advance(2 * DAY);
      expect(store.settings().pendingForget).toEqual([]);
      expect(saved().pendingForget).toEqual([]);
      expect((await open()).settings().pendingForget).toEqual([]);
    });

    it("keeps no id aside when there was none to forget", async () => {
      const store = await open();
      expect(store.updateSettings({ sharing: "dont_share", forget: true }).pendingForget).toEqual([]);
    });

    it("resets the id with a new salt, session and start time, only while sharing", async () => {
      const store = await open();
      expect(store.updateSettings({ resetSupportId: true }).supportId).toBeNull();
      const first = store.updateSettings({ sharing: "share" });
      const salt = saved().codeSalt;
      const session = store.sessionId;
      clock.advance(1000);
      const reset = store.updateSettings({ resetSupportId: true });
      expect(reset.supportId).not.toBe(first.supportId);
      expect(reset.sharingSince).toBe(START + 1000);
      expect(reset.sharing.answer).toBe("share");
      expect(saved().codeSalt).not.toBe(salt);
      expect(store.sessionId).not.toBe(session);
    });

    it("lets automatic sends take the entries from before the answer, while no second id exists", async () => {
      const store = await open();
      store.warning("engine", "index_rebuilt");
      clock.advance(1000);
      expect(store.updateSettings({ sharing: "share", includeEarlier: true }).sharingSince).toBe(0);
    });

    it("never lets entries from an earlier id reach a new one: after a reset or Share again, includeEarlier does nothing", async () => {
      const store = await open();
      store.updateSettings({ sharing: "share" });
      clock.advance(1000);
      const reset = store.updateSettings({ resetSupportId: true, includeEarlier: true });
      expect(reset.sharingSince).toBe(START + 1000);
      store.updateSettings({ sharing: "dont_share" });
      clock.advance(1000);
      const again = store.updateSettings({ sharing: "share", includeEarlier: true });
      expect(again.sharingSince).toBe(START + 2000);
      expect(store.updateSettings({ includeEarlier: true }).sharingSince).toBe(START + 2000);
    });

    it("never gives the salt to a reply, an entry or a list", async () => {
      const store = await open();
      store.updateSettings({ sharing: "share" });
      store.itemCode("item_1");
      store.warning("engine", "index_rebuilt");
      const salt = saved().codeSalt;
      expect(JSON.stringify([store.settings(), store.list()])).not.toContain(salt);
      expect(readFileSync(join(dir, ENTRIES_FILE), "utf8")).not.toContain(salt);
    });

    it("makes item and workflow codes of 16 hex that depend on the salt and the kind", async () => {
      const store = await open();
      const item = store.itemCode("item_1");
      expect(item).toMatch(/^[0-9a-f]{16}$/);
      expect(store.itemCode("item_1")).toBe(item);
      expect(store.itemCode("item_2")).not.toBe(item);
      expect(store.workflowCode("item_1")).not.toBe(item);
      store.updateSettings({ sharing: "share" });
      expect(store.itemCode("item_1")).not.toBe(item);
    });

    it("remembers the app version of the last session, as the previous one for the next", async () => {
      const store = await open();
      expect(store.previousAppVersion).toBeNull();
      store.setAppVersion("0.1.0");
      store.setAppVersion("not a version!");
      const next = await open();
      expect(next.previousAppVersion).toBe("0.1.0");
      next.setAppVersion("0.1.1");
      expect((await open()).previousAppVersion).toBe("0.1.1");
    });
  });

  describe("upgrade from version 1", () => {
    const V1_ENTRY = {
      schemaVersion: 1,
      id: "diag_0197a3b0-0000-7000-8000-000000000003",
      at: START - 1000,
      installId: "install_0197a3b0-0000-7000-8000-000000000001",
      sessionId: "session_0197a3b0-0000-7000-8000-000000000002",
      appVersion: "0.1.0",
      engineVersion: "0.1.0",
      clis: [{ cliId: "claude-code", version: "2.1.3" }],
      machine: MACHINE,
      type: "warning",
      source: "engine",
      code: "index_rebuilt",
    };

    it("reads version 1 settings and entries, keeps the choices, drops the install id, and answers no sharing question for the user", async () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify({ schemaVersion: 1, collect: false, installId: "install_0197a3b0-0000-7000-8000-000000000001", crashSeenAt: 5 }));
      writeFileSync(join(dir, ENTRIES_FILE), `${JSON.stringify(V1_ENTRY)}\n`);
      const store = await open();
      expect(store.firstUse).toBe(false);
      expect(store.settings()).toEqual({ collect: false, crashWaiting: false, sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 }, supportId: null, sharingSince: null, canIncludeEarlier: false, pendingForget: [] });
      // Entries of the install-id period never go out under a support id.
      expect(store.updateSettings({ sharing: "share", includeEarlier: true }).sharingSince).toBe(START);
      const [entry] = store.list().entries;
      expect(entry).toMatchObject({ schemaVersion: 2, id: V1_ENTRY.id, type: "warning", code: "index_rebuilt" });
      expect(entry).not.toHaveProperty("installId");
      expect(entry).not.toHaveProperty("machine");
      // Both files are written anew: no install id stays on disk.
      expect(allFiles()).not.toContain("install_");
      expect(JSON.parse(readFileSync(join(dir, SETTINGS_FILE), "utf8"))).toMatchObject({ schemaVersion: 2, collect: true, crashSeenAt: 5 });
      expect(lines()).toEqual([entry]);
    });

    it("keeps only the name and the frames of a version 1 error's stack, and writes the file anew", async () => {
      mkdirSync(dir, { recursive: true });
      const error = { ...V1_ENTRY, type: "error", where: "request", name: "Error", fingerprint: "0123456789abcdef", stack: "Error: the message CANARYMESSAGE is here\n    at run (file.js:1:1)\n    at a (node:internal/fs:1:1)" };
      delete (error as Record<string, unknown>).code;
      delete (error as Record<string, unknown>).source;
      writeFileSync(join(dir, ENTRIES_FILE), `${JSON.stringify({ ...error, source: "engine" })}\n`);
      const store = await open();
      expect(store.list().entries[0]).toMatchObject({ type: "error", stack: "Error\n    at a (node:internal/fs:1:1)" });
      expect(allFiles()).not.toContain("CANARYMESSAGE");
    });

    it("drops a version 1 entry that does not fit", async () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ENTRIES_FILE), `${JSON.stringify({ ...V1_ENTRY, code: "not_a_code" })}\n${JSON.stringify({ ...V1_ENTRY, schemaVersion: 3 })}\n`);
      expect((await open()).list().entries).toEqual([]);
    });
  });

  describe("events", () => {
    const SAMPLE_CALL = sampleEvents().find((event) => event.type === "agent_call");
    const SAMPLE_OUTCOME = sampleEvents().find((event) => event.type === "item_outcome");
    const SAMPLE_START = sampleEvents().find((event) => event.type === "session_start");
    /** An event's own fields, without the envelope the store adds. */
    const envelope = ["schemaVersion", "id", "at", "sessionId", "appVersion", "engineVersion", "type"];
    const strip = (event: object | undefined): Record<string, unknown> => Object.fromEntries(Object.entries(event ?? {}).filter(([key]) => !envelope.includes(key)));

    it("records a session start, an agent call and an item outcome from their fields", async () => {
      const store = await open();
      store.sessionStart(strip(SAMPLE_START) as never);
      store.agentCall(strip(SAMPLE_CALL) as never);
      store.itemOutcome(strip(SAMPLE_OUTCOME) as never);
      expect(store.list().entries.map((entry) => entry.type).reverse()).toEqual(["session_start", "agent_call", "item_outcome"]);
      expect(lines()).toHaveLength(3);
    });

    it("drops an event that does not fit its schema, and records none while collecting is off", async () => {
      const logged: string[] = [];
      const store = await open({ log: (message) => logged.push(message) });
      store.agentCall({ ...strip(SAMPLE_CALL), reason: "because I said so" } as never);
      store.agentCall({ ...strip(SAMPLE_CALL), step: { id: null, index: 5, of: 2, role: "custom" } } as never);
      store.agentCall({ ...strip(SAMPLE_CALL), model: "a model with spaces and Northwind" } as never);
      expect(store.list().entries).toEqual([]);
      expect(logged.filter((message) => message.startsWith("dropped a diagnostic"))).toHaveLength(3);
      store.updateSettings({ collect: false });
      store.agentCall(strip(SAMPLE_CALL) as never);
      expect(store.list().entries).toEqual([]);
    });
  });

  describe("sent marks", () => {
    const record = (store: DiagnosticsStore, count: number): DiagnosticId[] => {
      for (let i = 0; i < count; i++) {
        clock.advance(1);
        store.warning("engine", "item_not_loaded");
      }
      return store.list({ limit: 200 }).entries.map((entry) => entry.id as DiagnosticId).reverse();
    };

    it("lists the unsent entries, with the marks of the sent ones apart from the entries", async () => {
      const store = await open();
      const [a, b, c] = record(store, 3) as [DiagnosticId, DiagnosticId, DiagnosticId];
      expect(store.markSent([a, b], "sent")).toBe(2);
      expect(store.list({ unsent: true }).entries.map((entry) => entry.id)).toEqual([c]);
      const all = store.list();
      expect(all.entries).toHaveLength(3);
      expect(all.marks).toEqual({ [a]: { state: "sent", at: clock.now() }, [b]: { state: "sent", at: clock.now() } });
      expect(JSON.stringify(all.entries)).not.toContain("sent");
    });

    it("marks an entry not sent after its third refusal, and then lists it no more as unsent", async () => {
      const store = await open();
      const [a, b] = record(store, 2) as [DiagnosticId, DiagnosticId];
      store.markSent([a, b], "refused");
      store.markSent([a], "refused");
      expect(store.list({ unsent: true }).entries).toHaveLength(2);
      expect(store.list().marks).toEqual({});
      store.markSent([a], "refused");
      expect(store.list({ unsent: true }).entries.map((entry) => entry.id)).toEqual([b]);
      expect(store.list().marks).toEqual({ [a]: { state: "not_sent", at: clock.now() } });
    });

    it("lets a late success take an entry that was refused, ignores unknown ids and entries sent already, and does not send twice", async () => {
      const store = await open();
      const [a] = record(store, 1) as [DiagnosticId];
      store.markSent([a], "refused");
      expect(store.markSent([a, "diag_0197a3b0-0000-7000-8000-0000000000ff" as DiagnosticId], "sent")).toBe(1);
      const sentAt = clock.now();
      clock.advance(10);
      expect(store.markSent([a], "sent")).toBe(0);
      expect(store.markSent([a], "refused")).toBe(0);
      expect(store.list().marks).toEqual({ [a]: { state: "sent", at: sentAt } });
    });

    it("keeps the marks over a reopen, and drops the marks of entries that are gone", async () => {
      const store = await open();
      const [a, b] = record(store, 2) as [DiagnosticId, DiagnosticId];
      store.markSent([a, b], "sent");
      store.delete({ ids: [b] });
      store.close();
      expect(JSON.parse(readFileSync(join(dir, OUTBOX_FILE), "utf8")).sent).toEqual({ [a]: clock.now() });
      expect((await open()).list().marks).toEqual({ [a]: { state: "sent", at: clock.now() } });
    });

    it("starts with no marks when the outbox does not load", async () => {
      const store = await open();
      const [a] = record(store, 1) as [DiagnosticId];
      store.markSent([a], "sent");
      store.close();
      writeFileSync(join(dir, OUTBOX_FILE), "not json");
      expect((await open()).list({ unsent: true }).entries).toHaveLength(1);
    });

    it("drops the entries a send took first when the file is full, before older ones that were not sent", async () => {
      const store = await open();
      const ids = record(store, 10);
      store.markSent([ids[5]!, ids[6]!], "sent");
      store.close();
      const sizes = lines().map((line) => entryBodyBytes(DiagnosticEntrySchema.parse(line)));
      const total = sizes.reduce((sum, size) => sum + size, 0);
      // A cap whose 80% is reached when exactly the two sent entries are gone.
      const again = await open({ maxBytes: Math.ceil((total - sizes[5]! - sizes[6]!) / 0.8) + 5 });
      const kept = again.list({ limit: 200 }).entries.map((entry) => entry.id);
      expect(kept).toHaveLength(8);
      expect(kept).not.toContain(ids[5]);
      expect(kept).not.toContain(ids[6]);
      expect(kept).toContain(ids[0]);
    });

    it("drops the oldest entries when the sent ones are not enough", async () => {
      const store = await open();
      const ids = record(store, 10);
      store.markSent([ids[9]!], "sent");
      store.close();
      const sizes = lines().map((line) => entryBodyBytes(DiagnosticEntrySchema.parse(line)));
      const again = await open({ maxBytes: Math.ceil((sizes.reduce((sum, size) => sum + size, 0) - 4 * sizes[0]!) / 0.8) + 5 });
      const kept = again.list({ limit: 200 }).entries.map((entry) => entry.id);
      expect(kept).not.toContain(ids[9]);
      expect(kept).not.toContain(ids[0]);
      expect(kept).toContain(ids[8]);
    });
  });

  it("drops entries older than the age cap, and the oldest past the size cap", async () => {
    const store = await open({ maxBytes: 20_000 });
    store.warning("engine", "item_not_loaded");
    clock.advance(31 * DAY);
    store.warning("engine", "index_rebuilt");
    expect(store.list().entries.map((entry) => entry.type === "warning" && entry.code)).toEqual(["index_rebuilt"]);
    for (let i = 0; i < 100; i++) {
      clock.advance(1);
      store.error("engine", "request", new Error(`failure ${i}`));
    }
    const size = readFileSync(join(dir, ENTRIES_FILE)).length;
    expect(size).toBeLessThanOrEqual(20_000);
    const kept = store.list({ limit: 200 }).entries;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.at(0)?.at).toBe(clock.now());
    expect(lines()).toHaveLength(kept.length);
  });

  it("keeps the file within 2 MB by default, oldest dropped first", async () => {
    expect(MAX_DIAGNOSTICS_BYTES).toBe(2 * 1024 * 1024);
    let store = await open();
    // Long stacks, so the cap is passed well before the last entry.
    const stack = `Error: big\n${Array.from({ length: 29 }, (_, i) => `    at frame${i}${"x".repeat(90)} (node:internal/util:${i}:1)`).join("\n")}`;
    store.report({ type: "error", source: "renderer", where: "uncaught", stack });
    // The first 1200 by one write, about 1.8 MB, under the cap; the last 400 are real reports, which pass it and prune.
    store = await fill(store, 1199);
    const oldestAfterOpen = (lines()[0] as { at: number }).at;
    expect(oldestAfterOpen).toBe(START);
    for (let i = 0; i < 400; i++) {
      clock.advance(1);
      store.report({ type: "error", source: "renderer", where: "uncaught", stack });
    }
    const size = readFileSync(join(dir, ENTRIES_FILE)).length;
    expect(size).toBeLessThanOrEqual(MAX_DIAGNOSTICS_BYTES);
    expect(size).toBeGreaterThan(MAX_DIAGNOSTICS_BYTES * 0.5);
    expect(bodyBytes()).toBeLessThanOrEqual(MAX_DIAGNOSTICS_BYTES);
    const kept = lines() as { at: number }[];
    expect(kept.length).toBeLessThan(1600);
    expect(kept.at(-1)?.at).toBe(clock.now());
    expect(kept[0]?.at).toBeGreaterThan(START + 1);
    // The oldest entry of the seed is gone: the real reports pruned.
    expect(kept[0]?.at).toBeGreaterThan(oldestAfterOpen);
  });

  it("counts the cap in bytes of the sent body, so a store full of small entries still goes out in one request", async () => {
    let store = await open();
    // Warnings have the most indentation for their size: the body is about 1.3 times the file.
    store.warning("engine", "index_rebuilt");
    // The first 5800 by one write, the last 200 as real warnings.
    store = await fill(store, 5799);
    for (let i = 0; i < 200; i++) {
      clock.advance(1);
      store.warning("engine", "index_rebuilt");
    }
    expect(bodyBytes()).toBeLessThanOrEqual(MAX_DIAGNOSTICS_BYTES);
    expect(bodyBytes()).toBeGreaterThan(MAX_DIAGNOSTICS_BYTES * 0.75);
  });

  it("measures an existing file again on open and drops the oldest until the body fits", async () => {
    const store = await open({ maxBytes: 1_000_000 });
    for (let i = 0; i < 400; i++) {
      clock.advance(1);
      store.warning("engine", "index_rebuilt");
    }
    store.close();
    const fileBytes = readFileSync(join(dir, ENTRIES_FILE)).length;
    expect(bodyBytes()).toBeGreaterThan(fileBytes);
    // A cap between the file's size and the body's: only the body measure prunes.
    const cap = Math.floor((fileBytes + bodyBytes()) / 2);
    const again = await open({ maxBytes: cap });
    again.close();
    expect(bodyBytes()).toBeLessThanOrEqual(cap);
    expect((lines().at(-1) as { at: number }).at).toBe(clock.now());
  });

  it("drops lines that do not parse, and starts anew from a file it cannot read", async () => {
    const store = await open();
    store.warning("engine", "index_rebuilt");
    store.close();
    writeFileSync(join(dir, ENTRIES_FILE), `${readFileSync(join(dir, ENTRIES_FILE), "utf8")}not json\n{"type":"error"}\n`);
    expect((await open()).list().entries).toHaveLength(1);
    expect(lines()).toHaveLength(1);
  });

  it("fails closed on a settings file it cannot load, and leaves it as it is", async () => {
    const store = await open();
    store.updateSettings({ collect: false });
    store.close();
    const newer = JSON.stringify({ schemaVersion: 3, collect: false, crashSeenAt: null, extra: true });
    writeFileSync(join(dir, SETTINGS_FILE), newer);
    const again = await open();
    expect(again.settings().collect).toBe(false);
    again.warning("engine", "index_rebuilt");
    expect(again.list().entries).toEqual([]);
    expect(readFileSync(join(dir, SETTINGS_FILE), "utf8")).toBe(newer);
  });

  it("starts anew from an entries file it cannot read, and prunes even then", async () => {
    const store = await open({ maxBytes: 1000 });
    store.close();
    writeFileSync(join(dir, ENTRIES_FILE), "x".repeat(5000));
    const again = await open({ maxBytes: 1000 });
    expect(again.list().entries).toEqual([]);
    expect(readFileSync(join(dir, ENTRIES_FILE), "utf8")).toBe("");
  });

  it("writes no counts from before a delete or a support id reset, and nothing after close", async () => {
    const store = await open();
    store.updateSettings({ sharing: "share" });
    store.count("approve");
    store.delete({ all: true });
    store.count("stop_item");
    store.updateSettings({ resetSupportId: true });
    store.flushUsage();
    expect(store.list().entries).toEqual([]);
    store.close();
    store.warning("engine", "index_rebuilt");
    store.error("engine", "uncaught", new Error("late"));
    expect(readdirSync(dir)).not.toContain(ENTRIES_FILE);
  });

  it("never writes through a planted symlink", async () => {
    const target = join(root, "elsewhere");
    writeFileSync(target, "keep\n");
    const store = await open();
    rmSync(join(dir, ENTRIES_FILE), { force: true });
    symlinkSync(target, join(dir, ENTRIES_FILE));
    store.warning("engine", "index_rebuilt");
    expect(readFileSync(target, "utf8")).toBe("keep\n");
  });
});
