// The automatic sender of usage sharing, in the main process. While the user's answer is Share, it
// posts the entries no send has taken to the receiver, in batches, under the support id: the first
// send 60 s after the engine connects, then every 30 minutes, and on Send now. It also owns turning
// sharing off, because the order matters: stop, wait for the batch in flight, flip the answer,
// delete what was not sent, ask the receiver to forget, and only then drop the request.
//
// A send happens only when every condition holds, and they are read again before every post:
// the answer is Share for the current list, the build has a receiver address, TOKAMA_TELEMETRY is
// not 0 and no local-only rule applies. Nothing is posted before an answer. Electron-free, so it
// is tested with a fake client, a fake post and a manual clock.
import type { EngineClient } from "@tokama/client";
import { type Clock, type DiagnosticId, entryText, eventsBatchText, type PostFailure, postGzipJson, SHARING_LIST_VERSION, systemClock, type TimerHandle } from "@tokama/core";
import type { SharingAnswerResult, SharingSendResult } from "../shared/bridge.js";
import { BATCH_LIMIT_BYTES, failureReason, listPages, newBatchId, POST_TIMEOUT_MS, splitBatches } from "./event-batches.js";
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
  /** The app quits: no more timers, and waits for a batch in flight. */
  stop(): Promise<void>;
}

/** A refusal of the whole batch counts toward "not sent"; a busy receiver (408, 429) or a server error does not. */
function refusesBatch(failure: PostFailure): boolean {
  if (failure.kind === "too_large") return true;
  return failure.kind === "status" && failure.status >= 400 && failure.status < 500 && failure.status !== 408 && failure.status !== 429;
}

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
  let forgetFailures = 0;
  let timer: TimerHandle | undefined;
  let running: Promise<unknown> | undefined;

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
    return exclusive(async () => {
      try {
        await forgetPass(false);
        if (sendDue !== undefined && clock.now() >= sendDue) await sendBatches(false);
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
  const sendBatches = async (drain: boolean): Promise<SharingSendResult> => {
    let sent = 0;
    let dropped = 0;
    for (;;) {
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
      const batches = splitBatches([...listing.entries].reverse().map((entry) => ({ id: entry.id, text: entryText(entry) })));
      const batch = batches[0];
      if (batch === undefined) {
        sendDue = clock.now() + SEND_INTERVAL_MS;
        return { ok: true, sent, dropped };
      }
      const body = eventsBatchText(
        { mode: "shared", batchId: newBatchId(), sentAt: clock.now(), machine: listing.machine, clis: listing.clis, supportId: settings.data.supportId, consentVersion: SHARING_LIST_VERSION },
        batch.map((item) => item.text),
      );
      const ids = batch.map((item) => item.id);
      const posted = await post({ url: urls.events, text: body, maxBytes: BATCH_LIMIT_BYTES, timeoutMs: POST_TIMEOUT_MS, clock });
      if (!posted.ok) {
        // Only a refusal of the whole batch counts toward "not sent": an entry the receiver
        // refuses three times is marked, so it never blocks the rest. A busy or failing receiver does not.
        if (refusesBatch(posted.error)) await client.command({ type: "diagnostics_mark_sent", ids, result: "refused" }).catch(() => undefined);
        sendFailures++;
        sendDue = clock.now() + retryDelay(sendFailures);
        return { ok: false, reason: failureReason(posted.error) };
      }
      // Every event of the batch counts as sent, the ones the receiver dropped as unknown too: it will not take them later.
      // A mark that fails leaves the entries unsent; they go again and the receiver ignores the copies.
      await client.command({ type: "diagnostics_mark_sent", ids, result: "sent" }).catch(() => undefined);
      sent += ids.length;
      dropped += posted.value.dropped ?? 0;
      sendFailures = 0;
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
    setAnswer: async (answer, answerOptions = {}) => {
      const client = options.client();
      if (client === undefined) return { ok: false, reason: "not_connected" };
      paused = true;
      arm();
      try {
        // A batch in flight finishes first, so its entries are marked, not deleted under it.
        await running;
        const before = await client.query({ type: "diagnostics_settings" });
        if (!before.ok) return { ok: false, reason: "failed" };
        // Taken before the answer changes: afterwards the engine no longer knows which entries belong to the sharing period.
        let doomed: DiagnosticId[] = [];
        if (answer === "dont_share") {
          const listing = await listPages(client, { unsent: true });
          if (listing === undefined) return { ok: false, reason: "failed" };
          doomed = idsToDeleteOnTurnOff(before.data, listing.entries);
        }
        const forget = answer === "dont_share" && answerOptions.forget === true;
        // Deleted before the answer changes, while the sender is paused and nothing is in flight: a delete that fails
        // stops the change, so an entry that may have reached the receiver never stays free for a manual send.
        if (!(await deleteEntries(client, doomed))) return { ok: false, reason: "failed" };
        const reply = await client.command({ type: "diagnostics_settings", sharing: answer, ...(forget && { forget: true as const }) });
        if (!reply.ok) return { ok: false, reason: "failed" };
        if (answer === "share") sendDue = Math.min(sendDue ?? Infinity, clock.now() + FIRST_SEND_MS);
        if (!forget) return { ok: true };
        forgetFailures = 0;
        const done = await forgetPass(true);
        return { ok: true, forget: done ? "done" : "pending" };
      } catch (error) {
        options.log?.(`could not apply the sharing answer: ${String(error)}`);
        return { ok: false, reason: "failed" };
      } finally {
        paused = false;
        arm();
      }
    },
    stop: async () => {
      stopped = true;
      arm();
      await running;
    },
  };
}
