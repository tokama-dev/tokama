import { BODY_OVERHEAD_BYTES, type DiagnosticId, MAX_BATCH_EVENTS } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { BATCH_LIMIT_BYTES, type BatchItem, newBatchId, splitBatches } from "./event-batches.js";

const item = (n: number, size = 100): BatchItem => ({ id: `diag_${n}` as DiagnosticId, text: "x".repeat(size) });

describe("splitBatches", () => {
  it("keeps the order and splits at 2000 entries", () => {
    const items = Array.from({ length: 4500 }, (_, n) => item(n, 10));
    const batches = splitBatches(items);
    expect(batches.map((batch) => batch.length)).toEqual([MAX_BATCH_EVENTS, MAX_BATCH_EVENTS, 500]);
    expect(batches.flat()).toEqual(items);
  });

  it("splits when a batch body, with its header, would pass 2 MB", () => {
    const size = 100_000;
    const batches = splitBatches(Array.from({ length: 50 }, (_, n) => item(n, size)));
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(BODY_OVERHEAD_BYTES + batch.reduce((sum, entry) => sum + entry.text.length + 2, 0)).toBeLessThanOrEqual(BATCH_LIMIT_BYTES);
    expect(batches.flat()).toHaveLength(50);
  });

  it("measures bytes, not characters", () => {
    const wide: BatchItem = { id: "diag_1" as DiagnosticId, text: "é".repeat(600_000) };
    expect(splitBatches([wide, { ...wide, id: "diag_2" as DiagnosticId }]).map((batch) => batch.length)).toEqual([1, 1]);
  });

  it("puts an entry that is larger than a batch alone in a batch of its own", () => {
    const huge = item(1, BATCH_LIMIT_BYTES + 10);
    expect(splitBatches([item(0), huge, item(2)]).map((batch) => batch.length)).toEqual([1, 1, 1]);
  });

  it("makes no batch from nothing", () => {
    expect(splitBatches([])).toEqual([]);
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
