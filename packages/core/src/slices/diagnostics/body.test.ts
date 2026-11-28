import { describe, expect, it } from "vitest";
import { DiagnosticEntrySchema, DiagnosticsBodySchema, type DiagnosticEntry, EventsBatchSchema, type MachineFacts } from "../../kernel/schemas/index.js";
import { BODY_OVERHEAD_BYTES, type BatchHeader, diagnosticsBody, entryBodyBytes, entryText, eventsBatchText } from "./body.js";
import { sampleBatch, sampleEvents } from "./samples.js";

const base = {
  schemaVersion: 2,
  sessionId: "session_0197a3b0-0000-7000-8000-000000000002",
  appVersion: "0.1.0",
  engineVersion: "0.1.0",
};
const entries: DiagnosticEntry[] = [
  DiagnosticEntrySchema.parse({ ...base, id: "diag_0197a3b0-0000-7000-8000-000000000003", at: 1, type: "warning", source: "engine", code: "index_rebuilt" }),
  DiagnosticEntrySchema.parse({ ...base, id: "diag_0197a3b0-0000-7000-8000-000000000004", at: 2, type: "crash", source: "desktop", kind: "unclean_exit" }),
];

describe("diagnostics body", () => {
  it("is valid JSON that parses back to the entries, and holds each entry's text as it is", () => {
    const texts = entries.map(entryText);
    const body = diagnosticsBody(texts);
    expect(JSON.parse(body)).toEqual({ entries });
    for (const text of texts) expect(body).toContain(text);
    expect(texts[0]).toContain('\n  "code": "index_rebuilt"');
  });

  it("adds no more than the overhead to the entries' byte counts", () => {
    const body = diagnosticsBody(entries.map(entryText));
    expect(Buffer.byteLength(body)).toBe(entries.reduce((sum, entry) => sum + entryBodyBytes(entry), 0) + 16);
    expect(16).toBeLessThanOrEqual(BODY_OVERHEAD_BYTES);
  });
});

describe("DiagnosticsBodySchema", () => {
  it("takes a body of entries and refuses an empty one", () => {
    expect(DiagnosticsBodySchema.safeParse(JSON.parse(diagnosticsBody(entries.map(entryText)))).success).toBe(true);
    expect(DiagnosticsBodySchema.safeParse({ entries: [] }).success).toBe(false);
    expect(DiagnosticsBodySchema.safeParse({ entries: JSON.parse(diagnosticsBody(entries.map(entryText))).entries, sentAt: 1 }).success).toBe(false);
  });
});

const facts = (batch: ReturnType<typeof sampleBatch>) => ({ batchId: batch.batchId, sentAt: batch.sentAt, machine: batch.machine, clis: batch.clis });

describe("eventsBatchText", () => {
  it("is a shared batch the schema takes, with each entry's text as it is", () => {
    const batch = sampleBatch("shared");
    if (batch.mode !== "shared") throw new Error("sample is shared");
    const texts = batch.events.map(entryText);
    const body = eventsBatchText({ mode: "shared", supportId: batch.supportId, consentVersion: batch.consentVersion, ...facts(batch) }, texts);
    expect(EventsBatchSchema.parse(JSON.parse(body))).toEqual(batch);
    for (const text of texts) expect(body).toContain(text);
  });

  it("is a manual batch with no id at all", () => {
    const batch = sampleBatch("manual");
    const body = eventsBatchText({ mode: "manual", ...facts(batch) }, batch.events.map(entryText));
    expect(EventsBatchSchema.parse(JSON.parse(body))).toEqual(batch);
    expect(body).not.toContain("support_");
    expect(body).not.toContain("supportId");
  });

  it("adds no more than BODY_OVERHEAD_BYTES to the entries, with the largest machine facts and AI tool list", () => {
    const biggest: MachineFacts = {
      os: "windows",
      osVersion: "x".repeat(40),
      distro: "d".repeat(32),
      arch: "a".repeat(16),
      cpu: { family: "C".repeat(40), cores: 4096 },
      ramGb: "128+",
      gpu: { model: "G".repeat(40), vramGb: "16-32" },
    };
    const header: BatchHeader = {
      mode: "shared",
      supportId: "support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60",
      consentVersion: 1000,
      batchId: "batch_0197a3b0-0000-7000-8000-000000000201",
      sentAt: Number.MAX_SAFE_INTEGER,
      machine: biggest,
      clis: (["claude-code", "codex-cli", "ollama"] as const).map((cliId) => ({ cliId, version: "v".repeat(40) })),
    };
    const events = sampleEvents();
    const body = eventsBatchText(header, events.map(entryText));
    expect(EventsBatchSchema.safeParse(JSON.parse(body)).success).toBe(true);
    // The last entry has no separator after it, so a body is the sum of the entries' bytes less 2 plus the header.
    expect(Buffer.byteLength(body) - events.reduce((sum, entry) => sum + entryBodyBytes(entry), 0)).toBeLessThanOrEqual(BODY_OVERHEAD_BYTES);
  });
});
