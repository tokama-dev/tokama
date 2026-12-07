import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseWorkflowRecord } from "./index.js";
import { migrateRecord, migrateWorkflowRecord, WORKFLOW_RECORD_STEPS, type WorkflowRecordStep } from "./workflow-migrate.js";
import { WORKFLOW_SCHEMA_VERSION } from "./workflow.js";

// A real version 1 snapshot: the workflow of an item log's first line, with the hash of its JSON.
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "testing", "fixtures", "workflow-snapshot-v1.json"), "utf8")) as {
  sha256: string;
  record: Record<string, unknown>;
};

const NEWER = "This item was started by a newer Tokama (workflow record version 99). Update Tokama to open it.";

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** The snapshot as version 3 reads it: the `commands` lists of the steps and of `uses` are gone. */
function withoutCommands(record: Record<string, unknown>): Record<string, unknown> {
  const without = (value: unknown): Record<string, unknown> => {
    const rest = { ...(value as Record<string, unknown>) };
    delete rest["commands"];
    return rest;
  };
  return { ...record, uses: without(record.uses), steps: (record.steps as unknown[]).map(without) };
}

describe("a stored version 1 record", () => {
  it("becomes the current version with the empty `commands` lists dropped and nothing else changed, and parses", () => {
    const stored = deepFreeze(structuredClone(fixture.record));
    const expected = { ...withoutCommands(fixture.record), inputs: [], schemaVersion: WORKFLOW_SCHEMA_VERSION };
    expect(migrateWorkflowRecord(stored)).toEqual({ ok: true, value: expected });
    const parsed = parseWorkflowRecord(stored);
    expect(parsed.ok && parsed.value).toEqual(expected);
    expect(stored).toEqual(fixture.record);
  });

  it("a version 2 record loses the same lists", () => {
    const v2 = deepFreeze({ ...structuredClone(fixture.record), schemaVersion: 2 });
    const migrated = migrateWorkflowRecord(v2);
    expect(migrated).toEqual({ ok: true, value: { ...withoutCommands(fixture.record), inputs: [], schemaVersion: WORKFLOW_SCHEMA_VERSION } });
  });

  it("a version 3 record, stored before workflows had inputs, declares none and parses as it was", () => {
    const v3 = deepFreeze({ ...withoutCommands(fixture.record), schemaVersion: 3 });
    const migrated = migrateWorkflowRecord(v3);
    expect(migrated).toEqual({ ok: true, value: { ...withoutCommands(fixture.record), inputs: [], schemaVersion: 4 } });
    const parsed = parseWorkflowRecord(v3);
    expect(parsed.ok && parsed.value.inputs).toEqual([]);
    expect(v3).not.toHaveProperty("inputs");
  });

  it("a version 4 record keeps the inputs it declares", () => {
    const declared = [{ id: "ticket", label: "Ticket id", type: "line", required: false }];
    const current = { ...withoutCommands(fixture.record), inputs: declared, schemaVersion: WORKFLOW_SCHEMA_VERSION };
    const parsed = parseWorkflowRecord(current);
    expect(parsed.ok && parsed.value.inputs).toEqual(declared);
  });

  it("gets the finish word update-tickets as outside-changes", () => {
    const old = { ...fixture.record, finish: ["commit", "update-tickets"] };
    const parsed = parseWorkflowRecord(old);
    expect(parsed.ok && parsed.value.finish).toEqual(["commit", "outside-changes"]);
    expect(old.finish).toEqual(["commit", "update-tickets"]);
  });

  it("is current already at the current version: nothing runs and the same object comes back", () => {
    const current = { ...withoutCommands(fixture.record), schemaVersion: WORKFLOW_SCHEMA_VERSION };
    const migrated = migrateWorkflowRecord(current);
    expect(migrated.ok && migrated.value).toBe(current);
  });
});

describe("a record from a newer Tokama", () => {
  const newer = { ...fixture.record, schemaVersion: 99 };

  it("is refused with a message that says what to do, and without throwing", () => {
    const expected = { ok: false, error: { issues: [{ path: "schemaVersion", message: NEWER }], newerVersion: 99 } };
    expect(migrateWorkflowRecord(newer)).toEqual(expected);
    expect(parseWorkflowRecord(newer)).toEqual(expected);
  });
});

describe("input the migration cannot place", () => {
  it.each([
    ["null", null],
    ["an array", []],
    ["text", "x"],
    ["no schemaVersion", { ref: "builtin/x" }],
    ["a text schemaVersion", { schemaVersion: "1" }],
    ["schemaVersion 0", { schemaVersion: 0 }],
    ["a fractional schemaVersion", { schemaVersion: 1.5 }],
  ])("hands %s on unchanged, for the strict parse to report", (_label, input) => {
    expect(migrateWorkflowRecord(input)).toEqual({ ok: true, value: input });
    const parsed = parseWorkflowRecord(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.newerVersion).toBeUndefined();
  });
});

describe("the chain", () => {
  const addField: WorkflowRecordStep = (record) => ({ ...record, added: true });
  const renameField: WorkflowRecordStep = ({ added, ...rest }) => ({ ...rest, renamed: added });
  const steps = { 1: addField, 2: renameField };

  it("runs the steps from the stored version up, in order, and sets the version", () => {
    expect(migrateRecord(deepFreeze({ schemaVersion: 1, name: "x" }), steps, 3)).toEqual({ ok: true, value: { schemaVersion: 3, name: "x", renamed: true } });
    expect(migrateRecord(deepFreeze({ schemaVersion: 2, added: false }), steps, 3)).toEqual({ ok: true, value: { schemaVersion: 3, renamed: false } });
  });

  it("runs nothing for a record that is current, and returns the same object", () => {
    const current = { schemaVersion: 3 };
    const migrated = migrateRecord(current, steps, 3);
    expect(migrated.ok && migrated.value).toBe(current);
  });

  it("never changes its input", () => {
    const input = deepFreeze({ schemaVersion: 1, nested: { list: [1] } });
    const copy = structuredClone(input);
    migrateRecord(input, steps, 3);
    expect(input).toEqual(copy);
  });

  it("names the version a missing step would have upgraded from", () => {
    expect(migrateRecord({ schemaVersion: 1 }, {}, 2)).toEqual({
      ok: false,
      error: { issues: [{ path: "schemaVersion", message: "No migration from workflow record version 1." }] },
    });
  });

  it("has a step for every version below the current one, and none above", () => {
    for (let version = 1; version < WORKFLOW_SCHEMA_VERSION; version++) expect(WORKFLOW_RECORD_STEPS[version]).toBeTypeOf("function");
    for (const key of Object.keys(WORKFLOW_RECORD_STEPS)) expect(Number(key)).toBeLessThan(WORKFLOW_SCHEMA_VERSION);
  });
});
