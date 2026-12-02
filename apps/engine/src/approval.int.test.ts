// Approvals through the real socket: merge, push, pull request, discard, every answer to a decision
// and every consent run only as a command the desktop app's key signed, for this engine and this
// connection, once. The sample engine serves the items; nothing here touches a repo.
import { readFileSync } from "node:fs";
import { connect, type EngineClient } from "@tokama/client";
import { API_VERSION, type Approver, type CommandInput, createApprover, generateApproverKey, manualClock } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine } from "./engine.js";
import { DECISION_ID, ITEM_IDS } from "./sample/data.js";
import { rawConnect, type RawConnection, tempEngineDir, testApprover } from "./testing/helpers.js";

const NOW = 1_780_000_000_000;

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

/** A sample engine started with `approver` (a public key), or with none. */
async function sampleEngine(approver: string | undefined) {
  const dir = tempEngineDir(cleanups);
  const started = await startEngine({ dir, sample: true, clock: manualClock(NOW), ...(approver !== undefined && { approver }) });
  if (!started.ok) throw new Error(started.error.message);
  cleanups.push(() => started.value.close());
  const { endpoint, engineId } = started.value;
  return { dir, lockPath: endpoint.lockPath, engineId, socketPath: endpoint.socketPath, tokenPath: endpoint.tokenPath };
}
type Engine = Awaited<ReturnType<typeof sampleEngine>>;

/** A client that holds only the engine token, as any program of the same user does. */
async function tokenOnly(engine: Engine): Promise<EngineClient> {
  const connected = await connect({ dir: engine.dir, lockPath: engine.lockPath, startTimeoutMs: 2_000 });
  if (!connected.ok) throw new Error(connected.error.message);
  cleanups.push(() => connected.value.close());
  return connected.value;
}

interface Opened {
  readonly raw: RawConnection;
  readonly nonce: string;
  readonly approver: string | undefined;
}

/** A raw connection past its hello. */
async function open(engine: Engine): Promise<Opened> {
  const raw = await rawConnect(engine.socketPath);
  cleanups.push(() => raw.destroy());
  raw.send({ kind: "hello", apiVersion: API_VERSION, token: readFileSync(engine.tokenPath, "utf8") });
  const welcome = (await raw.next()) as { kind: string; nonce: string; approver?: string };
  expect(welcome.kind).toBe("welcome");
  return { raw, nonce: welcome.nonce, approver: welcome.approver };
}

interface Payload {
  engineId: string;
  nonce: string;
  requestId: string;
  command: CommandInput;
}

/** The approved_command message for a payload, signed by `signer`. */
function approved(signer: Approver, payload: Payload, outerRequestId = payload.requestId) {
  const signed = JSON.stringify(payload);
  return { apiVersion: API_VERSION, kind: "approved_command", requestId: outerRequestId, signed, signature: signer.sign(signed) };
}

/** The reply to a message; the events the engine pushes meanwhile are skipped. */
const reply = async (opened: Opened, message: unknown) => {
  opened.raw.send(message);
  for (;;) {
    const next = (await opened.raw.next()) as { kind: string; requestId: string; result: { ok: boolean; data?: unknown; error?: { code: string } } };
    if (next.kind === "reply") return next;
  }
};

const resolve: CommandInput = { type: "resolve_decision", itemId: ITEM_IDS.needsYou, decisionId: DECISION_ID, choice: "approve" };
const merge: CommandInput = { type: "finish_item", itemId: ITEM_IDS.finished, action: "merge" };

/** What the token alone can read of the two items the commands act on. */
async function state(client: EngineClient) {
  const read = async (itemId: string) => {
    const answer = await client.query({ type: "item", itemId });
    if (!answer.ok) throw new Error(answer.error.message);
    return answer.data.item;
  };
  return { finished: await read(ITEM_IDS.finished), needsYou: await read(ITEM_IDS.needsYou) };
}

describe("approvals", () => {
  it("sends a new nonce on each connection, and the id of the approval key", async () => {
    const engine = await sampleEngine(testApprover.publicKey);
    const [first, second] = [await open(engine), await open(engine)];
    expect(first.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.approver).toBe(testApprover.keyId);
    expect((await open(await sampleEngine(undefined))).approver).toBeUndefined();
  });

  it("refuses each command that needs approval when it comes plain, and changes nothing", async () => {
    const engine = await sampleEngine(testApprover.publicKey);
    const attacker = await tokenOnly(engine);
    const before = await state(attacker);
    const sharingBefore = await attacker.query({ type: "diagnostics_settings" });
    const events: string[] = [];
    void (async () => {
      for await (const event of attacker.events()) if (event.kind === "event") events.push(event.event.type);
    })();
    const helper = { helperId: "suggest-checks", input: { path: "/work/orders-api" } } as const;
    const plain: CommandInput[] = [
      { ...merge, action: "merge" },
      { ...merge, action: "pull_request" },
      { ...merge, action: "discard" },
      resolve,
      { ...resolve, choice: "stop" },
      { type: "accept_git_changes", itemId: ITEM_IDS.finished },
      { type: "run_helper", run: helper, cloud: { accepted: "claude-code" } },
      { type: "diagnostics_settings", sharing: "share" },
      { type: "diagnostics_settings", includeEarlier: true },
      { type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true },
      // The one switch of the helpers, in both directions: the token alone never turns it on or off.
      { type: "set_ai_suggestions", on: false },
      { type: "set_ai_suggestions", on: true },
      // Even a removal: the token alone never changes what reaches agents.
      { type: "set_ai_cli_env", cliId: "claude-code", set: { name: "KUBECONFIG" } },
      { type: "set_ai_cli_env", cliId: "claude-code", remove: "KUBECONFIG" },
    ];
    // Turning own setup off is the safer direction: the token alone does it.
    expect(await attacker.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: false })).toMatchObject({ ok: true });
    const ownSetupBefore = await attacker.query({ type: "ai_clis" });
    for (const command of plain) expect(await attacker.command(command)).toMatchObject({ ok: false, error: { code: "approval_required" } });
    expect(await state(attacker)).toEqual(before);
    expect(await attacker.query({ type: "ai_clis" })).toEqual(ownSetupBefore);
    // No consent was given: sharing is as it was, and no helper run started or sent anything anywhere.
    // A round trip first: an event a command caused would have come before this reply.
    await attacker.query({ type: "board" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sharingBefore).toMatchObject({ ok: true });
    expect(await attacker.query({ type: "diagnostics_settings" })).toEqual(sharingBefore);
    expect(events).not.toContain("helper_run_updated");
    expect(events).not.toContain("item_updated");
  });

  it("runs a command signed with the right key, through the client", async () => {
    const engine = await sampleEngine(testApprover.publicKey);
    const connected = await connect({ dir: engine.dir, lockPath: engine.lockPath, startTimeoutMs: 2_000, approver: testApprover });
    if (!connected.ok) throw new Error(connected.error.message);
    cleanups.push(() => connected.value.close());
    expect(connected.value.approval).toBe("ready");
    expect(await connected.value.command(resolve)).toEqual({ ok: true, data: null });
    expect(await connected.value.command(merge)).toEqual({ ok: true, data: null });
    expect(await connected.value.command({ type: "diagnostics_settings", sharing: "share" })).toMatchObject({ ok: true });
  });

  it("refuses a signature that is wrong in any part, with approval_invalid, and changes nothing", async () => {
    const engine = await sampleEngine(testApprover.publicKey);
    const attacker = await tokenOnly(engine);
    const before = await state(attacker);
    const here = await open(engine);
    const elsewhere = await open(engine);
    const good: Payload = { engineId: engine.engineId, nonce: here.nonce, requestId: "a1", command: merge };
    const invalid = async (message: unknown) => expect(await reply(here, message)).toMatchObject({ kind: "reply", result: { ok: false, error: { code: "approval_invalid" } } });

    // Each of these uses the request id `a1` of the good message at the end: a refusal does not use an id up.
    // Another key.
    await invalid(approved(createApprover(generateApproverKey()), good));
    // Another engine's id.
    await invalid(approved(testApprover, { ...good, engineId: "e-other" }));
    // The nonce of another connection (signed for it, sent here).
    await invalid(approved(testApprover, { ...good, nonce: elsewhere.nonce }));
    // The request id inside is not the one outside.
    await invalid(approved(testApprover, good, "b5"));
    // Changed signed text: the command was swapped after signing.
    const signed = approved(testApprover, { ...good, requestId: "b6", command: { ...merge, action: "discard" } });
    await invalid({ ...signed, signed: signed.signed.replace("discard", "merge") });
    // A signature that is not 64 bytes of base64 does not even parse; the message is refused as invalid.
    expect(await reply(here, { ...signed, signature: "AAAA" })).toMatchObject({ result: { ok: false, error: { code: "invalid_message" } } });
    // Signed text that is not a command.
    const junk = JSON.stringify({ hello: "world" });
    await invalid({ apiVersion: API_VERSION, kind: "approved_command", requestId: "b7", signed: junk, signature: testApprover.sign(junk) });

    expect(await state(attacker)).toEqual(before);
    // The good one still works on this connection, with the request id the refusals used.
    expect(await reply(here, approved(testApprover, good))).toMatchObject({ result: { ok: true, data: null } });
  });

  it("runs a signed message once: its second use is approval_invalid, not a second run", async () => {
    const engine = await sampleEngine(testApprover.publicKey);
    const here = await open(engine);
    const message = approved(testApprover, { engineId: engine.engineId, nonce: here.nonce, requestId: "a1", command: resolve });
    expect(await reply(here, message)).toMatchObject({ result: { ok: true, data: null } });
    // A stale decision would be the answer if the engine ran it again.
    expect(await reply(here, message)).toMatchObject({ result: { ok: false, error: { code: "approval_invalid" } } });
    // Copied to another connection of the same engine, it does not work either.
    const other = await open(engine);
    expect(await reply(other, message)).toMatchObject({ result: { ok: false, error: { code: "approval_invalid" } } });
  });

  it("refuses all of them when it has no approver, signed or not, and still runs the commands the token opens", async () => {
    const engine = await sampleEngine(undefined);
    const attacker = await tokenOnly(engine);
    const before = await state(attacker);
    const here = await open(engine);
    for (const command of [merge, resolve]) {
      expect(await attacker.command(command)).toMatchObject({ ok: false, error: { code: "approval_required" } });
      const message = approved(testApprover, { engineId: engine.engineId, nonce: here.nonce, requestId: `s-${command.type}`, command });
      expect(await reply(here, message)).toMatchObject({ result: { ok: false, error: { code: "approval_required" } } });
    }
    expect(await state(attacker)).toEqual(before);
    expect(await attacker.command({ type: "stop_item", itemId: ITEM_IDS.working })).toEqual({ ok: true, data: null });
    expect(await attacker.command({ type: "diagnostics_settings", collect: true })).toMatchObject({ ok: true });
  });

  it("still runs the commands the token opens on an engine with an approver", async () => {
    const attacker = await tokenOnly(await sampleEngine(testApprover.publicKey));
    expect(attacker.approval).toBe("none");
    expect(await attacker.command({ type: "stop_item", itemId: ITEM_IDS.working })).toEqual({ ok: true, data: null });
    expect(await attacker.command({ type: "diagnostics_settings", collect: true })).toMatchObject({ ok: true });
    expect(await attacker.query({ type: "board" })).toMatchObject({ ok: true });
  });
});
