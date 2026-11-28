// The diagnostics store: one append-only JSONL file of entries in `<home>/diagnostics/`, its
// settings, which entries a send has marked, and the marker that tells a crash from a clean stop.
//
// Every entry is built here from typed parts; the one text field, an error's stack, goes through
// the redactor before anything is written. The engine that holds the home folder's lock is the
// only writer, so the entries are also kept in memory: lists read from memory, and a delete or
// prune rewrites the file from it. Nothing here throws; a failed write is logged and dropped.
//
// The settings hold the user's answer to the sharing question. The support id and the salt of the
// item and workflow codes are made here and replaced together with `sharingSince` and the session
// id, so entries of one sharing period are never sent under the id of another.
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../../kernel/clock/index.js";
import { appendTextSync, readJsonFile, readTextFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import { hmacSha256Hex } from "../../kernel/hash/index.js";
import { parseJsonLine } from "../../kernel/json-line/index.js";
import {
  type AgentCallFields,
  type ClientSource,
  type CrashKind,
  DIAGNOSTICS_SCHEMA_VERSION,
  type DiagnosticCli,
  DiagnosticCliSchema,
  type DiagnosticEntry,
  DiagnosticEntrySchema,
  type DiagnosticId,
  DiagnosticIdSchema,
  type DiagnosticReport,
  type DiagnosticsList,
  type DiagnosticSource,
  type DiagnosticsSettings,
  type DiagnosticType,
  type EntryMark,
  EpochMsSchema,
  type ErrorWhere,
  fromV1,
  InstallIdSchema,
  type ItemOutcomeFields,
  type MachineFacts,
  MAX_DIAGNOSTICS_BYTES,
  MAX_LISTED_DIAGNOSTICS,
  MAX_SEND_REFUSALS,
  newId,
  newSupportId,
  type SessionId,
  SessionIdSchema,
  type SessionStartFields,
  SHARING_LIST_VERSION,
  SharingStateSchema,
  SupportIdSchema,
  type UsageAction,
  VersionLabelSchema,
  type WarningCode,
} from "../../kernel/schemas/index.js";
import { z } from "zod";
import { BODY_OVERHEAD_BYTES, entryBodyBytes } from "./body.js";
import { cleanStack, codeOfStack, describeThrown, ERROR_CLASS, fingerprint, nameOfStack, type RedactionContext, redactText } from "./redact.js";
import { takeStoppedByApp } from "./stopped-by-app.js";

export const ENTRIES_FILE = "entries.jsonl";
export const SETTINGS_FILE = "settings.json";
/** Which entries a send took or was refused for. */
export const OUTBOX_FILE = "outbox.json";
/** Present while an engine runs; found at start, it means the last one did not stop cleanly. */
export const RUNNING_FILE = "engine.running";

const MAX_BYTES = MAX_DIAGNOSTICS_BYTES;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a request to forget an id waits: the receiver keeps rows 90 days, so after that there is nothing to delete. */
const FORGET_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_PENDING_FORGET = 20;
/** The outbox holds an id per kept entry; this is far more than a full store has. */
const OUTBOX_MAX_BYTES = 4 * 1024 * 1024;

const StoredSettingsSchema = z.strictObject({
  schemaVersion: z.literal(2),
  collect: z.boolean(),
  /** Crashes recorded up to this time were seen: the time of the newest crash entry when it was marked seen; null when none was. */
  crashSeenAt: EpochMsSchema.nullable(),
  sharing: SharingStateSchema,
  /** Set while the answer is Share. */
  supportId: SupportIdSchema.nullable(),
  /** Automatic sends take entries recorded at or after this time; set with the support id. */
  sharingSince: EpochMsSchema.nullable(),
  /** How many support ids this home has made: after the second, entries from before may no longer be added. */
  idsMade: z.int().min(0),
  /** The ids of users who asked to delete what was sent, each until the receiver confirms it; one is dropped after 90 days, when the receiver has deleted the rows anyway. */
  pendingForget: z.array(z.strictObject({ id: SupportIdSchema, at: EpochMsSchema })).max(MAX_PENDING_FORGET),
  /** The secret that makes item and workflow codes; 32 random bytes in hex. It never leaves this computer. */
  codeSalt: z.string().regex(/^[0-9a-f]{64}$/),
  /** The desktop app's version the last time one talked to the engine. */
  lastAppVersion: VersionLabelSchema.nullable(),
});
type StoredSettings = z.output<typeof StoredSettingsSchema>;

/** Settings of schema version 1, upgraded when read: they held an install id that is dropped. */
const StoredSettingsV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  collect: z.boolean(),
  installId: InstallIdSchema,
  crashSeenAt: EpochMsSchema.nullable(),
});

const OutboxSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sent: z.record(DiagnosticIdSchema, EpochMsSchema),
  refused: z.record(DiagnosticIdSchema, z.strictObject({ count: z.int().min(1).max(MAX_SEND_REFUSALS), at: EpochMsSchema })),
});

const newSalt = (): string => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Settings of a home that never answered the question. */
function freshSettings(collect: boolean): StoredSettings {
  return {
    schemaVersion: 2,
    collect,
    crashSeenAt: null,
    sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 },
    supportId: null,
    sharingSince: null,
    idsMade: 0,
    pendingForget: [],
    codeSalt: newSalt(),
    lastAppVersion: null,
  };
}

export interface DiagnosticsStoreOptions {
  /** The diagnostics folder, `<home>/diagnostics`; made 0700 when missing. */
  readonly dir: string;
  readonly engineVersion: string;
  readonly machine: MachineFacts;
  /** What to clean from stacks now: asked on every write and every list, so new repos count at once. */
  readonly redaction: () => RedactionContext;
  readonly clock?: Clock;
  /** Called when the settings or the waiting crash change. */
  readonly onChange?: () => void;
  /** Called when entries are recorded or deleted. */
  readonly onEntries?: () => void;
  readonly log?: (message: string) => void;
  /** Size cap of the entries, counted in bytes of the body that sends them all. Default MAX_DIAGNOSTICS_BYTES (2 MB). */
  readonly maxBytes?: number;
  /** Entries older than this are dropped. Default 30 days. */
  readonly maxAgeMs?: number;
}

export type DiagnosticsFilter = {
  readonly types?: readonly DiagnosticType[];
  readonly since?: number;
  readonly until?: number;
  readonly limit?: number;
  /** Only entries no send took, and none refused `MAX_SEND_REFUSALS` times. */
  readonly unsent?: true;
};

export type DeleteTarget = { readonly ids: readonly DiagnosticId[] } | { readonly all: true };

/** What `diagnostics_settings` may change; see the command's comment. */
export interface SettingsChange {
  readonly collect?: boolean;
  readonly crashSeen?: true;
  readonly sharing?: "share" | "dont_share";
  readonly forget?: true;
  readonly asked?: true;
  readonly resetSupportId?: true;
  readonly includeEarlier?: true;
  /** The receiver confirmed the delete of this id. */
  readonly forgetDone?: string;
}

type Body =
  | { type: "error"; source: DiagnosticSource; where: ErrorWhere; name: string; code?: string; fingerprint: string; stack: string }
  | { type: "warning"; source: DiagnosticSource; code: WarningCode }
  | { type: "usage"; day: string; counts: { action: UsageAction; count: number }[] }
  | { type: "crash"; source: DiagnosticSource; kind: CrashKind }
  | ({ type: "session_start" } & SessionStartFields)
  | ({ type: "agent_call" } & AgentCallFields)
  | ({ type: "item_outcome" } & ItemOutcomeFields);

interface Kept {
  readonly entry: DiagnosticEntry;
  /** What the entry adds to the body that sends every entry; the size cap counts this. */
  readonly bytes: number;
}

interface Outbox {
  /** Entry id to the time a send took it. */
  readonly sent: Map<string, number>;
  /** Entry id to how often a whole batch with it was refused, and when last. */
  readonly refused: Map<string, { count: number; at: number }>;
}

export class DiagnosticsStore {
  /** The last engine did not stop cleanly; recorded as a crash when collecting is on. */
  readonly crashedLastTime: boolean;
  /** No settings file existed: this home never ran Tokama's diagnostics before. */
  readonly firstUse: boolean;
  /** The app version the last session ended with; null when none talked to an engine. Read at open. */
  readonly previousAppVersion: string | null;
  private session: SessionId;
  private readonly options: DiagnosticsStoreOptions;
  private readonly clock: Clock;
  private readonly log: (message: string) => void;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private settingsValue: StoredSettings;
  private kept: Kept[];
  private bytes: number;
  private readonly outbox: Outbox;
  /** False while the settings file did not load: nothing writes it until the user changes a setting. */
  private settingsLoaded = true;
  private appVersion: string | null = null;
  private clis: DiagnosticCli[] = [];
  /** Usage counts not written yet, per UTC day. */
  private readonly pending = new Map<string, Map<UsageAction, number>>();
  /** After close() nothing is written: the home lock may be another engine's by then. */
  private closed = false;

  private constructor(options: DiagnosticsStoreOptions, settings: StoredSettings, kept: Kept[], outbox: Outbox, crashed: boolean, firstUse: boolean) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.log = options.log ?? (() => {});
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
    this.settingsValue = settings;
    this.kept = kept;
    this.bytes = kept.reduce((sum, item) => sum + item.bytes, 0);
    this.outbox = outbox;
    this.crashedLastTime = crashed;
    this.firstUse = firstUse;
    this.previousAppVersion = settings.lastAppVersion;
    this.session = newSessionId(this.clock);
  }

  /** The id of this engine run; a new one when sharing starts again or the support id is reset. */
  get sessionId(): SessionId {
    return this.session;
  }

  /**
   * Opens the folder: loads the settings (made on first use) and the entries (lines that do not
   * parse are dropped), prunes, finds a crash marker and sets a new one. A crash is recorded when
   * collecting is on.
   */
  static async open(options: DiagnosticsStoreOptions): Promise<DiagnosticsStore> {
    const clock = options.clock ?? systemClock;
    const log = options.log ?? (() => {});
    const { dir } = options;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      log(`cannot create the diagnostics folder: ${String(error)}`);
    }

    const read = await readJsonFile(join(dir, SETTINGS_FILE), { maxBytes: 4096 });
    const parsed = read.ok ? StoredSettingsSchema.safeParse(read.value) : undefined;
    const firstUse = !read.ok && read.error.reason === "not_found";
    // A settings file of version 1 is upgraded: its choices stay, its install id is dropped, and
    // nothing is shared until the question is answered.
    const v1 = read.ok && !parsed?.success ? StoredSettingsV1Schema.safeParse(read.value) : undefined;
    // A settings file that is there but does not load (another version wrote it, or it is
    // damaged) fails closed: nothing is collected, and the file is left as it is for the user.
    if (!firstUse && !parsed?.success && !v1?.success) log("the diagnostics settings do not load; collecting is off until they are set again");
    const settings: StoredSettings = parsed?.success
      ? parsed.data
      : v1?.success
        ? // Entries of the install-id period are not for any support id to take later.
          { ...freshSettings(v1.data.collect), crashSeenAt: v1.data.crashSeenAt, idsMade: 2 }
        : // A file that did not load may have held earlier ids: no entry may be added under a new one.
          { ...freshSettings(firstUse), idsMade: firstUse ? 0 : 2 };

    const kept: Kept[] = [];
    let dropped = false;
    const text = await readTextFile(join(dir, ENTRIES_FILE), { maxBytes: 2 * (options.maxBytes ?? MAX_BYTES) });
    if (text.ok) {
      for (const line of text.value.split("\n")) {
        if (line === "") continue;
        // An entry of version 1 is converted, and the file is rewritten so no install id stays in it.
        const entry = parseLine(line, options.redaction());
        if (entry === undefined) dropped = true;
        else {
          if (entry.converted) dropped = true;
          kept.push({ entry: entry.entry, bytes: entryBodyBytes(entry.entry) });
        }
      }
    } else if (text.error.reason !== "not_found") {
      log(`diagnostics entries are not loaded (${text.error.reason}); starting a new file`);
      dropped = true;
    }
    const outbox = await readOutbox(join(dir, OUTBOX_FILE));

    const marker = join(dir, RUNNING_FILE);
    const crashed = exists(marker);
    // The desktop app may have killed the last engine on purpose (a replace, an update); that note is
    // taken whether or not there was a marker, so a stale one never waits for a later crash.
    const killedByApp = await takeStoppedByApp(dir, await runningPid(marker), clock.now());
    const store = new DiagnosticsStore(options, settings, kept, outbox, crashed && !killedByApp, firstUse);
    store.settingsLoaded = firstUse || parsed?.success === true || v1?.success === true;
    if (firstUse || v1?.success) store.saveSettings();
    const pruned = store.prune();
    if (dropped || !pruned) store.rewrite();
    const written = replaceTextSync(marker, `${process.pid}\n`);
    if (!written.ok) log(`cannot write the diagnostics marker: ${written.error.message}`);
    if (crashed && !killedByApp) store.crash("engine", "unclean_exit");
    return store;
  }

  /** The desktop app's version, from its reports; new entries carry it. */
  setAppVersion(version: string): void {
    if (!VersionLabelSchema.safeParse(version).success) return;
    this.appVersion = version;
    // A settings file that did not load is left as it is until the user changes a setting.
    if (this.settingsValue.lastAppVersion !== version && !this.closed && this.settingsLoaded) {
      this.settingsValue = { ...this.settingsValue, lastAppVersion: version };
      this.saveSettings();
    }
  }

  /** The AI CLIs found on this machine; a version that does not fit becomes null. */
  setClis(clis: readonly { cliId: string; version?: string | undefined }[]): void {
    this.clis = clis.flatMap((cli) => {
      const parsed = DiagnosticCliSchema.safeParse({ cliId: cli.cliId, version: VersionLabelSchema.safeParse(cli.version).success ? cli.version : null });
      return parsed.success ? [parsed.data] : [];
    });
  }

  /** The version an AI CLI printed, as `setClis` last saw it; null when it is not known. */
  cliVersion(cliId: string): string | null {
    return this.clis.find((cli) => cli.cliId === cliId)?.version ?? null;
  }

  /** Records anything thrown, cleaned. */
  error(source: DiagnosticSource, where: ErrorWhere, thrown: unknown): void {
    try {
      const { name, stack, code } = describeThrown(thrown);
      this.recordError(source, where, name, stack, code);
    } catch (error) {
      this.log(`cannot record a diagnostic: ${String(error)}`);
    }
  }

  warning(source: DiagnosticSource, code: WarningCode): void {
    this.record({ type: "warning", source, code });
  }

  crash(source: DiagnosticSource, kind: CrashKind): void {
    this.record({ type: "crash", source, kind });
  }

  /** Records the start of this engine run. */
  sessionStart(fields: SessionStartFields): void {
    this.record({ type: "session_start", ...fields });
  }

  /** Records an agent call that ended. The fields are checked against the schema; one that does not fit is dropped. */
  agentCall(fields: AgentCallFields): void {
    this.record({ type: "agent_call", ...fields });
  }

  /** Records an item that ended. */
  itemOutcome(fields: ItemOutcomeFields): void {
    this.record({ type: "item_outcome", ...fields });
  }

  /** The code of an item for events: 16 hex that join its events, made with this install's secret salt. */
  itemCode(itemId: string): string {
    return this.code("item", itemId);
  }

  /** The code of a user's workflow (its `<repo>/<id>` ref) for events. */
  workflowCode(ref: string): string {
    return this.code("workflow", ref);
  }

  private code(kind: "item" | "workflow", value: string): string {
    return hmacSha256Hex(Buffer.from(this.settingsValue.codeSalt, "hex"), `${kind}:${value}`, 16);
  }

  /** Adds one to today's count of `action`. Counts are written by flushUsage. */
  count(action: UsageAction): void {
    if (!this.settingsValue.collect) return;
    const today = utcDay(this.clock.now());
    // A new day: the counts of the days before are complete.
    if ([...this.pending.keys()].some((day) => day !== today)) this.flushUsage();
    const counts = this.pending.get(today) ?? new Map<UsageAction, number>();
    counts.set(action, (counts.get(action) ?? 0) + 1);
    this.pending.set(today, counts);
  }

  /** Writes the pending usage counts, one entry per day. */
  flushUsage(): void {
    for (const [day, counts] of this.pending) {
      this.record({ type: "usage", day, counts: [...counts].map(([action, count]) => ({ action, count: Math.min(count, 1_000_000) })) });
    }
    this.pending.clear();
  }

  /** A client's report: its stack is cleaned like the engine's own errors. */
  report(report: DiagnosticReport, appVersion?: string): void {
    if (appVersion !== undefined) this.setAppVersion(appVersion);
    switch (report.type) {
      case "error":
        return this.recordReported(report.source, report.where, report.stack);
      case "warning":
        return this.warning(report.source, report.code);
      case "usage":
        return report.action === "app_start" ? undefined : this.count(report.action);
      case "crash":
        return this.crash(report.source, report.kind);
    }
  }

  /** Newest first. Stacks are cleaned again with what is known now, e.g. a repo added since. */
  list(filter: DiagnosticsFilter = {}): DiagnosticsList {
    const limit = Math.min(filter.limit ?? MAX_LISTED_DIAGNOSTICS, MAX_LISTED_DIAGNOSTICS);
    const context = this.options.redaction();
    const { sharingSince } = this.settingsValue;
    // Newest first; entries of the same millisecond, last written first.
    const matching = this.kept
      .map((item, index) => ({ entry: item.entry, index }))
      .filter(
        ({ entry }) =>
          (filter.types === undefined || filter.types.includes(entry.type)) &&
          (filter.since === undefined || entry.at >= filter.since) &&
          (filter.until === undefined || entry.at <= filter.until) &&
          // Unsent means what a send may take: not marked, and not from before the sharing period
          // began (`>`: an entry of the millisecond a new id was made belongs to the old period).
          (filter.unsent !== true || (this.markOf(entry.id) === undefined && (sharingSince === null || entry.at > sharingSince))),
      )
      .sort((a, b) => b.entry.at - a.entry.at || b.index - a.index)
      .map(({ entry }) => entry);
    const entries = matching.slice(0, limit).map((entry) => (entry.type === "error" ? { ...entry, name: safeName(entry.name, context), stack: cleanStack(entry.stack, context) } : entry));
    const marks: Record<string, EntryMark> = {};
    for (const entry of entries) {
      const mark = this.markOf(entry.id);
      if (mark !== undefined) marks[entry.id] = mark;
    }
    return { entries, truncated: matching.length > limit, marks, machine: this.options.machine, clis: this.clis };
  }

  /** Takes entries as sent, or counts a refusal of the whole batch they were in; at `MAX_SEND_REFUSALS` an entry is "not sent". Returns how many entries it marked; unknown ids and entries already sent are ignored. */
  markSent(ids: readonly DiagnosticId[], result: "sent" | "refused"): number {
    if (this.closed) return 0;
    const known = new Set<string>(this.kept.map((item) => item.entry.id));
    const now = this.clock.now();
    let marked = 0;
    for (const id of new Set<string>(ids)) {
      if (!known.has(id) || this.outbox.sent.has(id)) continue;
      if (result === "sent") {
        this.outbox.sent.set(id, now);
        this.outbox.refused.delete(id);
      } else {
        this.outbox.refused.set(id, { count: Math.min((this.outbox.refused.get(id)?.count ?? 0) + 1, MAX_SEND_REFUSALS), at: now });
      }
      marked++;
    }
    if (marked > 0) {
      this.saveOutbox();
      this.options.onEntries?.();
    }
    return marked;
  }

  private markOf(id: string): EntryMark | undefined {
    const sent = this.outbox.sent.get(id);
    if (sent !== undefined) return { state: "sent", at: sent };
    const refused = this.outbox.refused.get(id);
    return refused !== undefined && refused.count >= MAX_SEND_REFUSALS ? { state: "not_sent", at: refused.at } : undefined;
  }

  /** Deletes by ids, or every entry; returns how many went. */
  delete(target: DeleteTarget): number {
    if (this.closed) return 0;
    const before = this.kept.length;
    if ("all" in target) {
      // Counts not yet written go too: they belong to what the user deleted.
      this.pending.clear();
      this.kept = [];
    } else {
      const ids = new Set<string>(target.ids);
      this.kept = this.kept.filter((item) => !ids.has(item.entry.id));
    }
    const deleted = before - this.kept.length;
    if (deleted > 0) {
      this.bytes = this.kept.reduce((sum, item) => sum + item.bytes, 0);
      this.rewrite();
      this.options.onChange?.();
      this.options.onEntries?.();
    }
    return deleted;
  }

  /** Drops each forget request older than the receiver keeps rows: it has deleted them by itself. */
  private expireForget(): void {
    const now = this.clock.now();
    const pending = this.settingsValue.pendingForget.filter((request) => now - request.at <= FORGET_MAX_AGE_MS);
    if (pending.length === this.settingsValue.pendingForget.length) return;
    this.settingsValue = { ...this.settingsValue, pendingForget: pending };
    if (!this.closed && this.settingsLoaded) this.saveSettings();
  }

  settings(): DiagnosticsSettings {
    this.expireForget();
    const { collect, crashSeenAt, sharing, supportId, sharingSince, pendingForget } = this.settingsValue;
    const crashWaiting = collect && this.kept.some((item) => item.entry.type === "crash" && (crashSeenAt === null || item.entry.at > crashSeenAt));
    const canIncludeEarlier = supportId !== null && this.settingsValue.idsMade <= 1 && sharingSince !== 0;
    return { collect, crashWaiting, sharing, supportId, sharingSince, canIncludeEarlier, pendingForget: pendingForget.map((request) => request.id) };
  }

  updateSettings(change: SettingsChange): DiagnosticsSettings {
    if (this.closed) return this.settings();
    this.expireForget();
    const now = this.clock.now();
    const was = this.settingsValue;
    const next: StoredSettings = { ...was };
    // A new sharing period: a new id, secret salt and session, and a start time, so entries of
    // an earlier period never go out under this id.
    let renewed = false;
    const renew = () => {
      next.supportId = newSupportId() as StoredSettings["supportId"];
      next.sharingSince = now;
      next.codeSalt = newSalt();
      next.idsMade = was.idsMade + 1;
      this.session = newSessionId(this.clock);
      renewed = true;
    };
    if (change.collect !== undefined) next.collect = change.collect;
    if (change.crashSeen === true) next.crashSeenAt = this.newestCrashAt() ?? next.crashSeenAt;
    if (change.asked === true) next.sharing = { ...next.sharing, asked: Math.min(next.sharing.asked + 1, 2) };
    if (change.sharing === "share") {
      // Agreeing again to a longer list keeps the id: it is the same sharing period.
      const sameId = was.sharing.answer === "share" && was.supportId !== null;
      next.sharing = { answer: "share", listVersion: SHARING_LIST_VERSION, answeredAt: now, asked: 0 };
      if (!sameId) renew();
    } else if (change.sharing === "dont_share") {
      next.sharing = { answer: "dont_share", listVersion: null, answeredAt: now, asked: 0 };
      // The id of a user who also wants what was sent deleted waits until the receiver confirms.
      if (change.forget === true && was.supportId !== null) next.pendingForget = [...was.pendingForget, { id: was.supportId, at: now }].slice(-MAX_PENDING_FORGET);
      next.supportId = null;
      next.sharingSince = null;
      // The id is gone, so the salt and the session go too: a later manual send must not carry
      // codes the receiver holds next to the old id. No new id is made.
      if (was.supportId !== null) {
        next.codeSalt = newSalt();
        this.session = newSessionId(this.clock);
        renewed = true;
      }
    }
    // Collecting cannot be off while the answer is Share: the page says it is on and offers no switch.
    if (next.sharing.answer === "share" && (change.collect === false || change.sharing === "share")) next.collect = true;
    if (change.resetSupportId === true && next.supportId !== null && !renewed) renew();
    // Entries from before the answer may be added only while no second id exists to link them to.
    if (change.includeEarlier === true && next.supportId !== null && next.idsMade <= 1) next.sharingSince = 0;
    if (change.forgetDone !== undefined) next.pendingForget = next.pendingForget.filter((request) => request.id !== change.forgetDone);
    // Off means nothing more is written, counts not yet written included; a new id starts fresh
    // too, so no count from before it is written under it.
    if (!next.collect || renewed) this.pending.clear();
    this.settingsValue = next;
    // A choice made on purpose replaces a file that did not load.
    this.settingsLoaded = true;
    this.saveSettings();
    this.options.onChange?.();
    return this.settings();
  }

  /** The time of the newest crash entry still kept; undefined when there is none. */
  private newestCrashAt(): number | undefined {
    let newest: number | undefined;
    for (const { entry } of this.kept) if (entry.type === "crash" && (newest === undefined || entry.at > newest)) newest = entry.at;
    return newest;
  }

  /** On a clean stop: writes the pending counts and removes the crash marker. */
  close(): void {
    if (this.closed) return;
    this.flushUsage();
    this.closed = true;
    try {
      unlinkSync(join(this.options.dir, RUNNING_FILE));
    } catch {
      // Already gone.
    }
  }

  /** Drops old entries; returns false when the file must be rewritten. */
  prune(): boolean {
    const now = this.clock.now();
    const before = this.kept.length;
    this.kept = this.kept.filter((item) => item.entry.at >= now - this.maxAgeMs);
    let bytes = this.kept.reduce((sum, item) => sum + item.bytes, 0);
    if (bytes + BODY_OVERHEAD_BYTES > this.maxBytes) {
      // Down to 80% so a full file is not rewritten on every write. Entries a send took go first,
      // oldest first; then the oldest of the rest.
      this.kept.sort((a, b) => a.entry.at - b.entry.at);
      const dropped = new Set<Kept>();
      for (const sentOnly of [true, false]) {
        for (const item of this.kept) {
          if (bytes <= this.maxBytes * 0.8) break;
          if (dropped.has(item) || (sentOnly && this.markOf(item.entry.id) === undefined)) continue;
          dropped.add(item);
          bytes -= item.bytes;
        }
      }
      this.kept = this.kept.filter((item) => !dropped.has(item));
    }
    this.bytes = bytes;
    return this.kept.length === before;
  }

  private recordError(source: DiagnosticSource, where: ErrorWhere, rawName: string, rawStack: string, code?: string): void {
    const context = this.options.redaction();
    const stack = cleanStack(rawStack, context);
    // A thrower picks the name. Only an error class name the redactor leaves alone is kept.
    const name = safeName(rawName, context);
    this.record({ type: "error", source, where, name, ...(code !== undefined && { code }), fingerprint: fingerprint(name, stack), stack });
  }

  private recordReported(source: ClientSource, where: ErrorWhere, stack: string): void {
    this.recordError(source, where, nameOfStack(stack), stack, codeOfStack(stack));
  }

  private record(body: Body): void {
    if (!this.settingsValue.collect || this.closed) return;
    try {
      const { sharingSince } = this.settingsValue;
      // The start of a session recorded the moment a new id was made still belongs to that id: the unsent list takes entries after `sharingSince`, not at it.
      const now = body.type === "session_start" && sharingSince !== null && this.clock.now() <= sharingSince ? sharingSince + 1 : this.clock.now();
      const candidate = {
        schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
        id: newId("diag", now),
        at: now,
        sessionId: this.sessionId,
        appVersion: this.appVersion,
        engineVersion: this.options.engineVersion,
        ...body,
      };
      const parsed = DiagnosticEntrySchema.safeParse(candidate);
      if (!parsed.success) {
        this.log(`dropped a diagnostic that does not fit its schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
        return;
      }
      const line = `${JSON.stringify(parsed.data)}\n`;
      const written = appendTextSync(join(this.options.dir, ENTRIES_FILE), line);
      if (!written.ok) {
        this.log(`cannot write a diagnostic: ${written.error.message}`);
        return;
      }
      const bytes = entryBodyBytes(parsed.data);
      this.kept.push({ entry: parsed.data, bytes });
      this.bytes += bytes;
      if (this.bytes + BODY_OVERHEAD_BYTES > this.maxBytes || (this.kept[0] !== undefined && this.kept[0].entry.at < now - this.maxAgeMs)) {
        if (!this.prune()) this.rewrite();
      }
      this.options.onEntries?.();
      if (body.type === "crash") this.options.onChange?.();
    } catch (error) {
      this.log(`cannot record a diagnostic: ${String(error)}`);
    }
  }

  private rewrite(): void {
    const text = this.kept.map((item) => `${JSON.stringify(item.entry)}\n`).join("");
    const written = replaceTextSync(join(this.options.dir, ENTRIES_FILE), text);
    if (!written.ok) this.log(`cannot rewrite the diagnostics file: ${written.error.message}`);
    // The outbox keeps the marks of kept entries only.
    const keptIds = new Set<string>(this.kept.map((item) => item.entry.id));
    let changed = false;
    for (const map of [this.outbox.sent, this.outbox.refused] as Map<string, unknown>[]) {
      for (const id of map.keys()) if (!keptIds.has(id)) changed = map.delete(id) || changed;
    }
    if (changed) this.saveOutbox();
  }

  private saveOutbox(): void {
    const outbox = { schemaVersion: 1, sent: Object.fromEntries(this.outbox.sent), refused: Object.fromEntries(this.outbox.refused) };
    const written = replaceTextSync(join(this.options.dir, OUTBOX_FILE), `${JSON.stringify(outbox)}\n`);
    if (!written.ok) this.log(`cannot save the diagnostics outbox: ${written.error.message}`);
  }

  private saveSettings(): void {
    const written = replaceTextSync(join(this.options.dir, SETTINGS_FILE), `${JSON.stringify(this.settingsValue)}\n`);
    if (!written.ok) this.log(`cannot save the diagnostics settings: ${written.error.message}`);
  }
}

/** The name if it is an error class name the redactor leaves alone; otherwise `Error`. */
function safeName(name: string, context: RedactionContext): string {
  return ERROR_CLASS.test(name) && redactText(name, context) === name ? name : "Error";
}

/** An entry of this schema version, or an older one made current (`converted`); undefined when the line is neither. */
function parseLine(line: string, context: RedactionContext): { entry: DiagnosticEntry; converted: boolean } | undefined {
  const json = parseJsonLine(line);
  if (!json.ok) return undefined;
  const parsed = DiagnosticEntrySchema.safeParse(json.value);
  if (parsed.success) return { entry: parsed.data, converted: false };
  const old = fromV1(json.value);
  if (old === undefined) return undefined;
  // A stack of version 1 may still hold the error's message: only the name and the frames stay.
  return { entry: old.type === "error" ? { ...old, stack: cleanStack(old.stack, context) } : old, converted: true };
}

/** The outbox as saved; an empty one when there is none or it does not load (entries are then sent again, and the receiver ignores copies). */
async function readOutbox(path: string): Promise<Outbox> {
  const read = await readJsonFile(path, { maxBytes: OUTBOX_MAX_BYTES });
  const parsed = read.ok ? OutboxSchema.safeParse(read.value) : undefined;
  return parsed?.success
    ? { sent: new Map(Object.entries(parsed.data.sent)), refused: new Map(Object.entries(parsed.data.refused)) }
    : { sent: new Map(), refused: new Map() };
}

function newSessionId(clock: Clock): SessionId {
  return SessionIdSchema.parse(newId("session", clock.now()));
}

/** The pid the running marker holds, when it holds one. */
async function runningPid(marker: string): Promise<number | undefined> {
  const text = await readTextFile(marker, { maxBytes: 64 });
  const pid = text.ok ? Number(text.value.trim()) : Number.NaN;
  return Number.isInteger(pid) ? pid : undefined;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The UTC day of an epoch time, `YYYY-MM-DD`. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
