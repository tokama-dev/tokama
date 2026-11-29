import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineClient } from "@tokama/client";
import { DiagnosticsStore, EventsBatchSchema, err, manualClock, type ManualClock, newId, ok,type PostFailure, type PostJsonOptions, type PostReply, SHARING_LIST_VERSION } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TELEMETRY_URLS } from "./event-batches.js";
import { FIRST_SEND_MS, NEXT_BATCH_MS, SEND_INTERVAL_MS, type SharingSenderOptions, sharingSender } from "./sharing-send.js";
import { storeClient } from "./testing/store-client.js";

const MACHINE = { os: "macos", osVersion: "15.2", distro: null, arch: "arm64", cpu: { family: "Apple M3 Pro", cores: 12 }, ramGb: "16-32", gpu: null } as const;
const HOUR = 3_600_000;
const MINUTE = 60_000;

let dir: string;
let clock: ManualClock;
let store: DiagnosticsStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tk-share-"));
  clock = manualClock(Date.UTC(2026, 11, 1));
  store = await DiagnosticsStore.open({ dir, engineVersion: "0.1.0", machine: MACHINE, redaction: () => ({ codeRoots: [], paths: [], repoNames: [] }), clock });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Lets every promise that can settle without a timer settle. */
const settle = () => new Promise<void>((done) => setImmediate(done));

function record(count: number): void {
  for (let n = 0; n < count; n++) {
    clock.advance(1);
    store.warning("engine", "index_rebuilt");
  }
}

/**
 * Like `record(count)`, with one file write and one reopen of the store where `record` costs one file
 * append each (2400 appends took seconds on a busy machine). The lines are copies of one real warning,
 * each with its own id and a millisecond after the one before. The reopened store replaces `store`, so
 * the sender gets a client over it.
 */
async function seed(count: number, state: { client: EngineClient | undefined }): Promise<void> {
  record(1);
  const file = join(dir, "entries.jsonl");
  const warning = JSON.parse(readFileSync(file, "utf8").trim()) as { id: string; at: number };
  store.close();
  const lines = Array.from({ length: count - 1 }, () => {
    clock.advance(1);
    return JSON.stringify({ ...warning, id: newId("diag", clock.now()), at: clock.now() });
  });
  appendFileSync(file, `${lines.join("\n")}\n`);
  store = await DiagnosticsStore.open({ dir, engineVersion: "0.1.0", machine: MACHINE, redaction: () => ({ codeRoots: [], paths: [], repoNames: [] }), clock });
  state.client = storeClient(store).client;
}

type PostResult =ReturnType<typeof ok<PostReply | null>> | ReturnType<typeof err<PostFailure>>;
const status = (code: number) => err<PostFailure>({ kind: "status", status: code });

/** A sender over the store, with a fake post that records each call and answers what `reply` says (default: stored). */
function setup(overrides: Partial<SharingSenderOptions> = {}) {
  const fake = storeClient(store);
  const posts: { url: string; text: string; expect: string | undefined }[] = [];
  const state = { reply: (options: PostJsonOptions): PostResult | Promise<PostResult> => ok<PostReply | null>(options.expect === "ok" ? null : { id: "r_0" }), client: fake.client as EngineClient | undefined };
  const post = vi.fn(async (options: PostJsonOptions) => {
    posts.push({ url: options.url.href, text: options.text, expect: options.expect });
    return state.reply(options);
  });
  state.reply = (options) => {
    if (options.expect === "ok") return ok<PostReply | null>(null);
    return ok<PostReply | null>({ id: `r_${posts.length}`, accepted: (JSON.parse(options.text) as { events: unknown[] }).events.length, dropped: 0 });
  };
  const sender = sharingSender({ client: () => state.client, urls: TELEMETRY_URLS, enabled: true, localOnly: () => false, clock, post: post as never, ...overrides });
  const events = () => posts.filter((call) => call.url === TELEMETRY_URLS.events.href);
  const forgets = () => posts.filter((call) => call.url === TELEMETRY_URLS.forget.href);
  return { sender, post, posts, events, forgets, fake, state };
}

/**
 * Moves the clock and lets the sender's work finish. In steps of 30 s: the sender sets its next
 * timer when its pass ends, which is after a step; one big step would pass over it.
 */
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= STEP_MS) {
    clock.advance(Math.min(left, STEP_MS));
    await settle();
  }
  await settle();
}
const STEP_MS = 30_000;

/** Moves the clock to the time `at` and lets the sender's work finish. */
const advanceTo = (at: number): Promise<void> => advance(at - clock.now());

/** The answer is Share, as the question sets it. */
async function share(sender: ReturnType<typeof setup>["sender"]): Promise<void> {
  expect(await sender.setAnswer("share")).toEqual({ ok: true });
}

describe("the Share answer", () => {
  it("also turns collecting on in the same command", async () => {
    const { sender, fake } = setup();
    expect(await sender.setAnswer("share")).toEqual({ ok: true });
    expect(fake.calls).toContainEqual({ type: "diagnostics_settings", sharing: "share", collect: true });
    fake.calls.length = 0;
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    expect(fake.calls[0]).not.toHaveProperty("collect");
  });
});

describe("what is posted, and when", () => {
  it("posts nothing before an answer, and nothing after Don't share", async () => {
    const { sender, post } = setup();
    record(3);
    sender.connected();
    await advance(FIRST_SEND_MS);
    await advance(SEND_INTERVAL_MS);
    expect(post).not.toHaveBeenCalled();
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    await advance(SEND_INTERVAL_MS * 3);
    expect(post).not.toHaveBeenCalled();
  });

  it("sends the first batch 60 seconds after the engine connects, then every 30 minutes", async () => {
    const { sender, events } = setup();
    await share(sender);
    sender.connected();
    const start = clock.now();
    record(2);
    await advanceTo(start + FIRST_SEND_MS - 1);
    expect(events()).toHaveLength(0);
    await advanceTo(start + FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    record(1);
    await advanceTo(start + FIRST_SEND_MS + SEND_INTERVAL_MS - 1);
    expect(events()).toHaveLength(1);
    await advanceTo(start + FIRST_SEND_MS + SEND_INTERVAL_MS);
    expect(events()).toHaveLength(2);
  });

  it("posts a shared batch with the support id and the list version, valid, and marks its entries sent", async () => {
    const { sender, events, fake } = setup();
    record(2);
    await share(sender);
    record(3);
    sender.connected();
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const body = JSON.parse(events()[0]?.text ?? "") as Record<string, unknown>;
    const batch = EventsBatchSchema.parse(body);
    expect(batch.mode).toBe("shared");
    if (batch.mode !== "shared") throw new Error("not shared");
    expect(batch.supportId).toBe(store.settings().supportId);
    expect(batch.consentVersion).toBe(SHARING_LIST_VERSION);
    // Only the entries recorded after the answer: the two before stay home.
    expect(batch.events).toHaveLength(3);
    expect(batch.machine).toEqual(MACHINE);
    expect(events()[0]?.expect).toBeUndefined();
    expect(fake.calls.filter((call) => call.type === "diagnostics_mark_sent")).toEqual([expect.objectContaining({ result: "sent", ids: batch.events.map((e) => e.id) })]);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
    // Oldest first.
    expect(batch.events.map((e) => e.at)).toEqual([...batch.events.map((e) => e.at)].sort((a, b) => a - b));
  });

  it("sends nothing again when nothing is waiting, and never an entry a batch took", async () => {
    const { sender, events } = setup();
    await share(sender);
    sender.connected();
    record(2);
    await advance(FIRST_SEND_MS);
    await advance(SEND_INTERVAL_MS);
    await advance(SEND_INTERVAL_MS);
    expect(events()).toHaveLength(1);
  });

  it("puts no install id in any body", async () => {
    const { sender, posts } = setup();
    await share(sender);
    sender.connected();
    record(4);
    await advance(FIRST_SEND_MS);
    await sender.setAnswer("dont_share", { forget: true });
    expect(posts.length).toBeGreaterThan(1);
    for (const call of posts) expect(call.text).not.toContain("install_");
  });
});

describe("the conditions", () => {
  const cases: [string, Partial<SharingSenderOptions>][] = [
    ["this build has no receiver address", { urls: undefined }],
    ["TOKAMA_TELEMETRY=0", { enabled: false }],
    ["a local-only rule applies", { localOnly: () => true }],
  ];
  it.each(cases)("posts nothing while %s", async (_name, overrides) => {
    const { sender, post } = setup(overrides);
    await share(sender);
    sender.connected();
    record(2);
    await advance(FIRST_SEND_MS);
    await advance(SEND_INTERVAL_MS);
    expect(post).not.toHaveBeenCalled();
    expect(store.list({ unsent: true }).entries).toHaveLength(2);
    expect(await sender.sendNow()).toMatchObject({ ok: false });
    expect(post).not.toHaveBeenCalled();
  });

  it("posts nothing when the list version the user agreed to is not the current one", async () => {
    const { sender, post, state } = setup();
    await share(sender);
    const real = state.client as EngineClient;
    state.client = {
      ...real,
      query: async (query: never) => {
        const reply = await real.query(query);
        const data = reply.ok ? (reply.data as { sharing?: { listVersion: number } }) : undefined;
        return data?.sharing === undefined ? reply : { ok: true, data: { ...data, sharing: { ...data.sharing, listVersion: SHARING_LIST_VERSION - 1 } } };
      },
    } as unknown as EngineClient;
    sender.connected();
    record(2);
    await advance(FIRST_SEND_MS);
    expect(post).not.toHaveBeenCalled();
  });

  it("reads the conditions again right before each post", async () => {
    let localOnly = false;
    const { sender, post } = setup({ localOnly: () => localOnly });
    await share(sender);
    sender.connected();
    const start = clock.now();
    record(2);
    await advanceTo(start + FIRST_SEND_MS - 1);
    localOnly = true;
    await advanceTo(start + FIRST_SEND_MS);
    expect(post).not.toHaveBeenCalled();
    localOnly = false;
    await advance(SEND_INTERVAL_MS);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("waits for an engine that is not connected, and tries again a minute later", async () => {
    const { sender, post, state, fake } = setup();
    await share(sender);
    sender.connected();
    record(1);
    state.client = undefined;
    await advance(FIRST_SEND_MS);
    expect(post).not.toHaveBeenCalled();
    state.client = fake.client;
    await advance(MINUTE);
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("failures", () => {
  it("tries again after 1 h, 2 h, 4 h, then every 6 h, and a reconnect does not end the wait", async () => {
    const { sender, events, state } = setup();
    state.reply = () => err<PostFailure>({ kind: "network" });
    await share(sender);
    sender.connected();
    record(1);
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const waits = [HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 6 * HOUR];
    let expected = 1;
    for (const wait of waits) {
      await advance(wait - 1);
      sender.connected();
      expect(events()).toHaveLength(expected);
      await advance(1);
      expected++;
      expect(events()).toHaveLength(expected);
    }
  });

  it("goes back to every 30 minutes after a send goes through", async () => {
    const { sender, events, state } = setup();
    state.reply = () => err<PostFailure>({ kind: "timeout" });
    await share(sender);
    sender.connected();
    record(1);
    await advance(FIRST_SEND_MS);
    state.reply = (options) => ok<PostReply | null>({ id: "r_1", accepted: (JSON.parse(options.text) as { events: unknown[] }).events.length, dropped: 0 });
    await advance(HOUR);
    expect(events()).toHaveLength(2);
    record(1);
    await advance(SEND_INTERVAL_MS);
    expect(events()).toHaveLength(3);
  });

  it("marks entries Not sent after three refusals of a whole batch, and never blocks the others", async () => {
    const { sender, events, state } = setup();
    state.reply = () => status(400);
    await share(sender);
    sender.connected();
    record(2);
    await advance(FIRST_SEND_MS);
    await advance(HOUR);
    expect(store.list({ unsent: true }).entries).toHaveLength(2);
    await advance(2 * HOUR);
    expect(events()).toHaveLength(3);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["not_sent", "not_sent"]);
    // A new entry goes with the next send, whatever the refused ones did.
    state.reply = (options) => ok<PostReply | null>({ id: "r_9", accepted: (JSON.parse(options.text) as { events: unknown[] }).events.length, dropped: 0 });
    record(1);
    await advance(4 * HOUR);
    const last = EventsBatchSchema.parse(JSON.parse(events().at(-1)?.text ?? ""));
    expect(last.events).toHaveLength(1);
  });

  it.each([413, 415])("counts a %s as a refusal of the whole batch", async (code) => {
    const { sender, state } = setup();
    state.reply = () => status(code);
    await share(sender);
    sender.connected();
    record(1);
    await advance(FIRST_SEND_MS);
    expect(Object.values(store.list().marks)).toEqual([]);
    expect(store.list({ unsent: true }).entries).toHaveLength(1);
    await advance(HOUR);
    await advance(2 * HOUR);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["not_sent"]);
  });

  it("counts a body too large to post as a refusal", async () => {
    const { sender, state } = setup();
    state.reply = () => err<PostFailure>({ kind: "too_large" });
    await share(sender);
    sender.connected();
    record(1);
    await advance(FIRST_SEND_MS + HOUR + 2 * HOUR);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["not_sent"]);
  });

  it.each([403, 404, 408, 429, 500, 503])("does not count a %s toward Not sent: only a refusal of the whole batch does", async (code) => {
    const { sender, state } = setup();
    state.reply = () => status(code);
    await share(sender);
    sender.connected();
    record(1);
    await advance(FIRST_SEND_MS);
    await advance(HOUR);
    await advance(2 * HOUR);
    await advance(4 * HOUR);
    expect(store.list({ unsent: true }).entries).toHaveLength(1);
    expect(store.list().marks).toEqual({});
  });

  it("counts an entry dropped by the receiver as sent", async () => {
    const { sender, state } = setup();
    state.reply = () => ok<PostReply | null>({ id: "r_1", accepted: 1, dropped: 2 });
    await share(sender);
    sender.connected();
    record(3);
    await advance(FIRST_SEND_MS);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["sent", "sent", "sent"]);
  });
});

describe("batches", () => {
  it("splits at 2000 entries: the rest goes a minute later", async () => {
    const { sender, events, state } = setup();
    await share(sender);
    await seed(2400, state);
    sender.connected();
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    expect(EventsBatchSchema.parse(JSON.parse(events()[0]?.text ?? "")).events).toHaveLength(2000);
    await advance(NEXT_BATCH_MS - 1);
    expect(events()).toHaveLength(1);
    await advance(1);
    expect(events()).toHaveLength(2);
    expect(EventsBatchSchema.parse(JSON.parse(events()[1]?.text ?? "")).events).toHaveLength(400);
    await advance(SEND_INTERVAL_MS);
    expect(events()).toHaveLength(2);
  });
});

describe("Send now", () => {
  it("sends every waiting entry, batch by batch, and says how many the receiver dropped", async () => {
    const { sender, events, state } = setup();
    state.reply = (options) => {
      const count = (JSON.parse(options.text) as { events: unknown[] }).events.length;
      return ok<PostReply | null>({ id: "r_1", accepted: count - 1, dropped: 1 });
    };
    await share(sender);
    await seed(2100, state);
    sender.connected();
    expect(await sender.sendNow()).toEqual({ ok: true, sent: 2100, dropped: 2 });
    expect(events()).toHaveLength(2);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
  });

  it("is refused while the answer is not Share, and while another send is running", async () => {
    const { sender, state, post } = setup();
    record(1);
    expect(await sender.sendNow()).toEqual({ ok: false, reason: "sharing_off" });
    expect(post).not.toHaveBeenCalled();
    await share(sender);
    record(1);
    let release: () => void = () => undefined;
    state.reply = async () => {
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 1, dropped: 0 });
    };
    const first = sender.sendNow();
    await settle();
    expect(await sender.sendNow()).toEqual({ ok: false, reason: "busy" });
    release();
    expect(await first).toEqual({ ok: true, sent: 1, dropped: 0 });
  });

  it("names why a send failed", async () => {
    const { sender, state } = setup();
    await share(sender);
    record(1);
    state.reply = () => status(503);
    expect(await sender.sendNow()).toEqual({ ok: false, reason: "busy_today" });
  });
});

describe("turning sharing off", () => {
  it("waits for a batch in flight, then marks it, deletes what was not sent, and changes the answer", async () => {
    const { sender, state, events } = setup();
    await share(sender);
    record(2);
    sender.connected();
    let release: () => void = () => undefined;
    state.reply = async () => {
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 2, dropped: 0 });
    };
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const off = sender.setAnswer("dont_share");
    await settle();
    // The batch is still in flight: the answer has not changed.
    expect(store.settings().sharing.answer).toBe("share");
    record(1);
    release();
    expect(await off).toEqual({ ok: true });
    expect(store.settings().sharing.answer).toBe("dont_share");
    expect(store.settings().supportId).toBeNull();
    // The two sent entries are marked, the one recorded meanwhile (never sent) is gone.
    const left = store.list();
    expect(left.entries).toHaveLength(2);
    expect(Object.values(left.marks).map((mark) => mark.state)).toEqual(["sent", "sent"]);
    // Nothing is posted after the answer changed.
    record(1);
    await advance(SEND_INTERVAL_MS * 2);
    expect(events()).toHaveLength(1);
  });

  it("does not change the answer when the entries of the sharing period cannot be deleted", async () => {
    const { sender, state, fake } = setup();
    await share(sender);
    record(2);
    state.client = { ...fake.client, command: async (command: { type: string }) => (command.type === "diagnostics_delete" ? { ok: false, error: { code: "disconnected", message: "gone" } } : fake.client.command(command as never)) } as unknown as EngineClient;
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: false, reason: "failed" });
    expect(store.settings().sharing.answer).toBe("share");
  });

  it("keeps the entries from before sharing, and deletes nothing when sharing was never on", async () => {
    const { sender } = setup();
    record(2);
    await share(sender);
    record(3);
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    expect(store.list().entries).toHaveLength(2);
    // Again, with sharing off already: nothing is "unsent from the sharing period".
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    expect(store.list().entries).toHaveLength(2);
  });

  it("keeps the entries from before sharing too when the user included them", async () => {
    const { sender } = setup();
    record(2);
    await share(sender);
    store.updateSettings({ includeEarlier: true });
    record(1);
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    expect(store.list().entries).toHaveLength(0);
  });

  it("with delete, asks the receiver to forget the id, then drops the request", async () => {
    const { sender, forgets } = setup();
    await share(sender);
    const supportId = store.settings().supportId;
    expect(await sender.setAnswer("dont_share", { forget: true })).toEqual({ ok: true, forget: "done" });
    expect(forgets()).toHaveLength(1);
    expect(JSON.parse(forgets()[0]?.text ?? "")).toEqual({ supportId });
    expect(forgets()[0]?.expect).toBe("ok");
    expect(store.settings().pendingForget).toEqual([]);
    expect(store.settings().supportId).toBeNull();
  });

  it("keeps the request when the receiver cannot be reached and tries again until it answers 2xx", async () => {
    const { sender, forgets, state } = setup();
    state.reply = () => err<PostFailure>({ kind: "network" });
    sender.connected();
    await share(sender);
    const supportId = store.settings().supportId;
    expect(await sender.setAnswer("dont_share", { forget: true })).toEqual({ ok: true, forget: "pending" });
    expect(store.settings().pendingForget).toEqual([supportId]);
    // While the answer is Don't share and no batch is due, the request is still retried: 1 h after the first failure.
    await advance(HOUR - 1);
    expect(forgets()).toHaveLength(1);
    await advance(1);
    expect(forgets()).toHaveLength(2);
    await advance(2 * HOUR);
    expect(forgets()).toHaveLength(3);
    expect(store.settings().pendingForget).toEqual([supportId]);
    state.reply = () => ok<PostReply | null>(null);
    await advance(4 * HOUR);
    expect(forgets()).toHaveLength(4);
    expect(store.settings().pendingForget).toEqual([]);
    await advance(24 * HOUR);
    expect(forgets()).toHaveLength(4);
  });

  it("asks again at the next start for a request that was still waiting, 60 seconds after connecting", async () => {
    const first = setup({ urls: undefined });
    await share(first.sender);
    const supportId = store.settings().supportId;
    expect(await first.sender.setAnswer("dont_share", { forget: true })).toEqual({ ok: true, forget: "pending" });
    const next = setup();
    next.sender.connected();
    await advance(FIRST_SEND_MS - 1);
    expect(next.forgets()).toHaveLength(0);
    await advance(1);
    expect(next.forgets()).toHaveLength(1);
    expect(JSON.parse(next.forgets()[0]?.text ?? "")).toEqual({ supportId });
    expect(store.settings().pendingForget).toEqual([]);
  });

  it("changes the answer even when this build cannot reach the receiver; the request waits", async () => {
    const { sender } = setup({ enabled: false });
    await share(sender);
    expect(await sender.setAnswer("dont_share", { forget: true })).toEqual({ ok: true, forget: "pending" });
    expect(store.settings().pendingForget).toHaveLength(1);
  });

  it("says when there is no engine", async () => {
    const { sender, state } = setup();
    state.client = undefined;
    expect(await sender.setAnswer("share")).toEqual({ ok: false, reason: "not_connected" });
  });
});

describe("Share", () => {
  it("makes a new id each time and starts sending 60 seconds after the answer", async () => {
    const { sender, events } = setup();
    sender.connected();
    await advance(FIRST_SEND_MS + 5 * MINUTE);
    await share(sender);
    const answered = clock.now();
    const first = store.settings().supportId;
    record(1);
    await advanceTo(answered + FIRST_SEND_MS - 1);
    expect(events()).toHaveLength(0);
    await advanceTo(answered + FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    await sender.setAnswer("dont_share");
    await share(sender);
    expect(store.settings().supportId).not.toBe(first);
  });
});

/** A promise held shut until `open` is called. */
function gate() {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((done) => (open = done));
  return { wait, open };
}

/** The client with every command of `type` held back by `hold`, or failing while `fail()` says so. */
function wrapped(fake: ReturnType<typeof setup>["fake"], type: string, hold: () => Promise<void> | undefined, fail: () => boolean = () => false): EngineClient {
  return {
    ...fake.client,
    command: async (command: { type: string }) => {
      if (command.type !== type) return fake.client.command(command as never);
      await hold();
      return fail() ? { ok: false, error: { code: "disconnected", message: "gone" } } : fake.client.command(command as never);
    },
  } as unknown as EngineClient;
}

describe("marking what was sent", () => {
  it("asks again when the engine does not take a mark", async () => {
    const { sender, state, fake } = setup();
    await share(sender);
    record(2);
    sender.connected();
    let failures = 2;
    state.client = wrapped(fake, "diagnostics_mark_sent", () => undefined, () => failures-- > 0);
    await advance(FIRST_SEND_MS);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["sent", "sent"]);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
  });

  it("gives up after three tries and says so, leaving the entries unsent", async () => {
    const log = vi.fn();
    const { sender, state, fake } = setup({ log });
    await share(sender);
    record(1);
    sender.connected();
    state.client = wrapped(fake, "diagnostics_mark_sent", () => undefined, () => true);
    await advance(FIRST_SEND_MS);
    expect(log).toHaveBeenCalledWith("could not mark 1 entries as sent");
    expect(store.list({ unsent: true }).entries).toHaveLength(1);
  });
});

describe("changes one at a time", () => {
  it("runs a second change after the first, with the sender paused until both are done", async () => {
    const { sender, state, fake, events } = setup();
    await share(sender);
    sender.connected();
    record(1);
    const gates = [gate(), gate()];
    let held = 0;
    state.client = wrapped(fake, "diagnostics_settings", () => gates[held++]?.wait);
    const first = sender.resetSupportId();
    const second = sender.resetSupportId();
    await settle();
    gates[0]!.open();
    await settle();
    // The first change is done, the second waits at its command: the sender must still be paused.
    record(1);
    await advance(FIRST_SEND_MS + SEND_INTERVAL_MS);
    expect(events()).toHaveLength(0);
    gates[1]!.open();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
  });

  it("applies two answers in the order they came", async () => {
    const { sender } = setup();
    const results = await Promise.all([sender.setAnswer("share"), sender.setAnswer("dont_share")]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(store.settings().sharing.answer).toBe("dont_share");
  });
});

describe("resetting the support id", () => {
  it("makes a new id and deletes the entries the old id did not send, so none can go under another id", async () => {
    const { sender } = setup();
    await share(sender);
    const first = store.settings().supportId;
    record(2);
    expect(await sender.resetSupportId()).toEqual({ ok: true });
    expect(store.settings().supportId).toMatch(/^support_/);
    expect(store.settings().supportId).not.toBe(first);
    expect(store.list().entries).toHaveLength(0);
  });

  it("keeps the entries a batch took, marked sent", async () => {
    const { sender } = setup();
    await share(sender);
    sender.connected();
    record(2);
    await advance(FIRST_SEND_MS);
    record(1);
    expect(await sender.resetSupportId()).toEqual({ ok: true });
    const left = store.list();
    expect(left.entries).toHaveLength(2);
    expect(Object.values(left.marks).map((mark) => mark.state)).toEqual(["sent", "sent"]);
  });

  it("waits for a batch in flight before it deletes and changes the id", async () => {
    const { sender, state, events } = setup();
    await share(sender);
    record(2);
    sender.connected();
    let release: () => void = () => undefined;
    state.reply = async () => {
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 2, dropped: 0 });
    };
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const first = store.settings().supportId;
    const reset = sender.resetSupportId();
    await settle();
    expect(store.settings().supportId).toBe(first);
    release();
    expect(await reset).toEqual({ ok: true });
    expect(store.settings().supportId).not.toBe(first);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["sent", "sent"]);
  });

  it("changes nothing while sharing is off", async () => {
    const { sender } = setup();
    record(2);
    expect(await sender.resetSupportId()).toEqual({ ok: false, reason: "failed" });
    expect(store.settings().supportId).toBeNull();
    expect(store.list().entries).toHaveLength(2);
  });

  it("does not change the id when the entries cannot be deleted", async () => {
    const { sender, state, fake } = setup();
    await share(sender);
    record(1);
    const first = store.settings().supportId;
    state.client = wrapped(fake, "diagnostics_delete", () => undefined, () => true);
    expect(await sender.resetSupportId()).toEqual({ ok: false, reason: "failed" });
    expect(store.settings().supportId).toBe(first);
  });

  it("says when there is no engine", async () => {
    const { sender, state } = setup();
    state.client = undefined;
    expect(await sender.resetSupportId()).toEqual({ ok: false, reason: "not_connected" });
  });
});

describe("including the earlier entries", () => {
  it("lets automatic sends take the entries from before the answer, and sends them 60 seconds later", async () => {
    const { sender, events } = setup();
    sender.connected();
    record(2);
    await share(sender);
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
    expect(await sender.includeEarlier()).toEqual({ ok: true });
    expect(store.list({ unsent: true }).entries).toHaveLength(2);
    await advance(FIRST_SEND_MS);
    expect(EventsBatchSchema.parse(JSON.parse(events().at(-1)?.text ?? "")).events).toHaveLength(2);
  });

  it("does not say ok when the engine changes nothing: sharing is off, a second id was made, or the earlier entries are in already", async () => {
    const { sender } = setup();
    record(1);
    // Sharing is off: the engine would ignore it and still reply ok.
    expect(await sender.includeEarlier()).toEqual({ ok: false, reason: "failed" });
    await share(sender);
    expect(await sender.includeEarlier()).toEqual({ ok: true });
    // Again: nothing left to include.
    expect(await sender.includeEarlier()).toEqual({ ok: false, reason: "failed" });
    // After a reset the new id may not take entries recorded under the first.
    expect(await sender.resetSupportId()).toEqual({ ok: true });
    expect(await sender.includeEarlier()).toEqual({ ok: false, reason: "failed" });
    expect(store.list({ unsent: true }).entries).toHaveLength(0);
  });
});

describe("status", () => {
  it("is idle before anything happens and while it sends nothing", async () => {
    const { sender } = setup();
    expect(sender.status()).toEqual({ sending: false });
    await share(sender);
    sender.connected();
    await advance(FIRST_SEND_MS);
    expect(sender.status()).toEqual({ sending: false });
  });

  it("says sending while a batch is on its way", async () => {
    const { sender, state } = setup();
    await share(sender);
    record(1);
    sender.connected();
    let release: () => void = () => undefined;
    state.reply = async () => {
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 1, dropped: 0 });
    };
    await advance(FIRST_SEND_MS);
    expect(sender.status()).toEqual({ sending: true });
    release();
    await settle();
    expect(sender.status()).toEqual({ sending: false });
  });

  it("keeps the time of the first failure, the last reason and the next try, and clears them after a send that works", async () => {
    const { sender, state } = setup();
    await share(sender);
    record(1);
    sender.connected();
    state.reply = () => err<PostFailure>({ kind: "network" });
    const first = clock.now() + FIRST_SEND_MS;
    await advance(FIRST_SEND_MS);
    expect(sender.status()).toEqual({ sending: false, failing: { since: first, reason: "network", retryAt: first + HOUR } });
    state.reply = () => status(503);
    await advanceTo(first + HOUR);
    // The second failure moves the next try to 2 hours on, and the reason to the latest; `since` stays.
    expect(sender.status()).toEqual({ sending: false, failing: { since: first, reason: "busy_today", retryAt: first + HOUR + 2 * HOUR } });
    state.reply = (options) => ok<PostReply | null>({ id: "r_9", accepted: (JSON.parse(options.text) as { events: unknown[] }).events.length, dropped: 0 });
    await advanceTo(first + 3 * HOUR);
    expect(sender.status()).toEqual({ sending: false });
  });

  it("forgets a failure when nothing waits any more at the next try", async () => {
    const { sender, state } = setup();
    await share(sender);
    record(1);
    sender.connected();
    state.reply = () => err<PostFailure>({ kind: "network" });
    await advance(FIRST_SEND_MS);
    expect(sender.status().failing).toBeDefined();
    store.delete({ all: true });
    await advance(HOUR);
    expect(sender.status()).toEqual({ sending: false });
  });

  it("forgets a failure when sharing is turned off", async () => {
    const { sender, state } = setup();
    await share(sender);
    record(1);
    sender.connected();
    state.reply = () => err<PostFailure>({ kind: "timeout" });
    await advance(FIRST_SEND_MS);
    expect(sender.status().failing?.reason).toBe("timeout");
    expect(await sender.setAnswer("dont_share")).toEqual({ ok: true });
    expect(sender.status()).toEqual({ sending: false });
  });
});

describe("a delete while a batch is listed but not posted", () => {
  /** The client holds the next listing of unsent entries until `release`; the list itself is read first, so the batch is in hand. */
  function holdListing(state: ReturnType<typeof setup>["state"], fake: ReturnType<typeof setup>["fake"]) {
    const gate = { release: () => undefined as void, listed: false };
    state.client = {
      ...fake.client,
      query: async (query: { type: string; unsent?: true }) => {
        const reply = await fake.client.query(query as never);
        if (query.type === "diagnostics_list" && query.unsent === true) {
          gate.listed = true;
          await new Promise<void>((done) => (gate.release = done));
        }
        return reply;
      },
    } as unknown as EngineClient;
    return gate;
  }

  /** A sender that shares, with two entries and a send due, whose listing of the first send is held. */
  async function listed() {
    const context = setup();
    await share(context.sender);
    record(2);
    context.sender.connected();
    const gate = holdListing(context.state, context.fake);
    await advance(FIRST_SEND_MS);
    expect(gate.listed).toBe(true);
    return { ...context, gate };
  }

  it("posts nothing after delete all", async () => {
    const { sender, events, state, fake, gate } = await listed();
    const deleted = sender.deleting(async () => fake.client.command({ type: "diagnostics_delete", ids: store.list().entries.map((entry) => entry.id) }));
    state.client = fake.client;
    gate.release();
    await deleted;
    await advance(SEND_INTERVAL_MS * 2);
    expect(events()).toHaveLength(0);
    expect(store.list().entries).toHaveLength(0);
  });

  it("posts nothing after Turn off and delete, and the answer still changes", async () => {
    const { sender, events, state, fake, gate } = await listed();
    const off = sender.setAnswer("dont_share", { forget: true });
    state.client = fake.client;
    gate.release();
    expect(await off).toMatchObject({ ok: true });
    await advance(SEND_INTERVAL_MS * 2);
    expect(events()).toHaveLength(0);
    expect(store.settings().sharing.answer).toBe("dont_share");
    expect(store.list().entries).toHaveLength(0);
  });

  it("posts nothing after the support id is reset", async () => {
    const { sender, events, state, fake, gate } = await listed();
    const reset = sender.resetSupportId();
    state.client = fake.client;
    gate.release();
    expect(await reset).toEqual({ ok: true });
    expect(events()).toHaveLength(0);
  });

  it("does not count the dropped batch as a failure", async () => {
    const { sender, state, fake, gate } = await listed();
    const deleted = sender.deleting(async () => undefined);
    state.client = fake.client;
    gate.release();
    await deleted;
    expect(sender.status()).toEqual({ sending: false });
  });

  it("sends again after the delete, so entries recorded later still go", async () => {
    const { sender, events, state, fake, gate } = await listed();
    const deleted = sender.deleting(async () => fake.client.command({ type: "diagnostics_delete", ids: store.list().entries.map((entry) => entry.id) }));
    state.client = fake.client;
    gate.release();
    await deleted;
    record(1);
    await advance(SEND_INTERVAL_MS);
    expect(events()).toHaveLength(1);
  });

  it("posts nothing when the delete comes while the pass is in its forget step", async () => {
    const { sender, events, state, fake } = setup();
    // Connected before the entries, so the forget step and the send are due together.
    sender.connected();
    await share(sender);
    record(2);
    let release: () => void = () => undefined;
    let held = false;
    state.client = {
      ...fake.client,
      query: async (query: { type: string }) => {
        if (query.type === "diagnostics_settings" && !held) {
          held = true;
          await new Promise<void>((done) => (release = done));
        }
        return fake.client.query(query as never);
      },
    } as unknown as EngineClient;
    await advance(FIRST_SEND_MS);
    expect(held).toBe(true);
    const deleted = sender.deleting(async () => fake.client.command({ type: "diagnostics_delete", ids: store.list().entries.map((entry) => entry.id) }));
    state.client = fake.client;
    release();
    await deleted;
    await advance(SEND_INTERVAL_MS * 2);
    expect(events()).toHaveLength(0);
    expect(store.list().entries).toHaveLength(0);
  });

  it("lets a request that is already out finish when turning off with a forget request, and forgets after it", async () => {
    const { sender, state, events, forgets, posts } = setup();
    await share(sender);
    record(2);
    sender.connected();
    let signal: AbortSignal | undefined;
    let release: () => void = () => undefined;
    state.reply = async (options) => {
      if (options.expect === "ok") return ok<PostReply | null>(null);
      signal = options.signal;
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 2, dropped: 0 });
    };
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const off = sender.setAnswer("dont_share", { forget: true });
    await settle();
    expect(signal?.aborted).toBe(false);
    expect(forgets()).toHaveLength(0);
    release();
    expect(await off).toEqual({ ok: true, forget: "done" });
    expect(posts.map((call) => call.url)).toEqual([TELEMETRY_URLS.events.href, TELEMETRY_URLS.forget.href]);
    expect(Object.values(store.list().marks).map((mark) => mark.state)).toEqual(["sent", "sent"]);
  });

  it("cancels a request that has not been answered", async () => {
    const { sender, state, events } = setup();
    await share(sender);
    record(1);
    sender.connected();
    let signal: AbortSignal | undefined;
    state.reply = (options) => {
      signal = options.signal;
      return new Promise<PostResult>((done) => options.signal?.addEventListener("abort", () => done(err<PostFailure>({ kind: "network" }))));
    };
    await advance(FIRST_SEND_MS);
    expect(events()).toHaveLength(1);
    const deleted = sender.deleting(async () => undefined);
    await deleted;
    expect(signal?.aborted).toBe(true);
    // No backoff, no refusal mark: the cancelled request is not the receiver's failure.
    expect(sender.status()).toEqual({ sending: false });
    expect(Object.keys(store.list().marks)).toHaveLength(0);
  });
});

describe("stop", () => {
  it("ends the timers and waits for a batch in flight", async () => {
    const { sender, state, events } = setup();
    await share(sender);
    record(1);
    sender.connected();
    let release: () => void = () => undefined;
    state.reply = async () => {
      await new Promise<void>((done) => (release = done));
      return ok<PostReply | null>({ id: "r_1", accepted: 1, dropped: 0 });
    };
    await advance(FIRST_SEND_MS);
    let stopped = false;
    const stop = sender.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);
    release();
    await stop;
    record(1);
    await advance(SEND_INTERVAL_MS * 4);
    expect(events()).toHaveLength(1);
  });
});
