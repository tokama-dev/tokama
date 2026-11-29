// The usage database in `<home>/tokama.db`, SQLite through Node's built-in node:sqlite. It holds
// only what the item logs do not: plan samples (the windows an AI CLI reported on request, the
// CLI's data, read again when lost) and Claude Code's usage from its session logs (`claude_local_*`:
// numbers per message and where each log was read up to, never text or paths; rebuilt by reading
// the logs again). Only the engine writes it. A database of another schema version is recreated;
// versions 3 to 5 only drop the tables that are no longer used and keep the rest.
// Extension loading stays off (the default).
import { closeSync, constants, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type AiCliId, keepPast, type LocalUsageMessage, localDate, type PastWindow, type PlanReading, PlanReadingSchema, readPast, type TokenUsage } from "@tokama/core";

export const INDEX_SCHEMA_VERSION = 6;

/** The tables no longer used, dropped from a database of version 3 to 5. */
const UNUSED_TABLES = ["items", "usage_calls", "claude_local_projects"];

// The unused tables stay in this list so a database of an older version loses them too.
const TABLES = [...UNUSED_TABLES, "plan_samples", "claude_local_messages", "claude_local_files"];

/** One message's usage from Claude Code's logs. */
export type LocalMessage = LocalUsageMessage;

// `day` and `project` of a message are written and never read: a database of version 3 to 5 keeps
// this table, with both columns required, so a new row must still fill them.
const CREATE = `
  CREATE TABLE plan_samples (
    cli_id TEXT PRIMARY KEY,
    as_of INTEGER NOT NULL,
    record TEXT NOT NULL
  ) STRICT;
  CREATE TABLE claude_local_messages (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    project TEXT NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX claude_local_messages_at ON claude_local_messages (at);
  CREATE TABLE claude_local_files (
    file_key TEXT PRIMARY KEY,
    ino INTEGER NOT NULL,
    offset INTEGER NOT NULL
  ) STRICT;
`;

export class ItemIndex {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly log: (message: string) => void,
  ) {}

  /** `log` hears of stored records that cannot be read. */
  static open(file: string, log: (message: string) => void = () => {}): ItemIndex {
    // Created 0600 before SQLite opens it; SQLite gives its -wal and -shm files the same mode.
    closeSync(openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600));
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version >= 3 && version <= 5) {
        // Only the tables no longer used go; the plan samples and Claude Code usage stay.
        db.exec("BEGIN");
        for (const table of UNUSED_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
        db.exec(`PRAGMA user_version = ${INDEX_SCHEMA_VERSION}`);
        db.exec("COMMIT");
      } else if (version !== INDEX_SCHEMA_VERSION) {
        db.exec("BEGIN");
        for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
        db.exec(CREATE);
        db.exec(`PRAGMA user_version = ${INDEX_SCHEMA_VERSION}`);
        db.exec("COMMIT");
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return new ItemIndex(db, log);
  }

  /** Where the last read of a Claude Code log ended. */
  localMark(fileKey: string): { ino: number; offset: number } | undefined {
    return this.db.prepare("SELECT ino, offset FROM claude_local_files WHERE file_key = ?").get(fileKey) as { ino: number; offset: number } | undefined;
  }

  /**
   * Stores what one read of a Claude Code log found, and where it ended, in one transaction. A
   * message seen before keeps one row: a later copy of it (the same message streamed further)
   * raises each count to the larger value, so a log read twice counts once.
   */
  saveLocalFile(fileKey: string, mark: { ino: number; offset: number }, messages: readonly LocalMessage[]): void {
    this.transaction(() => {
      const upsert = this.db.prepare(
        `INSERT INTO claude_local_messages (key, at, day, model, project, input, output, cache_read, cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET input = max(input, excluded.input), output = max(output, excluded.output),
           cache_read = max(cache_read, excluded.cache_read), cache_write = max(cache_write, excluded.cache_write)`,
      );
      for (const m of messages) upsert.run(m.key, m.at, localDate(m.at), m.model, m.project, m.tokens.input, m.tokens.output, m.tokens.cacheRead, m.tokens.cacheWrite);
      this.db.prepare("INSERT INTO claude_local_files (file_key, ino, offset) VALUES (?, ?, ?) ON CONFLICT (file_key) DO UPDATE SET ino = excluded.ino, offset = excluded.offset").run(fileKey, mark.ino, mark.offset);
    });
  }

  /** Forgets the marks of logs that are gone, and messages older than `before`. */
  pruneLocal(fileKeys: readonly string[] | undefined, before: number): void {
    this.transaction(() => {
      if (fileKeys !== undefined) {
        const keep = new Set(fileKeys);
        const drop = this.db.prepare("DELETE FROM claude_local_files WHERE file_key = ?");
        for (const { file_key } of this.db.prepare("SELECT file_key FROM claude_local_files").all() as { file_key: string }[]) if (!keep.has(file_key)) drop.run(file_key);
      }
      this.db.prepare("DELETE FROM claude_local_messages WHERE at < ?").run(before);
    });
  }

  /** The time of the oldest message kept from the logs: Claude Code's calls before it are not in them. */
  localCoveredFrom(): number | undefined {
    const row = this.db.prepare("SELECT min(at) AS at FROM claude_local_messages").get() as { at: number | null };
    return row.at ?? undefined;
  }

  /** Claude Code's tokens per model between two times, from its logs. */
  localTotals(from: number, to: number): { model: string; tokens: TokenUsage }[] {
    const rows = this.db
      .prepare(
        `SELECT model, sum(input) AS input, sum(output) AS output, sum(cache_read) AS cache_read, sum(cache_write) AS cache_write
         FROM claude_local_messages WHERE at >= ? AND at <= ? GROUP BY model ORDER BY model`,
      )
      .all(from, to) as unknown as { model: string; input: number; output: number; cache_read: number; cache_write: number }[];
    return rows.map((row) => ({ model: row.model, tokens: { input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write } }));
  }

  /**
   * One plan sample's record: the last reading, and the weekly windows that ended, kept beside it.
   * A record that cannot be read is the same as none.
   */
  private planRecord(cliId: AiCliId): Record<string, unknown> | undefined {
    const row = this.db.prepare("SELECT record FROM plan_samples WHERE cli_id = ?").get(cliId) as { record: string } | undefined;
    if (row === undefined) return undefined;
    try {
      const record: unknown = JSON.parse(row.record);
      return typeof record === "object" && record !== null && !Array.isArray(record) ? (record as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The last plan windows the AI CLI reported on request. */
  planSample(cliId: AiCliId): PlanReading | undefined {
    const record = this.planRecord(cliId);
    // A record that holds only the past windows has no reading.
    if (record === undefined || !Array.isArray(record["windows"])) return undefined;
    const parsed = PlanReadingSchema.safeParse(record);
    if (!parsed.success) {
      this.log(`the stored plan sample of ${cliId} is damaged (${parsed.error.issues[0]?.message ?? "invalid"}); ignoring it`);
      return undefined;
    }
    return parsed.data;
  }

  savePlanSample(cliId: AiCliId, reading: PlanReading): void {
    const history = this.planRecord(cliId)?.["history"];
    this.db
      .prepare("INSERT INTO plan_samples (cli_id, as_of, record) VALUES (?, ?, ?) ON CONFLICT (cli_id) DO UPDATE SET as_of = excluded.as_of, record = excluded.record")
      .run(cliId, reading.asOf, JSON.stringify({ ...reading, ...(history !== undefined && { history }) }));
  }

  /** The weekly windows of the AI CLI that ended, oldest first. A damaged record gives none. */
  planHistory(cliId: AiCliId): PastWindow[] {
    return readPast(this.planRecord(cliId)?.["history"]);
  }

  /** Keeps the weekly windows that ended beside the plan sample, whatever the sample says next. */
  savePlanHistory(cliId: AiCliId, history: readonly PastWindow[]): void {
    const record = this.planRecord(cliId) ?? {};
    const asOf = typeof record["asOf"] === "number" ? record["asOf"] : 0;
    this.db
      .prepare("INSERT INTO plan_samples (cli_id, as_of, record) VALUES (?, ?, ?) ON CONFLICT (cli_id) DO UPDATE SET as_of = excluded.as_of, record = excluded.record")
      .run(cliId, asOf, JSON.stringify({ ...record, history: keepPast(history) }));
  }

  close(): void {
    this.db.close();
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
