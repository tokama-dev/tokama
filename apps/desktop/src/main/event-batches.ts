// What both ways of sending share: the receiver's addresses, a new batch id, the cut of entries
// into batches, the engine's list read page by page, and how a failed post is told to the window.
// The automatic sender and Send all each build a body from a batch with `eventsBatchText`; the
// entry texts are the ones the list gave, so a body holds nothing else.
import type { EngineClient } from "@tokama/client";
import { type BatchHeader, type DiagnosticEntry, type DiagnosticId, type DiagnosticsList, eventsBatchText, MAX_BATCH_EVENTS, type PostFailure } from "@tokama/core";
import type { DiagnosticsSendFailure } from "../shared/bridge.js";
import type { TelemetryUrls } from "./policy.js";

/** Where the packaged app posts. A development build posts nowhere unless a loopback test server is named (`telemetryUrls`). */
export const TELEMETRY_URLS: TelemetryUrls = { events: new URL("https://api.tokama.dev/v2/events"), forget: new URL("https://api.tokama.dev/v2/forget") };

/** The most a batch's body may be, before gzip. */
export const BATCH_LIMIT_BYTES = 2 * 1024 * 1024;
/** A post gives up after this, reply included. */
export const POST_TIMEOUT_MS = 30_000;

/** A batch id: random, so it holds no time. */
export const newBatchId = (): string => `batch_${globalThis.crypto.randomUUID()}`;

/** One entry of a batch: its id, and the text that goes into the body. */
export interface BatchItem {
  readonly id: DiagnosticId;
  readonly text: string;
}

/** What a body weighs without any entry, measured on the real header so the machine facts and the AI tool list count as they are. */
export const headerBytes = (header: BatchHeader): number => Buffer.byteLength(eventsBatchText(header, []));

/**
 * `items` cut into batches, in order: each at most MAX_BATCH_EVENTS entries and, with the header
 * of its body (`overhead` bytes, from `headerBytes`), at most BATCH_LIMIT_BYTES. An entry that is
 * larger than a batch alone goes in a batch of its own, which the post then refuses as too large.
 */
export function splitBatches(items: readonly BatchItem[], overhead: number): BatchItem[][] {
  const batches: BatchItem[][] = [];
  let current: BatchItem[] = [];
  let bytes = overhead;
  for (const item of items) {
    const size = Buffer.byteLength(item.text) + 2;
    if (current.length > 0 && (current.length >= MAX_BATCH_EVENTS || bytes + size > BATCH_LIMIT_BYTES)) {
      batches.push(current);
      current = [];
      bytes = overhead;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** A full store holds a few thousand entries; the list query gives at most 200 per page. */
const MAX_PAGES = 100;

/**
 * Every entry the query matches, newest first, read page by page. The list query has no cursor and
 * `until` is inclusive, so pages overlap at their edge and are merged by id. Undefined when it
 * cannot read them all, so a caller never takes less than everything as if it were everything.
 * `unsent`: only the entries a send may still take.
 */
export async function listPages(client: EngineClient, options: { readonly unsent?: true } = {}): Promise<Omit<DiagnosticsList, "truncated"> | undefined> {
  const found = new Map<string, DiagnosticEntry>();
  const marks: DiagnosticsList["marks"] = {};
  let until: number | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const reply = await client.query({ type: "diagnostics_list", ...(options.unsent === true && { unsent: true }), ...(until !== undefined && { until }) });
    if (!reply.ok) return undefined;
    const before = found.size;
    for (const entry of reply.data.entries) if (!found.has(entry.id)) found.set(entry.id, entry);
    Object.assign(marks, reply.data.marks);
    if (!reply.data.truncated) return { entries: [...found.values()], marks, machine: reply.data.machine, clis: reply.data.clis };
    const oldest = reply.data.entries.at(-1);
    // More than a page of entries share one time: the next page would be the same one.
    if (found.size === before || oldest === undefined) return undefined;
    until = oldest.at;
  }
  return undefined;
}

/** How a failed post is told to the window. */
export function failureReason(failure: PostFailure): DiagnosticsSendFailure {
  switch (failure.kind) {
    case "too_large":
      return "too_large";
    case "timeout":
      return "timeout";
    case "network":
    case "not_allowed":
      return "network";
    case "bad_reply":
      return "bad_reply";
    case "status":
      return failure.status === 400 ? "rejected" : failure.status === 413 ? "too_large" : failure.status === 415 ? "unsupported" : failure.status === 429 ? "rate_limited" : failure.status === 503 ? "busy_today" : "server";
  }
}
