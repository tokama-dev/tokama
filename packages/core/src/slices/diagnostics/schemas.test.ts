import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AgentCallFieldsSchema,
  DIAGNOSTICS_SCHEMA_VERSION,
  DiagnosticEntrySchema,
  DiagnosticsListSchema,
  DiagnosticsSettingsSchema,
  EventsBatchSchema,
  fromV1,
  MAX_BATCH_EVENTS,
  SessionStartFieldsSchema,
  SHARING_DIALOG_V1,
  SHARING_DIALOG_V2,
  SHARING_LIST_VERSION,
  API_VERSION,
  ClientMessageSchema,
  CommandSchema,
  ItemCodeSchema,
  newId,
  newSupportId,
  QuerySchema,
  SupportIdSchema,
  WorkflowCodeSchema,
} from "../../kernel/schemas/index.js";
import { sampleBatch, sampleEvents } from "./samples.js";

const call = () => sampleEvents().find((event) => event.type === "agent_call")!;
const ENVELOPE = ["schemaVersion", "id", "at", "sessionId", "appVersion", "engineVersion", "type"];
/** An object without the given keys. */
const without = (value: object, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

describe("the sharing question", () => {
  // The text the user agreed to at each list version is on file here. A change to any word must come
  // with a new list version and a new constant, not with a new hash.
  it("is pinned: its words, and the list version they belong to", () => {
    expect(SHARING_LIST_VERSION).toBe(2);
    expect(createHash("sha256").update(JSON.stringify(SHARING_DIALOG_V1)).digest("hex")).toBe("bdc154964824ea3f7841f924cbb4b34362ae35c67fec499a3b538b4ed3ec2d5e");
    expect(createHash("sha256").update(JSON.stringify(SHARING_DIALOG_V2)).digest("hex")).toBe("18a96d9007991bf084e36635084f5a2731054f0b910de3f38001c936d9d46261");
  });

  it("names everything the legal check asked it to: hardware ranges, setup facts, automatic sending, 90 days and the lookup", () => {
    const text = JSON.stringify(SHARING_DIALOG_V2);
    for (const phrase of ["your hardware as ranges", "how setup went", "random support id", "sent by themselves", "kept 90 days", "only when you send us its support id", "Tokama’s maker"]) expect(text).toContain(phrase);
  });
});

describe("ids", () => {
  it("makes a support id from a random v4 UUID, never from the time", () => {
    const ids = Array.from({ length: 20 }, newSupportId);
    for (const id of ids) {
      expect(SupportIdSchema.safeParse(id).success).toBe(true);
      expect(id).toMatch(/^support_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(new Set(ids).size).toBe(20);
    // A UUIDv7 holds the time in its first 48 bits; a v4 id has version nibble 4.
    expect(newId("support", Date.now())).toMatch(/_[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it("takes codes of 16 lowercase hex and nothing else", () => {
    for (const schema of [ItemCodeSchema, WorkflowCodeSchema]) {
      expect(schema.safeParse("0123456789abcdef").success).toBe(true);
      for (const bad of ["0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "item_0123456789abc", "", "0123456789abcdeg"]) expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("events", () => {
  it("takes the sample of every type", () => {
    const types = sampleEvents().map((event) => event.type);
    expect(new Set(types).size).toBe(7);
    for (const event of sampleEvents()) expect(DiagnosticEntrySchema.safeParse(event).success).toBe(true);
  });

  it("holds no install, machine or AI tool facts", () => {
    for (const event of sampleEvents()) {
      for (const key of ["installId", "machine", "clis"]) expect(event).not.toHaveProperty(key);
      expect(DiagnosticEntrySchema.safeParse({ ...event, installId: "install_0197a3b0-0000-7000-8000-000000000001" }).success).toBe(false);
      expect(DiagnosticEntrySchema.safeParse({ ...event, schemaVersion: 1 }).success).toBe(false);
    }
    expect(DIAGNOSTICS_SCHEMA_VERSION).toBe(2);
  });

  it("refuses a field that is not in the list: free text cannot ride along", () => {
    const fields = without(call(), ...ENVELOPE);
    expect(AgentCallFieldsSchema.safeParse(fields).success).toBe(true);
    for (const extra of ["prompt", "message", "cwd", "title", "workflowName", "branch"]) expect(AgentCallFieldsSchema.safeParse({ ...fields, [extra]: "x" }).success).toBe(false);
    expect(AgentCallFieldsSchema.safeParse({ ...fields, workflow: { kind: "custom", code: "0123456789abcdef", basedOn: null, name: "my flow" } }).success).toBe(false);
    expect(AgentCallFieldsSchema.safeParse({ ...fields, cli: { id: "claude-code", version: "2.1", path: "/usr/bin/claude" } }).success).toBe(false);
  });

  it("holds values of fixed shapes only", () => {
    const base = call();
    const bad = (patch: object) => DiagnosticEntrySchema.safeParse({ ...base, ...patch }).success;
    expect(bad({})).toBe(true);
    expect(bad({ item: "item_0197a3b0-0000-7000-8000-000000000001" })).toBe(false);
    expect(bad({ model: "Claude Sonnet" })).toBe(false);
    expect(bad({ model: "x".repeat(49) })).toBe(false);
    expect(bad({ reason: "boom" })).toBe(false);
    expect(bad({ result: "ok" })).toBe(false);
    expect(bad({ attempt: 0 })).toBe(false);
    expect(bad({ attempt: 51 })).toBe(false);
    expect(bad({ step: { id: "build", index: 3, of: 2, role: "builder" } })).toBe(false);
    expect(bad({ step: { id: "Build Step", index: 1, of: 2, role: "builder" } })).toBe(false);
    expect(bad({ tokens: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBe(false);
    expect(bad({ workflow: { kind: "builtin", id: "quick-fix", version: "nothex!!" } })).toBe(false);
  });

  it("takes an exit code in the range of a 32-bit code, signed or not, and no other", () => {
    const bad = (exitCode: number | null) => DiagnosticEntrySchema.safeParse({ ...call(), exitCode }).success;
    for (const code of [0, -1, 3221225477, -(2 ** 31), 2 ** 32 - 1, null]) expect(bad(code)).toBe(true);
    for (const code of [2 ** 32, -(2 ** 31) - 1]) expect(bad(code)).toBe(false);
  });

  it("gives a step id only in a built-in workflow", () => {
    const own = { kind: "custom", code: "0123456789abcdef", basedOn: null };
    const withStep = { ...call(), step: { id: "our-step", index: 1, of: 1, role: "builder" } };
    expect(DiagnosticEntrySchema.safeParse({ ...withStep, workflow: own }).success).toBe(false);
    expect(DiagnosticEntrySchema.safeParse({ ...withStep, workflow: { ...own }, step: { ...withStep.step, id: null } }).success).toBe(true);
    expect(AgentCallFieldsSchema.safeParse({ ...without(withStep, ...ENVELOPE), workflow: own }).success).toBe(false);
    const outcome = sampleEvents().find((event) => event.type === "item_outcome")!;
    const ended = { ...outcome, workflow: own, endedAt: { id: "our-step", index: 1, of: 1 } };
    expect(DiagnosticEntrySchema.safeParse(ended).success).toBe(false);
    expect(DiagnosticEntrySchema.safeParse({ ...ended, endedAt: { id: null, index: 1, of: 1 } }).success).toBe(true);
  });

  it("takes an error code that is a fixed word, and none that is free text", () => {
    const error = sampleEvents().find((event) => event.type === "error")!;
    for (const code of ["ENOENT", "ERR_INVALID_ARG_TYPE", "E2"]) expect(DiagnosticEntrySchema.safeParse({ ...error, code }).success).toBe(true);
    for (const code of ["enoent", "E", "has space", "ENOENT: open /x", "X".repeat(42), "1ERR"]) expect(DiagnosticEntrySchema.safeParse({ ...error, code }).success).toBe(false);
    expect(DiagnosticEntrySchema.safeParse(error).success).toBe(true);
  });

  it("takes a setup of fixed words for a session start", () => {
    const start = sampleEvents().find((event) => event.type === "session_start")!;
    const fields = without(start, ...ENVELOPE);
    expect(SessionStartFieldsSchema.safeParse(fields).success).toBe(true);
    expect(SessionStartFieldsSchema.safeParse({ ...fields, setup: { ...(fields.setup as object), repos: "7" } }).success).toBe(false);
    expect(SessionStartFieldsSchema.safeParse({ ...fields, setup: { ...(fields.setup as object), git: "2.43.0" } }).success).toBe(false);
  });

  it("keeps an item outcome's reason null only for an item that did not fail", () => {
    const outcome = sampleEvents().find((event) => event.type === "item_outcome")!;
    expect(DiagnosticEntrySchema.safeParse({ ...outcome, reason: null, outcome: "done" }).success).toBe(true);
    expect(DiagnosticEntrySchema.safeParse({ ...outcome, reason: "ok" }).success).toBe(false);
    expect(DiagnosticEntrySchema.safeParse({ ...outcome, endedAt: null }).success).toBe(true);
    expect(DiagnosticEntrySchema.safeParse({ ...outcome, repos: 4 }).success).toBe(false);
  });
});

describe("EventsBatchSchema", () => {
  it("takes a shared batch and a manual one", () => {
    expect(EventsBatchSchema.safeParse(sampleBatch("shared")).success).toBe(true);
    expect(EventsBatchSchema.safeParse(sampleBatch("manual")).success).toBe(true);
  });

  it("needs the support id and the list version with mode shared, and forbids both with mode manual", () => {
    const shared = sampleBatch("shared");
    const manual = sampleBatch("manual");
    const noId = without(shared, "supportId");
    const noVersion = without(shared, "consentVersion");
    expect(EventsBatchSchema.safeParse(noId).success).toBe(false);
    expect(EventsBatchSchema.safeParse(noVersion).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...manual, supportId: "support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60" }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...manual, consentVersion: 1 }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, supportId: "install_0197a3b0-0000-7000-8000-000000000001" }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, consentVersion: 0 }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, mode: "other" }).success).toBe(false);
  });

  it("refuses an empty batch, one with too many events, and any extra field", () => {
    const shared = sampleBatch("shared");
    expect(EventsBatchSchema.safeParse({ ...shared, events: [] }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, events: Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => shared.events[0]) }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, events: Array.from({ length: MAX_BATCH_EVENTS }, () => shared.events[0]) }).success).toBe(true);
    expect(EventsBatchSchema.safeParse({ ...shared, installId: "install_0197a3b0-0000-7000-8000-000000000001" }).success).toBe(false);
    expect(EventsBatchSchema.safeParse({ ...shared, machine: { ...shared.machine, hostname: "box" } }).success).toBe(false);
  });
});

describe("fromV1", () => {
  const v1 = {
    schemaVersion: 1,
    id: "diag_0197a3b0-0000-7000-8000-000000000003",
    at: 5,
    installId: "install_0197a3b0-0000-7000-8000-000000000001",
    sessionId: "session_0197a3b0-0000-7000-8000-000000000002",
    appVersion: "0.1.0",
    engineVersion: "0.1.0",
    clis: [{ cliId: "claude-code", version: "2.1.3" }],
    machine: { os: "macos", osVersion: "15.2", distro: null, arch: "arm64", cpu: { family: "Apple M3 Pro", cores: 12 }, ramGb: "16-32", gpu: null },
    type: "usage",
    day: "2026-11-25",
    counts: [{ action: "start_task", count: 2 }],
  };

  it("drops the install id, the machine and the AI tools, and keeps the rest", () => {
    expect(fromV1(v1)).toEqual({ schemaVersion: 2, id: v1.id, at: 5, sessionId: v1.sessionId, appVersion: "0.1.0", engineVersion: "0.1.0", type: "usage", day: "2026-11-25", counts: [{ action: "start_task", count: 2 }] });
  });

  it("refuses what is not a version 1 entry, or does not fit", () => {
    expect(fromV1(undefined)).toBeUndefined();
    expect(fromV1("text")).toBeUndefined();
    expect(fromV1({ ...v1, schemaVersion: 2 })).toBeUndefined();
    expect(fromV1({ ...v1, schemaVersion: 3 })).toBeUndefined();
    expect(fromV1({ ...v1, type: "agent_call" })).toBeUndefined();
    expect(fromV1({ ...v1, extra: 1 })).toBeUndefined();
  });
});

describe("the API of sharing", () => {
  it("is a new version", () => {
    // Sharing came with version 17; later versions keep it.
    expect(API_VERSION).toBeGreaterThanOrEqual(17);
  });

  it("takes the settings commands and refuses an unknown word", () => {
    const ok = (command: object) => CommandSchema.safeParse({ type: "diagnostics_settings", ...command }).success;
    expect(ok({ sharing: "share" })).toBe(true);
    expect(ok({ sharing: "dont_share", forget: true })).toBe(true);
    expect(ok({ asked: true, resetSupportId: true, includeEarlier: true, forgetDone: "support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60", collect: false, crashSeen: true })).toBe(true);
    expect(ok({ sharing: "maybe" })).toBe(false);
    expect(ok({ forget: false })).toBe(false);
    expect(ok({ resetInstallId: true })).toBe(false);
  });

  it("takes mark_sent with ids and a result", () => {
    const id = "diag_0197a3b0-0000-7000-8000-000000000003";
    const ok = (command: object) => ClientMessageSchema.safeParse({ apiVersion: API_VERSION, kind: "command", requestId: "r1", command }).success;
    expect(ok({ type: "diagnostics_mark_sent", ids: [id], result: "sent" })).toBe(true);
    expect(ok({ type: "diagnostics_mark_sent", ids: [id], result: "refused" })).toBe(true);
    expect(ok({ type: "diagnostics_mark_sent", ids: [], result: "sent" })).toBe(false);
    expect(ok({ type: "diagnostics_mark_sent", ids: Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => id), result: "sent" })).toBe(false);
    expect(ok({ type: "diagnostics_mark_sent", ids: [id], result: "done" })).toBe(false);
  });

  it("lists only the unsent when asked", () => {
    expect(QuerySchema.safeParse({ type: "diagnostics_list", unsent: true }).success).toBe(true);
    expect(QuerySchema.safeParse({ type: "diagnostics_list", unsent: false }).success).toBe(false);
  });

  it("answers settings without an install id, and a list with marks, machine and AI tools", () => {
    const settings = { collect: true, crashWaiting: false, sharing: { answer: "share", listVersion: 1, answeredAt: 5, asked: 0 }, supportId: "support_5c7e3b0a-4f1d-4c2a-9a6e-1b2c3d4e5f60", sharingSince: 5, canIncludeEarlier: true, pendingForget: [] };
    expect(DiagnosticsSettingsSchema.safeParse(settings).success).toBe(true);
    expect(DiagnosticsSettingsSchema.safeParse({ ...settings, installId: "install_0197a3b0-0000-7000-8000-000000000001" }).success).toBe(false);
    expect(DiagnosticsSettingsSchema.safeParse({ ...settings, sharing: { ...settings.sharing, asked: 3 } }).success).toBe(false);
    const batch = sampleBatch("manual");
    const id = batch.events[0]!.id;
    const list = { entries: batch.events, truncated: false, marks: { [id]: { state: "sent", at: 9 } }, machine: batch.machine, clis: batch.clis };
    expect(DiagnosticsListSchema.safeParse(list).success).toBe(true);
    expect(DiagnosticsListSchema.safeParse({ ...list, marks: { [id]: { state: "lost", at: 9 } } }).success).toBe(false);
  });
});
