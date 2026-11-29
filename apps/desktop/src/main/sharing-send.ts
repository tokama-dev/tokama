// The automatic sender of usage sharing, in the main process. While the user's answer is Share, it
// posts the entries no send has taken to the receiver, in batches, under the support id: the first
// send 60 s after the engine connects, then every 30 minutes, and on Send now. It also owns turning
// sharing off and replacing the support id, because the order matters: stop, wait for the batch in
// flight, delete what was not sent, flip the answer, ask the receiver to forget, and only then drop
// the request. Changes run one at a time. Anything that deletes entries (turning off, a new id,
// "delete all") first cancels the send in progress: a batch already listed is dropped and a request
// not yet answered is aborted, so entries the user deleted are never posted.
//
// A send happens only when every condition holds, and they are read again before every post:
// the answer is Share for the current list, the build has a receiver address, TOKAMA_TELEMETRY is
// not 0 and no local-only rule applies. Nothing is posted before an answer. Electron-free, so it
// is tested with a fake client, a fake post and a manual clock.
import type { EngineClient } from "@tokama/client";
import { type Clock, type DiagnosticId, type DiagnosticsSettings, entryText, eventsBatchText, type PostFailure, postGzipJson, SHARING_LIST_VERSION, systemClock, type TimerHandle } from "@tokama/core";
import type { DiagnosticsSendFailure, SharingAnswerResult, SharingSendResult, SharingStatus } from "../shared/bridge.js";
import { BATCH_LIMIT_BYTES, failureReason, headerBytes, listPages, newBatchId, POST_TIMEOUT_MS, splitBatches } from "./event-batches.js";
import type { TelemetryUrls } from "./policy.js";
import { idsToDeleteOnTurnOff, sharesNow } from "./sharing-rules.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** The first send comes this long after the engine connects. */
export const FIRST_SEND_MS = MINUTE_MS;
/** Between sends while Tokama runs. */
export const SEND_INTERVAL_MS = 30 * MINUTE_MS;
/** What did not fit in a batch goes this long after the one that did. */
export const NEXT_BATCH_MS = MINUTE_MS;
/** Waiting for an engine that is not connected. */
const NO_ENGINE_RETRY_MS = MINUTE_MS;
/** After a failure, by the number of failures in a row: 1 h, 2 h, 4 h, then 6 h. */
const RETRY_MS = [HOUR_MS, 2 * HOUR_MS, 4 * HOUR_MS, 6 * HOUR_MS] as const;
const retryDelay = (failures: number): number => RETRY_MS[Math.min(failures, RETRY_MS.length) - 1] ?? RETRY_MS[RETRY_MS.length - 1]!;
/** The most ids diagnostics_delete takes in one command. */
const DELETE_CHUNK = 1000;
/** A forget request is one id. */
const FORGET_MAX_BYTES = 4096;

export interface SharingSenderOptions {
  /** The connected client, or undefined when there is none. */
  readonly client: () => EngineClient | undefined;
  /** Undefined: this build sends nowhere. */
  readonly urls: TelemetryUrls | undefined;
  /** False when TOKAMA_TELEMETRY=0. */
  readonly enabled: boolean;
  /** Whether a local-only rule forbids sending. Tokama has no app-wide switch for it; this is where one would plug in. */
  readonly localOnly: () => boolean;
  readonly clock?: Clock;
  /** Default: postGzipJson. */
  readonly post?: typeof postGzipJson;
  /** Where an unexpected error goes. */
  readonly log?: (message: string) => void;
}

export interface SharingSender {
  /** The engine connected. The first send is due 60 s after the first call; later calls change nothing, so a reconnect never ends a backoff. */
  connected(): void;
  /** Send now: all waiting entries, batch by batch. Only while every condition holds. */
  sendNow(): Promise<SharingSendResult>;
  /**
   * The user's answer. For Don't share: waits for a batch in flight, deletes the entries of the
   * sharing period that were not sent, and with `forget` asks the receiver to delete what it holds
   * (kept and tried again until the receiver says yes).
   */
  setAnswer(answer: "share" | "dont_share", options?: { readonly forget?: boolean }): Promise<SharingAnswerResult>;
  /**
   * A new support id, only while sharing. Same order as turning off: waits for the batch in flight and
   * deletes the unsent entries of the old id first, so none can reach the new id or a manual send.
   */
  resetSupportId(): Promise<SharingAnswerResult>;
  /**
   * Lets automatic sends take the entries recorded before the answer (only while the first id is in use).
   * Fails when the engine changed nothing, so the window never says it worked when it did not.
   */
  includeEarlier(): Promise<SharingAnswerResult>;
  /**
   * Runs a delete of entries the user asked for ("delete all"). A batch listed but not posted is dropped,
   * a request not yet answered is cancelled, and no send starts until `work` ends.
   */
  deleting<T>(work: () => Promise<T>): Promise<T>;
  /** Whether a batch is on its way, and since when the automatic send fails. Reads state only; sends nothing. */
  status(): SharingStatus;
  /** The app quits: no more timers, and waits for a batch in flight. */
  stop(): Promise<void>;
}

/**
 * A refusal of the whole batch counts toward "not sent": the receiver says the body is malformed (400),
 * too large (413) or of a type it does not read (415), or the body is too large to post. Any other
 * failure (a route or firewall error such as 403 or 404, a busy receiver, a server error) is not about
 * the entries, so it never marks them.
 */
function refusesBatch(failure: PostFailure): boolean {
  if (failure.kind === "too_large") return true;
  return failure.kind === "status" && (failure.status === 400 || failure.status === 413 || failure.status === 415);
}

/** A mark that fails is tried this many times, because an entry left unmarked after the receiver took it could go again in a manual batch. */
const MARK_TRIES = 3;

export function sharingSender(options: SharingSenderOptions): SharingSender {
  const clock = options.clock ?? systemClock;
  const post = options.post ?? postGzipJson;
  /** Where this run may post; undefined: nowhere (a development build, or TOKAMA_TELEMETRY=0). */
  const urls = options.enabled ? options.urls : undefined;
  let started = false;
  let stopped = false;
  /** An answer is being applied: no new pass starts, and a drain stops after its batch. */
  let paused = false;
  /** When the next send, or the next forget request, may be tried; undefined: nothing waits. */
  let sendDue: number | undefined;
  let forgetDue: number | undefined;
  let sendFailures = 0;
  /** A batch is posting. */
  let posting = false;
  /** The first failure of the run of failures in a row, and the last one's reason; undefined after a success. */
  let failing: { readonly since: number; reason: DiagnosticsSendFailure } | undefined;
  let forgetFailures = 0;
  let timer: TimerHandle | undefined;
  let running: Promise<unknown> | undefined;
  /** Changes of the answer or the id in line, run one at a time; `changing` counts them, so the first to end does not unpause the sender. */
  let changes: Promise<unknown> = Promise.resolve();
  let changing = 0;
  /**
   * Aborted when entries are about to be deleted. `drop`: a batch listed before that is not posted.
   * `request`: a request not yet answered is cancelled. Turning off with a forget request keeps the
   * request, so the receiver has stored the batch when the forget request reaches it.
   */
  let cancelScope = { drop: new AbortController(), request: new AbortController() };
  const cancelSend = (keepRequest = false) => {
    cancelScope.drop.abort();
    if (!keepRequest) cancelScope.request.abort();
    cancelScope = { drop: new AbortController(), request: new AbortController() };
  };

  /** Runs a change to the sharing settings with the sender paused and no batch in flight, after any change before it. */
  const whilePaused = <T>(work: () => Promise<T>): Promise<T> => {
    changing++;
    paused = true;
    arm();
    const result = changes.then(async () => {
      // A batch in flight finishes first, so its entries are marked, not deleted under it.
      await running;
      return work();
    });
    changes = result.catch(() => undefined);
    return result.finally(() => {
      changing--;
      paused = changing > 0;
      arm();
    });
  };

  /** Marks entries as sent or refused; a reply that is not ok is tried again. */
  const mark = async (client: EngineClient, ids: readonly DiagnosticId[], result: "sent" | "refused"): Promise<void> => {
    for (let attempt = 0; attempt < MARK_TRIES; attempt++) {
      const reply = await client.command({ type: "diagnostics_mark_sent", ids: [...ids], result }).catch(() => undefined);
      if (reply?.ok === true) return;
    }
    options.log?.(`could not mark ${ids.length} entries as ${result}`);
  };

  const arm = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (stopped || paused || !started) return;
    const dues = [sendDue, forgetDue].filter((due): due is number => due !== undefined);
    if (dues.length === 0) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      void pass();
    }, Math.max(0, Math.min(...dues) - clock.now()));
  };

  /** Runs `work` as the one thing in flight, then sets the next timer. */
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const current = work().finally(() => {
      running = undefined;
      arm();
    });
    running = current;
    return current;
  };

  const pass = (): Promise<unknown> => {
    if (running !== undefined || stopped || paused) return running ?? Promise.resolve();
    // Taken before the forget step: a delete during it must stop the send after it.
    const scope = cancelScope;
    return exclusive(async () => {
      try {
        await forgetPass(false);
        if (sendDue !== undefined && clock.now() >= sendDue) await sendBatches(false, scope);
      } catch (error) {
        options.log?.(`sharing pass failed: ${String(error)}`);
        sendDue = clock.now() + SEND_INTERVAL_MS;
      }
    });
  };

  /** Asks the receiver to forget each id waiting for it. True when none is left waiting. */
  const forgetPass = async (force: boolean): Promise<boolean> => {
    if (urls === undefined) return false;
    if (!force && (forgetDue === undefined || clock.now() < forgetDue)) return false;
    const client = options.client();
    const settings = client === undefined ? undefined : await client.query({ type: "diagnostics_settings" });
    if (client === undefined || settings === undefined || !settings.ok) {
      forgetDue = clock.now() + NO_ENGINE_RETRY_MS;
      return false;
    }
    for (const supportId of settings.data.pendingForget) {
      const posted = await post({ url: urls.forget, text: JSON.stringify({ supportId }), maxBytes: FORGET_MAX_BYTES, timeoutMs: POST_TIMEOUT_MS, clock, expect: "ok" });
      if (!posted.ok) {
        forgetFailures++;
        forgetDue = clock.now() + retryDelay(forgetFailures);
        return false;
      }
      // A failed command leaves the id waiting; the next pass asks again, which is harmless.
      await client.command({ type: "diagnostics_settings", forgetDone: supportId }).catch(() => undefined);
    }
    forgetFailures = 0;
    forgetDue = undefined;
    return true;
  };

  /**
   * Posts the waiting entries, oldest first: one batch, or with `drain` every batch. The
   * conditions are read again before each post. Sets when the next send is due.
   */
  const sendBatches = async (drain: boolean, first = cancelScope): Promise<SharingSendResult> => {
    let sent = 0;
    let dropped = 0;
    for (let turn = 0; ; turn++) {
      // Taken before anything is read: a delete that starts after this point aborts it. The first
      // batch of a pass uses the scope taken at the start of the pass.
      const scope = turn === 0 ? first : cancelScope;
      if (scope.drop.signal.aborted) return { ok: false, reason: "busy" };
      const client = options.client();
      const settings = client === undefined ? undefined : await client.query({ type: "diagnostics_settings" });
      if (client === undefined || settings === undefined || !settings.ok) {
        sendDue = clock.now() + NO_ENGINE_RETRY_MS;
        return { ok: false, reason: "not_connected" };
      }
      if (urls === undefined || options.localOnly() || !sharesNow(settings.data) || settings.data.supportId === null) {
        sendDue = clock.now() + SEND_INTERVAL_MS;
        return { ok: false, reason: "sharing_off" };
      }
      const listing = await listPages(client, { unsent: true });
      if (listing === undefined) {
        sendDue = clock.now() + NO_ENGINE_RETRY_MS;
        return { ok: false, reason: "not_connected" };
      }
      // The user deleted entries while they were listed: nothing of this list is posted.
      if (scope.drop.signal.aborted) return { ok: false, reason: "busy" };
      const header = { mode: "shared", batchId: newBatchId(), sentAt: clock.now(), machine: listing.machine, clis: listing.clis, supportId: settings.data.supportId, consentVersion: SHARING_LIST_VERSION } as const;
      const batches = splitBatches([...listing.entries].reverse().map((entry) => ({ id: entry.id, text: entryText(entry) })), headerBytes(header));
      const batch = batches[0];
      if (batch === undefined) {
        // Nothing waits any more (cleared, or sent some other way): there is no failure to keep showing.
        sendFailures = 0;
        failing = undefined;
        sendDue = clock.now() + SEND_INTERVAL_MS;
        return { ok: true, sent, dropped };
      }
      const body = eventsBatchText(header, batch.map((item) => item.text));
      const ids = batch.map((item) => item.id);
      posting = true;
      const posted = await post({ url: urls.events, text: body, maxBytes: BATCH_LIMIT_BYTES, timeoutMs: POST_TIMEOUT_MS, clock, signal: scope.request.signal }).finally(() => (posting = false));
      // A request cancelled by a delete is no failure of the receiver: no backoff, no mark. The delete removes the entries.
      if (!posted.ok && scope.request.signal.aborted) return { ok: false, reason: "busy" };
      if (!posted.ok) {
        // Only a refusal of the whole batch counts toward "not sent": an entry the receiver
        // refuses three times is marked, so it never blocks the rest. A busy or failing receiver does not.
        if (refusesBatch(posted.error)) await mark(client, ids, "refused");
        sendFailures++;
        sendDue = clock.now() + retryDelay(sendFailures);
        const reason = failureReason(posted.error);
        failing = { since: failing?.since ?? clock.now(), reason };
        return { ok: false, reason };
      }
      // Every event of the batch counts as sent, the ones the receiver dropped as unknown too: it will not take them later.
      // A mark that still fails after its tries leaves the entries unsent; they go again and the receiver ignores the copies.
      await mark(client, ids, "sent");
      sent += ids.length;
      dropped += posted.value.dropped ?? 0;
      sendFailures = 0;
      failing = undefined;
      const more = batches.length > 1;
      sendDue = clock.now() + (more ? NEXT_BATCH_MS : SEND_INTERVAL_MS);
      if (!more || !drain || paused || stopped) return { ok: true, sent, dropped };
    }
  };

  /** True when every id is deleted. */
  const deleteEntries = async (client: EngineClient, ids: readonly DiagnosticId[]): Promise<boolean> => {
    for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
      const deleted = await client.command({ type: "diagnostics_delete", ids: ids.slice(start, start + DELETE_CHUNK) }).catch(() => undefined);
      if (deleted?.ok !== true) {
        options.log?.("could not delete the entries of the sharing period");
        return false;
      }
    }
    return true;
  };

  /**
   * Deletes the entries recorded while sharing was on that no send has taken. Read before the answer or
   * the id changes: afterwards the engine no longer knows which entries belong to the sharing period.
   * False when it could not read or delete them.
   */
  const deleteUnsentOfPeriod = async (client: EngineClient, settings: DiagnosticsSettings): Promise<boolean> => {
    const listing = await listPages(client, { unsent: true });
    return listing !== undefined && (await deleteEntries(client, idsToDeleteOnTurnOff(settings, listing.entries)));
  };

  return {
    connected: () => {
      if (started || urls === undefined) return;
      started = true;
      sendDue ??= clock.now() + FIRST_SEND_MS;
      forgetDue ??= clock.now() + FIRST_SEND_MS;
      arm();
    },
    sendNow: async () => {
      if (urls === undefined) return { ok: false, reason: options.enabled ? "no_receiver" : "sharing_off" };
      if (running !== undefined || paused || stopped) return { ok: false, reason: "busy" };
      return exclusive(() =>
        sendBatches(true).catch((error): SharingSendResult => {
          options.log?.(`send now failed: ${String(error)}`);
          return { ok: false, reason: "network" };
        }),
      );
    },
    deleting: (work) => {
      cancelSend();
      return whilePaused(work);
    },
    setAnswer: (answer, answerOptions = {}) => {
      // Turning off deletes the unsent entries, so a batch already listed must not go out first.
      // With a forget request, a request already out finishes first, so the forget request cannot overtake it.
      if (answer === "dont_share") cancelSend(answerOptions.forget === true);
      return whilePaused(async () => {
        const client = options.client();
        if (client === undefined) return { ok: false, reason: "not_connected" };
        try {
          const before = await client.query({ type: "diagnostics_settings" });
          if (!before.ok) return { ok: false, reason: "failed" };
          const forget = answer === "dont_share" && answerOptions.forget === true;
          // Deleted before the answer changes, while the sender is paused and nothing is in flight: a delete that fails
          // stops the change, so an entry that may have reached the receiver never stays free for a manual send.
          if (answer === "dont_share" && !(await deleteUnsentOfPeriod(client, before.data))) return { ok: false, reason: "failed" };
          const reply = await client.command({ type: "diagnostics_settings", sharing: answer, ...(answer === "share" && { collect: true as const }), ...(forget && { forget: true as const }) });
          if (!reply.ok) return { ok: false, reason: "failed" };
          failing = undefined;
          if (answer === "share") sendDue = Math.min(sendDue ?? Infinity, clock.now() + FIRST_SEND_MS);
          if (!forget) return { ok: true };
          forgetFailures = 0;
          const done = await forgetPass(true);
          return { ok: true, forget: done ? "done" : "pending" };
        } catch (error) {
          options.log?.(`could not apply the sharing answer: ${String(error)}`);
          return { ok: false, reason: "failed" };
        }
      });
    },
    resetSupportId: () => {
      // The unsent entries of the old id are deleted, so a batch already listed must not go out first.
      cancelSend();
      return whilePaused(async () => {
        const client = options.client();
        if (client === undefined) return { ok: false, reason: "not_connected" };
        try {
          const before = await client.query({ type: "diagnostics_settings" });
          if (!before.ok || !sharesNow(before.data)) return { ok: false, reason: "failed" };
          // The new id starts clean: what the old id did not send is deleted, so it can never go under another id or in a manual batch.
          if (!(await deleteUnsentOfPeriod(client, before.data))) return { ok: false, reason: "failed" };
          const reply = await client.command({ type: "diagnostics_settings", resetSupportId: true });
          if (!reply.ok) return { ok: false, reason: "failed" };
          failing = undefined;
          return { ok: true };
        } catch (error) {
          options.log?.(`could not reset the support id: ${String(error)}`);
          return { ok: false, reason: "failed" };
        }
      });
    },
    includeEarlier: () =>
      whilePaused(async () => {
        const client = options.client();
        if (client === undefined) return { ok: false, reason: "not_connected" };
        try {
          // The engine ignores the change once a second id was made (or sharing is off), and still replies ok.
          // Read first, and check the reply, so "ok" always means the earlier entries now go.
          const before = await client.query({ type: "diagnostics_settings" });
          if (!before.ok || !before.data.canIncludeEarlier) return { ok: false, reason: "failed" };
          const reply = await client.command({ type: "diagnostics_settings", includeEarlier: true });
          if (!reply.ok || reply.data.sharingSince !== 0) return { ok: false, reason: "failed" };
          sendDue = Math.min(sendDue ?? Infinity, clock.now() + FIRST_SEND_MS);
          return { ok: true };
        } catch (error) {
          options.log?.(`could not include the earlier entries: ${String(error)}`);
          return { ok: false, reason: "failed" };
        }
      }),
    status: () => ({ sending: posting, ...(failing !== undefined && sendDue !== undefined && { failing: { since: failing.since, reason: failing.reason, retryAt: sendDue } }) }),
    stop: async () => {
      stopped = true;
      arm();
      await running;
    },
  };
}
