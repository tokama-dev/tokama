import { type BatchHeader, type DiagnosticId, eventsBatchText, MAX_BATCH_EVENTS } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { BATCH_LIMIT_BYTES, type BatchItem, headerBytes, newBatchId, splitBatches } from "./event-batches.js";

const item = (n: number, size = 100): BatchItem => ({ id: `diag_${n}` as DiagnosticId, text: "x".repeat(size) });
const OVERHEAD = 1024;
/** A header whose machine facts are as large as `pad` says; only its JSON text matters to the cut. */
const header = (pad: number): BatchHeader => ({ mode: "manual", batchId: newBatchId(), sentAt: 1, machine: { pad: "x".repeat(pad) } as unknown as BatchHeader["machine"], clis: [] });

describe("splitBatches", () => {
  it("keeps the order and splits at 2000 entries", () => {
    const items = Array.from({ length: 4500 }, (_, n) => item(n, 10));
    const batches = splitBatches(items, OVERHEAD);
    expect(batches.map((batch) => batch.length)).toEqual([MAX_BATCH_EVENTS, MAX_BATCH_EVENTS, 500]);
    expect(batches.flat()).toEqual(items);
  });

  it("splits when a batch body, with its header, would pass 2 MB", () => {
    const size = 100_000;
    const batches = splitBatches(Array.from({ length: 50 }, (_, n) => item(n, size)), OVERHEAD);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(OVERHEAD + batch.reduce((sum, entry) => sum + entry.text.length + 2, 0)).toBeLessThanOrEqual(BATCH_LIMIT_BYTES);
    expect(batches.flat()).toHaveLength(50);
  });

  it("measures bytes, not characters", () => {
    const wide: BatchItem = { id: "diag_1" as DiagnosticId, text: "é".repeat(600_000) };
    expect(splitBatches([wide, { ...wide, id: "diag_2" as DiagnosticId }], OVERHEAD).map((batch) => batch.length)).toEqual([1, 1]);
  });

  it("puts an entry that is larger than a batch alone in a batch of its own", () => {
    const huge = item(1, BATCH_LIMIT_BYTES + 10);
    expect(splitBatches([item(0), huge, item(2)], OVERHEAD).map((batch) => batch.length)).toEqual([1, 1, 1]);
  });

  it("makes no batch from nothing", () => {
    expect(splitBatches([], OVERHEAD)).toEqual([]);
  });

  it("counts the real header: a body of a large header stays within the limit where a fixed 1 KB estimate would pass it", () => {
    const items = [item(0, 1_047_000), item(1, 1_047_000)];
    // Two such entries fit beside a 1 KB header, so a fixed estimate would send them in one body.
    expect(splitBatches(items, OVERHEAD)).toHaveLength(1);
    const big = header(5000);
    const batches = splitBatches(items, headerBytes(big));
    expect(batches.map((batch) => batch.length)).toEqual([1, 1]);
    for (const batch of batches) expect(Buffer.byteLength(eventsBatchText(big, batch.map((entry) => entry.text)))).toBeLessThanOrEqual(BATCH_LIMIT_BYTES);
  });
});

describe("headerBytes", () => {
  it("is the size of the body without entries, as eventsBatchText writes it", () => {
    const value = header(300);
    expect(headerBytes(value)).toBe(Buffer.byteLength(eventsBatchText(value, [])));
  });
});

describe("newBatchId", () => {
  it("is a random batch id the schema accepts, new each time", () => {
    const ids = new Set(Array.from({ length: 20 }, newBatchId));
    expect(ids.size).toBe(20);
    // A version 4 UUID: it holds no time.
    for (const id of ids) expect(id).toMatch(/^batch_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
