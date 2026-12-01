// Valid events of every type and a batch of them, with fixed ids and times: for tests of the code
// that records, sends or receives events, and for the sample engine. Every value goes through the
// schemas, so a sample that stops fitting them fails at once.
import { type DiagnosticEntry, DiagnosticEntrySchema, type EventsBatch, EventsBatchSchema, type MachineFacts } from "../../kernel/schemas/index.js";

const SAMPLE_AT = 1_800_000_000_000;
const SAMPLE_SESSION = "session_0197a3b0-0000-7000-8000-000000000001";
const SAMPLE_TOKENS = { input: 1200, output: 340, cacheRead: 5000, cacheWrite: 800 };
const SAMPLE_STEP = { id: "build", index: 2, of: 3 };
const SAMPLE_WORKFLOW = { kind: "builtin", id: "quick-change", version: "3f9a1c7e" };

export const SAMPLE_MACHINE: MachineFacts = { os: "linux", osVersion: "24.04", distro: "ubuntu", arch: "x64", cpu: { family: "AMD Ryzen 7", cores: 16 }, ramGb: "16-32", gpu: null };

/** One valid event of every type, oldest first. */
export function sampleEvents(): DiagnosticEntry[] {
  const envelope = (n: number) => ({ schemaVersion: 2, id: `diag_0197a3b0-0000-7000-8000-00000000010${n}`, at: SAMPLE_AT + n * 1000, sessionId: SAMPLE_SESSION, appVersion: "0.1.1", engineVersion: "0.1.1" });
  return [
    { ...envelope(0), type: "session_start", reason: "start", previousAppVersion: "0.1.0", client: "desktop", setup: { clis: [{ cliId: "claude-code", state: "ready" }], git: "ok", sandbox: "ok", repos: "2-5" } },
    {
      ...envelope(1),
      type: "agent_call",
      item: "0123456789abcdef",
      itemKind: "task",
      workflow: SAMPLE_WORKFLOW,
      step: { ...SAMPLE_STEP, role: "builder" },
      attempt: 1,
      cli: { id: "claude-code", version: "2.1.331" },
      model: "claude-sonnet-5-5",
      runsOn: "cloud",
      dataRule: "repo-and-diff",
      sandbox: "on",
      result: "finished",
      reason: "ok",
      exitCode: 0,
      durationMs: 94_000,
      firstOutputMs: 2100,
      turns: 14,
      toolCalls: 31,
      tokens: SAMPLE_TOKENS,
    },
    {
      ...envelope(2),
      type: "agent_call",
      item: "0123456789abcdef",
      itemKind: "task",
      workflow: { kind: "custom", code: "fedcba9876543210", basedOn: "quick-change" },
      step: { id: null, index: 1, of: 1, role: "custom" },
      attempt: 2,
      cli: { id: "ollama", version: null },
      model: "custom",
      runsOn: "local",
      dataRule: "none",
      sandbox: "unavailable",
      result: "stopped",
      reason: "loop_guard",
      exitCode: null,
      durationMs: 300_000,
      firstOutputMs: null,
      turns: 30,
      toolCalls: 12,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      ...envelope(3),
      type: "item_outcome",
      item: "0123456789abcdef",
      itemKind: "task",
      workflow: SAMPLE_WORKFLOW,
      outcome: "failed",
      reason: "checks_failed",
      endedAt: SAMPLE_STEP,
      agentCalls: 3,
      attempts: 2,
      durationMs: 600_000,
      waitedOnUserMs: 45_000,
      checks: { run: 4, failed: 1 },
      repos: 1,
      tokens: SAMPLE_TOKENS,
    },
    { ...envelope(4), type: "error", source: "engine", where: "request", name: "TypeError", fingerprint: "0123456789abcdef", stack: "TypeError\n    at nextAttempt (<app>/dist/engine.js:88:17)" },
    { ...envelope(5), type: "warning", source: "renderer", code: "renderer_unresponsive" },
    { ...envelope(6), type: "usage", day: "2027-01-15", counts: [{ action: "start_task", count: 3 }, { action: "approve", count: 2 }] },
    { ...envelope(7), type: "crash", source: "desktop", kind: "crashed" },
  ].map((entry) => DiagnosticEntrySchema.parse(entry));
}

/** A valid batch of `sampleEvents`: shared under a fixed support id, or manual with no id. */
export function sampleBatch(mode: "shared" | "manual" = "shared"): EventsBatch {
  const base = { schemaVersion: 2, batchId: "batch_0197a3b0-0000-7000-8000-000000000201", sentAt: SAMPLE_AT + 60_000, machine: SAMPLE_MACHINE, clis: [{ cliId: "claude-code", version: "2.1.331" }], events: sampleEvents() };
  return EventsBatchSchema.parse(mode === "shared" ? { ...base, mode, supportId: "support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60", consentVersion: 1 } : { ...base, mode });
}
