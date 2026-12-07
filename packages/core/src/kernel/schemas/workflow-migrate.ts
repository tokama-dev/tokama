// Brings a stored workflow record up to the current schema version before the strict parse, so an
// item started under an older version still opens after the record changes.
import { err, ok, type Result } from "../result/index.js";
import type { ParseError } from "./parse.js";
import { WORKFLOW_SCHEMA_VERSION } from "./workflow.js";

/** Why a stored workflow record cannot be read. */
export interface WorkflowRecordError extends ParseError {
  /** Set when a newer Tokama wrote the record: its schemaVersion. */
  readonly newerVersion?: number;
}

/**
 * One step of the chain: takes a record of version n and returns it as version n + 1. Pure, and it
 * never changes its input. The chain sets `schemaVersion` itself.
 */
export type WorkflowRecordStep = (record: Readonly<Record<string, unknown>>) => Record<string, unknown>;

/**
 * The steps by the version they upgrade from: `{ 1: v1ToV2 }`. Every change to WorkflowRecord bumps
 * WORKFLOW_SCHEMA_VERSION and adds one tested step here.
 */
export const WORKFLOW_RECORD_STEPS: Readonly<Record<number, WorkflowRecordStep>> = { 1: v1ToV2, 2: v2ToV3, 3: v3ToV4 };

/** Version 4 added `inputs`: a workflow from before declares none. */
function v3ToV4(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...record, inputs: [] };
}

/** Version 3 dropped the `commands` lists of the steps and of `uses`: they were always empty. */
function v2ToV3(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { uses, steps } = record;
  const dropCommands = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const rest = { ...(value as Record<string, unknown>) };
    delete rest["commands"];
    return rest;
  };
  return { ...record, ...(uses === undefined ? {} : { uses: dropCommands(uses) }), ...(Array.isArray(steps) ? { steps: steps.map(dropCommands) } : {}) };
}

/** Version 2 renamed the finish word `update-tickets` to `outside-changes`. */
function v1ToV2(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { finish } = record;
  if (!Array.isArray(finish)) return { ...record };
  return { ...record, finish: finish.map((word) => (word === "update-tickets" ? "outside-changes" : word)) };
}

export const newerWorkflowRecordMessage = (version: number): string =>
  `This item was started by a newer Tokama (workflow record version ${version}). Update Tokama to open it.`;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Brings a stored record up to `current` through `steps`. Input that is not a record with a usable
 * version passes through unchanged for the strict parse to report. The input is never changed,
 * because the item log's hash covers the stored JSON.
 */
export function migrateRecord(
  input: unknown,
  steps: Readonly<Record<number, WorkflowRecordStep>>,
  current: number,
): Result<unknown, WorkflowRecordError> {
  if (!isPlainObject(input)) return ok(input);
  let version = input.schemaVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return ok(input);
  if (version > current) {
    return err({ issues: [{ path: "schemaVersion", message: newerWorkflowRecordMessage(version) }], newerVersion: version });
  }
  let record: Record<string, unknown> = input;
  while (version < current) {
    const step = steps[version];
    if (step === undefined) return err({ issues: [{ path: "schemaVersion", message: `No migration from workflow record version ${version}.` }] });
    version += 1;
    record = { ...step(record), schemaVersion: version };
  }
  return ok(record);
}

/** Brings a stored workflow record up to the current schema version before the strict parse. */
export const migrateWorkflowRecord = (input: unknown): Result<unknown, WorkflowRecordError> =>
  migrateRecord(input, WORKFLOW_RECORD_STEPS, WORKFLOW_SCHEMA_VERSION);
