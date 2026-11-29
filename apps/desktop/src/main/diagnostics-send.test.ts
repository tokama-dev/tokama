import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { EngineClient } from "@tokama/client";
import { DiagnosticsStore, diagnosticsBody, type DiagnosticId, entryText, EventsBatchSchema, manualClock, type ManualClock, MAX_BATCH_EVENTS, newId } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticsService, saveToFile } from "./diagnostics-send.js";
import { BATCH_LIMIT_BYTES, listPages, POST_TIMEOUT_MS, TELEMETRY_URLS } from "./event-batches.js";
import { storeClient } from "./testing/store-client.js";

const MACHINE = { os: "macos", osVersion: "15.2", distro: null, arch: "arm64", cpu: { family: "Apple M3 Pro", cores: 12 }, ramGb: "16-32", gpu: null } as const;

let dir: string;
let clock: ManualClock;
let store: DiagnosticsStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tk-send-"));
  clock = manualClock(Date.UTC(2026, 10, 25));
  store = await DiagnosticsStore.open({ dir, engineVersion: "0.1.0", machine: MACHINE, redaction: () => ({ codeRoots: [], paths: [], repoNames: [] }), clock });
});

let server: Server | undefined;
afterEach(async () => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  server?.closeAllConnections();
  await new Promise<void>((done) => (server === undefined ? done() : server.close(() => done())));
  server = undefined;
});

/** Records `count` warnings, each a millisecond after the one before; returns the ids of the newest 200 of them, oldest first. */
function record(count: number): DiagnosticId[] {
  const before = new Set(store.list().entries.map((entry) => entry.id));
  for (let n = 0; n < count; n++) {
    clock.advance(1);
    store.warning("engine", "index_rebuilt");
  }
  return store.list().entries.map((entry) => entry.id).filter((id) => !before.has(id)).reverse();
}

/**
 * Fills an empty store with `count` entries by one file write and one reopen, where `record` costs one
 * file append each: 6000 appends took seconds on a busy machine. The lines are copies of the one real
 * entry `add` records (a warning by default), each with its own id and a millisecond after the one before.
 * `maxBytes` raises the store's size cap, for a store that must hold more than the default 2 MB.
 */
async function seed(count: number, add: () => void = () => record(1), maxBytes?: number): Promise<void> {
  add();
  const file = join(dir, "entries.jsonl");
  const line = readFileSync(file, "utf8").trim();
  const warning = JSON.parse(line) as { id: string; at: number };
  store.close();
  const lines = Array.from({ length: count - 1 }, () => {
    clock.advance(1);
    return JSON.stringify({ ...warning, id: newId("diag", clock.now()), at: clock.now() });
  });
  appendFileSync(file, `${lines.join("\n")}\n`);
  store = await DiagnosticsStore.open({ dir, engineVersion: "0.1.0", machine: MACHINE, redaction: () => ({ codeRoots: [], paths: [], repoNames: [] }), clock, ...(maxBytes !== undefined && { maxBytes }) });
}

/** A local receiver: records each unpacked body and answers `status` (null: never answers). */
async function receiver(status: number | null | ((n: number) => number) = 201): Promise<{ urls: { events: URL; forget: URL }; bodies: string[] }> {
  const bodies: string[] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(gunzipSync(Buffer.concat(chunks)).toString("utf8"));
      const answer = typeof status === "function" ? status(bodies.length) : status;
      if (answer === null) return;
      response.writeHead(answer, { "content-type": "application/json" });
      response.end(answer < 300 ? `{"id":"rep_${bodies.length}"}` : '{"error":"entries[0].code: not a known code"}');
    });
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/events`);
  return { urls: { events: url, forget: new URL("/v2/forget", url) }, bodies };
}

const noSave = async () => "cancelled" as const;
const service = (client: EngineClient, extra: Partial<Parameters<typeof diagnosticsService>[0]> = {}) => diagnosticsService({ client: () => client, urls: TELEMETRY_URLS, saveFile: noSave, ...extra });

describe("listPages", () => {
  it("reads every entry across pages, newest first, each once, with the marks and the batch facts", async () => {
    const ids = record(450);
    store.markSent([ids[0] as DiagnosticId], "sent");
    const listing = await listPages(storeClient(store).client);
    expect(listing?.entries).toHaveLength(450);
    expect(new Set(listing?.entries.map((e) => e.id)).size).toBe(450);
    expect(listing?.entries.map((e) => e.at)).toEqual([...(listing?.entries ?? [])].map((e) => e.at).sort((a, b) => b - a));
    expect(listing?.marks).toEqual({ [ids[0] as string]: { state: "sent", at: clock.now() } });
    expect(listing?.machine).toEqual(MACHINE);
    expect(listing?.clis).toEqual([]);
  });

  it("asks only for what a send may take with `unsent`", async () => {
    const ids = record(3);
    store.markSent([ids[0] as DiagnosticId], "sent");
    expect((await listPages(storeClient(store).client, { unsent: true }))?.entries.map((e) => e.id).sort()).toEqual([ids[1], ids[2]].sort());
  });

  it("fails rather than give a short list when more than a page shares one time", async () => {
    record(1);
    clock.advance(100);
    for (let n = 0; n < 250; n++) store.warning("engine", "index_rebuilt");
    expect(await listPages(storeClient(store).client)).toBeUndefined();
  });
});

describe("diagnosticsService", () => {
  it("loads each entry with its text, and sends those texts as one manual batch, gzipped, with no id of the user's", async () => {
    record(3);
    const { urls, bodies } = await receiver();
    const send = service(storeClient(store).client, { urls });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    expect(loaded.items.map((item) => item.text)).toEqual(loaded.items.map((item) => entryText(item.entry)));
    expect(await send.send(loaded.items.map((item) => item.entry.id))).toEqual({ ok: true, sent: 3, reports: ["rep_1"] });
    expect(bodies).toHaveLength(1);
    const batch = EventsBatchSchema.parse(JSON.parse(bodies[0] ?? ""));
    expect(batch.mode).toBe("manual");
    expect("supportId" in batch).toBe(false);
    expect("consentVersion" in batch).toBe(false);
    expect(batch.events).toEqual(loaded.items.map((item) => item.entry));
    expect(batch.machine).toEqual(MACHINE);
    // Each entry's text is a verbatim slice of the body.
    for (const item of loaded.items) expect(bodies[0]).toContain(item.text);
    expect(bodies[0]).not.toContain("install_");
  });

  it("gives each item the mark a send left on its entry, so the page can show Sent and Not sent", async () => {
    const [sent, refused, waiting] = record(3);
    store.markSent([sent as DiagnosticId], "sent");
    for (let n = 0; n < 3; n++) store.markSent([refused as DiagnosticId], "refused");
    const loaded = await service(storeClient(store).client).load();
    if (!loaded.ok) throw new Error("not loaded");
    const markOf = (id: DiagnosticId | undefined) => loaded.items.find((item) => item.entry.id === id)?.mark;
    expect(markOf(sent)).toEqual({ state: "sent", at: clock.now() });
    expect(markOf(refused)).toEqual({ state: "not_sent", at: clock.now() });
    expect(loaded.items.find((item) => item.entry.id === waiting)).not.toHaveProperty("mark");
  });

  it("removes only the sent entries; one recorded during the send stays", async () => {
    const [first, second, third] = record(3);
    const fake = storeClient(store);
    const { urls } = await receiver();
    const send = service(fake.client, { urls });
    await send.load();
    const [fourth] = record(1);
    expect(await send.send([first, third, fourth])).toEqual({ ok: true, sent: 2, reports: ["rep_1"] });
    expect(fake.calls.filter((call) => call.type === "diagnostics_delete")).toHaveLength(1);
    expect(store.list().entries.map((e) => e.id).sort()).toEqual([second, fourth].sort());
  });

  it("removes nothing when the receiver refuses, and names each refusal", async () => {
    const ids = record(2);
    for (const [status, reason] of [[400, "rejected"], [413, "too_large"], [415, "unsupported"], [429, "rate_limited"], [503, "busy_today"], [500, "server"]] as const) {
      const fake = storeClient(store);
      const { urls } = await receiver(status);
      const send = service(fake.client, { urls });
      await send.load();
      expect(await send.send(ids)).toEqual({ ok: false, reason, count: 2, ...(status === 400 && { detail: "entries[0].code: not a known code" }) });
      expect(fake.calls).toEqual([]);
      server?.closeAllConnections();
      await new Promise<void>((done) => server?.close(() => done()));
      server = undefined;
    }
  });

  it("times out after the post's limit on the clock, removes nothing, and refuses a second send meanwhile", async () => {
    const [id] = record(1);
    const { urls, bodies } = await receiver(null);
    const timers = manualClock(0);
    const fake = storeClient(store);
    const send = service(fake.client, { urls, clock: timers });
    await send.load();
    const pending = send.send([id]);
    await expect.poll(() => bodies.length).toBe(1);
    expect(await send.send([id])).toEqual({ ok: false, reason: "busy", count: 1 });
    timers.advance(POST_TIMEOUT_MS);
    expect(await pending).toEqual({ ok: false, reason: "timeout", count: 1 });
    expect(fake.calls).toEqual([]);
  });

  it("cuts a full store of small entries into batches of 2000 entries, each valid, and deletes in chunks", async () => {
    await seed(6000);
    const { urls, bodies } = await receiver();
    const send = service(storeClient(store).client, { urls });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    expect(loaded.items.length).toBeGreaterThan(MAX_BATCH_EVENTS);
    const result = await send.send(loaded.items.map((item) => item.entry.id));
    expect(result).toMatchObject({ ok: true, sent: loaded.items.length });
    const batches = bodies.map((body) => EventsBatchSchema.parse(JSON.parse(body)).events);
    // The count decides: 6000 small entries are about 1.5 MB, under the byte limit.
    expect(batches.map((events) => events.length)).toEqual([MAX_BATCH_EVENTS, MAX_BATCH_EVENTS, MAX_BATCH_EVENTS]);
    for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BATCH_LIMIT_BYTES);
    expect(batches.flat()).toHaveLength(loaded.items.length);
    expect(store.list().entries).toEqual([]);
  });

  it("cuts a store of large entries at 2 MB, before 2000 entries", async () => {
    const stack = `Error: big\n${Array.from({ length: 29 }, (_, i) => `    at frame${i}${"x".repeat(90)} (node:internal/util:${i}:1)`).join("\n")}`;
    await seed(2500,() => store.report({ type: "error", source: "renderer", where: "uncaught", stack }), 16 * 1024 * 1024);
    const { urls, bodies } = await receiver();
    const send = service(storeClient(store).client, { urls });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    expect(loaded.items).toHaveLength(2500);
    const result = await send.send(loaded.items.map((item) => item.entry.id));
    expect(result).toMatchObject({ ok: true, sent: 2500 });
    const batches = bodies.map((body) => EventsBatchSchema.parse(JSON.parse(body)).events);
    // The bytes decide: 2500 entries are about 3.7 MB, so no batch holds as many as 2000, and each but the last is nearly full.
    expect(batches.length).toBeGreaterThanOrEqual(2);
    for (const events of batches) expect(events.length).toBeLessThan(MAX_BATCH_EVENTS);
    const entryBytes = Buffer.byteLength(bodies[0] ?? "") / (batches[0]?.length ?? 1);
    for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BATCH_LIMIT_BYTES);
    for (const body of bodies.slice(0, -1)) expect(Buffer.byteLength(body)).toBeGreaterThan(BATCH_LIMIT_BYTES - 2 * entryBytes);
    expect(batches.flat()).toHaveLength(2500);
    expect(store.list().entries).toEqual([]);
  });

  it("when a later batch fails, says how many were not sent; the earlier batches are gone", async () => {
    await seed(2500);
    const { urls } = await receiver((n) => (n === 1 ? 201 : 503));
    const send = service(storeClient(store).client, { urls });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    expect(await send.send(loaded.items.map((item) => item.entry.id))).toEqual({ ok: false, reason: "busy_today", count: 500 });
    expect((await listPages(storeClient(store).client))?.entries).toHaveLength(500);
  });

  it("stops a long Send all when the answer becomes Share between two batches", async () => {
    await seed(2500);
    const { urls, bodies } = await receiver();
    const fake = storeClient(store);
    const send = service(fake.client, { urls });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    // The answer changes when the first batch has been stored.
    const client = { ...fake.client, command: async (command: { type: string }) => {
      const reply = await fake.client.command(command as never);
      if (command.type === "diagnostics_delete") store.updateSettings({ sharing: "share" });
      return reply;
    } } as unknown as EngineClient;
    const second = service(client, { urls });
    await second.load();
    const result = await second.send(loaded.items.map((item) => item.entry.id));
    expect(result).toMatchObject({ ok: false, reason: "sharing_on" });
    expect(bodies).toHaveLength(1);
  });

  it("says so when the receiver stored the entries but they could not be removed here", async () => {
    const ids = record(2);
    const fake = storeClient(store);
    const failing = { ...fake.client, command: async () => ({ ok: false, error: { code: "disconnected", message: "gone" } }) } as unknown as EngineClient;
    const { urls, bodies } = await receiver();
    const send = service(failing, { urls });
    await send.load();
    expect(await send.send(ids)).toEqual({ ok: true, sent: 2, kept: 2, reports: ["rep_1"] });
    expect(store.list().entries).toHaveLength(2);
    // Still shown, so a later Send all sends them again; the receiver ignores the copies.
    expect(await send.send(ids)).toEqual({ ok: true, sent: 2, kept: 2, reports: ["rep_2"] });
    expect(bodies).toHaveLength(2);
  });

  it("does not send entries cleared since the page loaded", async () => {
    const ids = record(2);
    const post = vi.fn();
    const send = service(storeClient(store).client, { post: post as never });
    await send.load();
    store.delete({ all: true });
    expect(await send.send(ids)).toEqual({ ok: false, reason: "nothing", count: 0 });
    expect(post).not.toHaveBeenCalled();
  });

  it("never sends an entry a shared batch took: its mark keeps it out of a manual batch", async () => {
    const [shared, other] = record(2);
    store.markSent([shared as DiagnosticId], "sent");
    const post = vi.fn(async () => ({ ok: true as const, value: { id: "rep_1" } }));
    const send = service(storeClient(store).client, { post: post as never });
    await send.load();
    expect(await send.send([shared, other])).toEqual({ ok: true, sent: 1, reports: ["rep_1"] });
    const text = (post.mock.calls[0] as unknown as [{ text: string }])[0].text;
    expect(EventsBatchSchema.parse(JSON.parse(text)).events.map((e) => e.id)).toEqual([other]);
    expect(await send.send([shared])).toEqual({ ok: false, reason: "nothing", count: 0 });
  });

  it("refuses Send all while the answer is Share: the same entries go by themselves under the id", async () => {
    const ids = record(1);
    store.updateSettings({ sharing: "share" });
    const post = vi.fn();
    const send = service(storeClient(store).client, { post: post as never });
    await send.load();
    expect(await send.send(ids)).toEqual({ ok: false, reason: "sharing_on", count: 1 });
    expect(post).not.toHaveBeenCalled();
  });

  it("sends nowhere without a receiver, as in a development build without a test server", async () => {
    const ids = record(1);
    const post = vi.fn();
    const fake = storeClient(store);
    const send = service(fake.client, { urls: undefined, post: post as never });
    await send.load();
    expect(await send.send(ids)).toEqual({ ok: false, reason: "no_receiver", count: 1 });
    expect(post).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it("keeps the texts of the load started last when loads overlap", async () => {
    const [first] = record(1);
    const fake = storeClient(store);
    let release: () => void = () => undefined;
    const slowClient = { ...fake.client, query: vi.fn(async (q: never) => { await new Promise<void>((done) => (release = done)); return fake.client.query(q); }) } as unknown as EngineClient;
    let slow = true;
    const post = vi.fn(async () => ({ ok: true as const, value: { id: "rep_1" } }));
    const send = diagnosticsService({ client: () => (slow ? slowClient : fake.client), urls: TELEMETRY_URLS, saveFile: noSave, post: post as never });
    const older = send.load();
    slow = false;
    store.delete({ all: true });
    const [third] = record(1);
    await send.load();
    release();
    await older;
    expect(await send.send([first, third])).toEqual({ ok: true, sent: 1, reports: ["rep_1"] });
    const text = (post.mock.calls[0] as unknown as [{ text: string }])[0].text;
    expect(EventsBatchSchema.parse(JSON.parse(text)).events.map((e) => e.id)).toEqual([third]);
  });

  it("takes only ids from the renderer: anything else sends nothing, and the URL is its own", async () => {
    const [id] = record(1);
    const post = vi.fn(async () => ({ ok: true as const, value: { id: "rep_1" } }));
    const send = service(storeClient(store).client, { post: post as never });
    await send.load();
    for (const input of [undefined, "diag_x", { url: "https://evil.example", ids: [id] }, [id, 5], ["not an id"], ["diag_00000000-0000-7000-8000-000000000999"]]) {
      expect(await send.send(input)).toMatchObject({ ok: false, reason: "nothing" });
    }
    expect(post).not.toHaveBeenCalled();
    await send.send([id]);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ url: TELEMETRY_URLS.events, maxBytes: BATCH_LIMIT_BYTES, timeoutMs: POST_TIMEOUT_MS }));
    expect(TELEMETRY_URLS.events.href).toBe("https://api.tokama.dev/v2/events");
    expect(TELEMETRY_URLS.forget.href).toBe("https://api.tokama.dev/v2/forget");
  });

  it("says when there is no engine, and when a load cannot read every entry", async () => {
    expect(await diagnosticsService({ client: () => undefined, urls: TELEMETRY_URLS, saveFile: noSave }).load()).toEqual({ ok: false, reason: "not_connected" });
    for (let n = 0; n < 250; n++) store.warning("engine", "index_rebuilt");
    expect(await service(storeClient(store).client).load()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("saves the same text Send all would send", async () => {
    const ids = record(2);
    const saveFile = vi.fn(async () => "saved" as const);
    const send = service(storeClient(store).client, { saveFile });
    const loaded = await send.load();
    if (!loaded.ok) throw new Error("not loaded");
    expect(await send.save(ids)).toEqual({ ok: true });
    expect(saveFile).toHaveBeenCalledWith(diagnosticsBody(loaded.items.map((item) => item.text)));
    expect(await send.save([])).toEqual({ ok: false, reason: "nothing" });
  });
});

describe("saveToFile", () => {
  it("offers a dated JSON file and writes the text as it is", async () => {
    const write = vi.fn(async () => undefined);
    const show = vi.fn(async () => ({ canceled: false, filePath: "/tmp/out.json" }));
    expect(await saveToFile("[]", show, new Date(Date.UTC(2026, 10, 25)), write)).toBe("saved");
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "tokama-diagnostics-2026-11-25.json" }));
    expect(write).toHaveBeenCalledWith("/tmp/out.json", "[]");
    expect(await saveToFile("[]", async () => ({ canceled: true, filePath: "" }), new Date(), write)).toBe("cancelled");
    expect(await saveToFile("[]", show, new Date(), async () => Promise.reject(new Error("EACCES")))).toBe("failed");
  });
});
