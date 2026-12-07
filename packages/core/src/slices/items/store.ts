// Item storage: `<home>/items/<item id>/events.jsonl` per item, with the item's other files beside
// it. The store keeps every item folded in memory, appends new events (fsync first, then the
// listeners hear about it), and refuses an event that does not fit the item's history.
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { systemClock, type Clock } from "../../kernel/clock/index.js";
import { hasCode } from "../../kernel/errno/index.js";
import { replaceTextSync } from "../../kernel/fs-safe/index.js";
import { sha256Hex } from "../../kernel/hash/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  HostIdSchema,
  ITEM_EVENT_SCHEMA_VERSION,
  ItemIdSchema,
  newId,
  parseItemEvent,
  type HostId,
  type InputValues,
  type ItemEvent,
  type ItemEventBody,
  type ItemId,
  type ReadRef,
  type RepoId,
  type StoredItem,
  type WorkflowRecord,
  type WorkflowSnapshot,
} from "../../kernel/schemas/index.js";
import { applyEvent, foldItem } from "./fold.js";
import { appendEvents, fsyncDir, readLog, type LogFs } from "./log.js";

export const EVENTS_FILE = "events.jsonl";

export interface ItemStoreOptions {
  /** Tokama's home folder (`~/.tokama`). */
  readonly home: string;
  readonly hostId: HostId;
  readonly clock?: Clock;
  /** File operations of the log; tests pass a recording wrapper. */
  readonly fs?: LogFs;
}

export interface CreateItem {
  /** The validated workflow; the item keeps a copy, its ref and its step ids. */
  readonly workflow: WorkflowRecord;
  /** The version (8 hex) of the shipped file of a built-in workflow, as of now. */
  readonly workflowVersion?: string;
  readonly title: string;
  readonly text: string;
  /** The checked values of the workflow's inputs (see `checkStartInputs`); absent when none was given. */
  readonly inputs?: InputValues;
  readonly repoIds: readonly RepoId[];
  /** The repos the item reads besides its own, each with the commit fixed now. */
  readonly reads?: readonly ReadRef[];
  /** The item starts with "Commit by itself when the checks pass" on; `workflow` is then the copy that waits for checks. */
  readonly commitByItself?: boolean;
  /** `scratch`: the item has no repo, and works in a scratch folder of its own. */
  readonly workFolder?: "scratch";
}

export interface StoreError {
  readonly code: "not_found" | "invalid_event" | "rejected" | "other_host" | "write_failed";
  readonly message: string;
}

/** A log the store could not load. Its item is left out and never written to. */
export interface LoadProblem {
  readonly itemId: string;
  readonly message: string;
}

export type ItemListener = (item: StoredItem) => void;

export class ItemStore {
  readonly hostId: HostId;
  private readonly itemsDir: string;
  private readonly clock: Clock;
  /** Undefined: the log's own default, node:fs. */
  private readonly fs: LogFs | undefined;
  private readonly items = new Map<ItemId, StoredItem>();
  private readonly listeners = new Set<ItemListener>();

  private constructor(options: ItemStoreOptions) {
    this.hostId = options.hostId;
    this.itemsDir = join(options.home, "items");
    this.clock = options.clock ?? systemClock;
    this.fs = options.fs;
  }

  /** Creates the items folder (0700) when missing and loads every item log in it. */
  static open(options: ItemStoreOptions): { store: ItemStore; problems: LoadProblem[] } {
    const store = new ItemStore(options);
    mkdirSync(store.itemsDir, { recursive: true, mode: 0o700 });
    const problems: LoadProblem[] = [];
    for (const entry of readdirSync(store.itemsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = ItemIdSchema.safeParse(entry.name);
      if (!id.success) continue;
      // One bad log is a problem to report, never a failed start.
      try {
        if (store.removeUnstarted(id.data)) continue;
        const loaded = store.load(id.data);
        if (loaded.ok) store.items.set(id.data, loaded.value);
        else problems.push({ itemId: entry.name, message: loaded.error });
      } catch (error) {
        problems.push({ itemId: entry.name, message: String(error) });
      }
    }
    return { store, problems };
  }

  list(): StoredItem[] {
    return [...this.items.values()];
  }

  get(id: ItemId): StoredItem | undefined {
    return this.items.get(id);
  }

  /** This machine's folder of the item, for the files beside its log (check output, transcripts). */
  itemDir(id: ItemId): string {
    return join(this.itemsDir, id);
  }

  /** Returns a function that removes the listener. */
  subscribe(listener: ItemListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts a new item's log with its `item_created` event, and makes the new folder durable. */
  create(input: CreateItem): Result<StoredItem, StoreError> {
    const now = this.clock.now();
    const itemId = ItemIdSchema.parse(newId("item", now));
    const body: ItemEventBody = {
      type: "item_created",
      workflowRef: input.workflow.ref,
      workflow: workflowSnapshot(input.workflow),
      ...(input.workflowVersion !== undefined && { workflowVersion: input.workflowVersion }),
      title: input.title,
      text: input.text,
      ...(input.inputs !== undefined && { inputs: input.inputs }),
      repoIds: [...input.repoIds],
      ...(input.reads !== undefined && input.reads.length > 0 && { reads: input.reads.map((read) => ({ ...read })) }),
      ...(input.commitByItself === true && { commitByItself: true as const }),
      ...(input.workFolder === "scratch" && { workFolder: "scratch" as const }),
      steps: input.workflow.steps.map((step) => ({ id: step.id })),
    };
    const events = this.envelop(itemId, -1, [body], now);
    if (!events.ok) return events;
    const folded = foldOnto(undefined, events.value);
    if (!folded.ok) return folded;
    const dir = join(this.itemsDir, itemId);
    try {
      mkdirSync(dir, { mode: 0o700 });
      appendEvents(join(dir, EVENTS_FILE), events.value, this.fs);
      fsyncDir(dir, this.fs);
      fsyncDir(this.itemsDir, this.fs);
    } catch (error) {
      return err({ code: "write_failed", message: `cannot write ${itemId}: ${String(error)}` });
    }
    return ok(this.commit(folded.value));
  }

  /**
   * Appends events to an item's log in one write. All or none: if one event does not fit the
   * item's history, nothing is written.
   */
  append(itemId: ItemId, bodies: readonly ItemEventBody[]): Result<StoredItem, StoreError> {
    const current = this.items.get(itemId);
    if (current === undefined) return err({ code: "not_found", message: `no item ${itemId}` });
    if (bodies.length === 0) return err({ code: "invalid_event", message: "no events to append" });
    // One writer per item: the host that created it.
    if (current.hostId !== this.hostId) return err({ code: "other_host", message: `${itemId} belongs to ${current.hostId}` });
    const events = this.envelop(itemId, current.lastSeq, bodies, this.clock.now());
    if (!events.ok) return events;
    const folded = foldOnto(current, events.value);
    if (!folded.ok) return folded;
    try {
      appendEvents(join(this.itemsDir, itemId, EVENTS_FILE), events.value, this.fs);
    } catch (error) {
      // Part of the batch may be on disk; take the item from the log again.
      const reloaded = this.load(itemId);
      if (reloaded.ok) this.commit(reloaded.value);
      return err({ code: "write_failed", message: `cannot append to ${itemId}: ${String(error)}` });
    }
    return ok(this.commit(folded.value));
  }

  private envelop(itemId: ItemId, lastSeq: number, bodies: readonly ItemEventBody[], at: number): Result<ItemEvent[], StoreError> {
    const events: ItemEvent[] = [];
    for (const [index, body] of bodies.entries()) {
      // Parsed, not just typed: a line the reader would refuse must never reach the log.
      const event = parseItemEvent({ ...body, schemaVersion: ITEM_EVENT_SCHEMA_VERSION, itemId, seq: lastSeq + 1 + index, hostId: this.hostId, at });
      if (!event.ok) {
        const issue = event.error.issues[0];
        return err({ code: "invalid_event", message: `${body.type}: ${issue?.path ? `${issue.path}: ` : ""}${issue?.message ?? "invalid"}` });
      }
      events.push(event.value);
    }
    return ok(events);
  }

  /**
   * Removes the folder of an item whose creation crashed before its first event was on disk: no
   * log, or a log with no complete line, and nothing else in the folder. No event was ever
   * committed, so nothing of the item's history is lost.
   */
  private removeUnstarted(itemId: ItemId): boolean {
    const dir = join(this.itemsDir, itemId);
    const entries = readdirSync(dir);
    if (entries.some((name) => name !== EVENTS_FILE)) return false;
    if (entries.length === 1) {
      const log = readLog(join(dir, EVENTS_FILE), this.fs);
      if (!log.ok || log.value.events.length > 0) return false;
    }
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  private load(itemId: ItemId): Result<StoredItem, string> {
    const log = readLog(join(this.itemsDir, itemId, EVENTS_FILE), this.fs);
    if (!log.ok) return err(log.error.message);
    if (log.value.events.length === 0) return err("the log is empty");
    const folded = foldItem(log.value.events);
    if (!folded.ok) return err(`seq ${folded.error.seq}: ${folded.error.message}`);
    if (folded.value.id !== itemId) return err(`the log in ${itemId} belongs to ${folded.value.id}`);
    return ok(folded.value);
  }

  private commit(item: StoredItem): StoredItem {
    this.items.set(item.id, item);
    for (const listener of this.listeners) listener(item);
    return item;
  }
}

function foldOnto(item: StoredItem | undefined, events: readonly ItemEvent[]): Result<StoredItem, StoreError> {
  let current = item;
  for (const event of events) {
    const next = applyEvent(current, event);
    if (!next.ok) return err({ code: "rejected", message: `seq ${next.error.seq}: ${next.error.message}` });
    current = next.value;
  }
  return current === undefined ? err({ code: "rejected", message: "the log is empty" }) : ok(current);
}

/** The snapshot of a workflow record: the record and the SHA-256 of its canonical JSON. */
export function workflowSnapshot(record: WorkflowRecord): WorkflowSnapshot {
  const canonical = canonicalJson(record);
  return {
    sha256: sha256Hex(canonical),
    record: JSON.parse(canonical) as WorkflowSnapshot["record"],
  };
}

/** JSON with object keys sorted, so equal records hash the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const HOST_FILE = "host.json";
const HOST_SCHEMA_VERSION = 1;

/**
 * This machine's host id, from `<home>/host.json`; made on first use. A file that exists but does
 * not hold a host id is an error, not replaced: a new id would disown the items this host runs.
 */
export function loadHostId(home: string, clock: Clock = systemClock): Result<HostId, string> {
  const file = join(home, HOST_FILE);
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const hostId =
      typeof parsed === "object" && parsed !== null && "schemaVersion" in parsed && parsed.schemaVersion === HOST_SCHEMA_VERSION && "hostId" in parsed
        ? HostIdSchema.safeParse(parsed.hostId)
        : undefined;
    return hostId?.success ? ok(hostId.data) : err(`${file} does not hold a host id`);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) return err(`cannot read ${file}: ${String(error)}`);
  }
  const hostId = HostIdSchema.parse(newId("host", clock.now()));
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch (error) {
    return err(`cannot write ${file}: ${String(error)}`);
  }
  const written = replaceTextSync(file, `${JSON.stringify({ schemaVersion: HOST_SCHEMA_VERSION, hostId })}\n`, 0o600);
  if (!written.ok) return err(`cannot write ${file}: ${written.error.message}`);
  return ok(hostId);
}
