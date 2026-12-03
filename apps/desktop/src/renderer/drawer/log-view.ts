// What the Log tab shows, as plain functions: the rows of a step's log lines (a command and how it
// ended, a file, the agent's words, Tokama's own events), the counts of what ran, and the words
// of the bar and the foot. Every text is a string for React to draw as text, never as markup.
import type { LogLine, LogLineRef, Ran } from "@tokama/core";
import { formatDuration } from "../format/duration.js";
import { clock, clockSeconds } from "../format/time.js";
import { markOf } from "../ui/status.js";
import type { TermTone } from "../ui/TermLog.js";

/** The most lines of one attempt the tab keeps; older ones are left out of the window. */
export const KEEP_LINES = 1000;

/** The lines of a run's output shown before "N more lines". */
export const FOLDED_LINES = 3;

/** One attempt's lines as the tab holds them. */
export interface AttemptLines {
  readonly attempt: number;
  readonly lines: readonly LogLine[];
  /** The highest line number the engine saved when this was read. */
  readonly last: number;
  /** When the attempt started, for the first line's time when it has no line. */
  readonly running: boolean;
}

export interface LogRow {
  readonly id: string;
  readonly tone: TermTone;
  readonly time: string;
  readonly word: string;
  readonly text: string;
  /** A run that has not ended: its time so far, in words. */
  readonly runningFor?: string;
  /** What a command's end says under its output: "exit 0 · 6.1 s", and how many lines are folded. */
  readonly end?: { readonly ok: boolean; readonly facts: string; readonly foldable: number; readonly line: number; readonly notKept: number };
  readonly ref?: LogLineRef;
  /** Lines of this attempt that are not in the window before this row; `first` when they are the attempt's first lines. */
  readonly gap?: { readonly attempt: number; readonly lines: number; readonly first: boolean };
}

const WORDS: Record<LogLine["kind"], string> = {
  say: "says",
  run: "$ run",
  run_end: "",
  read: "read",
  edit: "± edit",
  ask: "? asks",
  error: `${markOf("failed").symbol} error`,
  event: "tokama",
  other: "tool",
};

const TONES: Record<LogLine["kind"], TermTone> = {
  say: "say",
  run: "run",
  run_end: "out",
  read: "read",
  edit: "edit",
  ask: "ask",
  error: "error",
  event: "event",
  other: "read",
};

/** "6.1 s", "2 m 48 s": the time a command took. */
export const tookText = (ms: number): string => formatDuration(ms, "fine");

const linesOf = (text: string): string[] => (text === "" ? [] : text.split("\n"));

/** What a folded output shows: its first lines, or the 3 non-blank lines from the one that decided an error. */
function foldedLines(shown: readonly string[], decides: number | undefined): string[] {
  if (decides === undefined || decides >= shown.length) return shown.slice(0, FOLDED_LINES);
  return shown.slice(decides).filter((text) => text.trim() !== "").slice(0, FOLDED_LINES);
}

/** The words under a command's output: "exit 0 · 6.1 s". */
function endFacts(line: LogLine): string {
  // An error row with exit 0 is a command with several parts, one of which wrote an error line.
  const exit = line.exitCode === undefined ? undefined : line.exitCode === null ? "stopped" : line.kind === "error" && line.exitCode === 0 ? "exit 0, but a part of it wrote an error" : `exit ${line.exitCode}`;
  return [exit, line.durationMs === undefined ? undefined : tookText(line.durationMs)].filter((part): part is string => part !== undefined).join(" · ");
}

/**
 * The rows of a step: each attempt's lines in order, oldest attempt first. A command that has not
 * ended says how long it has run. `unfolded` holds the ids of the rows whose whole output is open.
 * An attempt whose first lines are not in the window starts with a gap row that says how many.
 */
export function rowsOf(attempts: readonly AttemptLines[], now: number, unfolded: ReadonlySet<string>): LogRow[] {
  return attempts.flatMap((entry) => {
    const ended = new Set(entry.lines.flatMap((line) => (line.of === undefined ? [] : [line.of])));
    const missing = (entry.lines[0]?.seq ?? 1) - 1;
    const rows: LogRow[] = missing > 0 ? [{ id: `${entry.attempt}:gap`, tone: "gap", time: "", word: "", text: "", gap: { attempt: entry.attempt, lines: missing, first: true } }] : [];
    for (const [index, line] of entry.lines.entries()) {
      const id = `${entry.attempt}:${line.seq}`;
      const previous = entry.lines[index - 1];
      // A line that goes on from the one before it (a jump in the numbers) says so with a gap too.
      if (previous !== undefined && line.seq > previous.seq + 1) rows.push({ id: `${id}:gap`, tone: "gap", time: "", word: "", text: "", gap: { attempt: entry.attempt, lines: line.seq - previous.seq - 1, first: false } });
      if (line.of !== undefined && (line.kind === "run_end" || line.kind === "error")) {
        const shown = linesOf(line.text);
        const open = unfolded.has(id);
        const folded = foldedLines(shown, line.decides);
        const foldable = shown.length - folded.length;
        const body = open ? shown : folded;
        const facts = endFacts(line);
        rows.push({
          id,
          tone: line.kind === "error" ? "error" : "out",
          time: "",
          word: line.kind === "error" ? WORDS.error : "",
          text: body.join("\n"),
          end: { ok: line.kind !== "error", facts, foldable: foldable + (line.more ?? 0), line: shown.length, notKept: open ? (line.more ?? 0) : 0 },
        });
        continue;
      }
      const running = line.kind === "run" && entry.running && !ended.has(line.seq);
      rows.push({
        id,
        tone: TONES[line.kind],
        time: clockSeconds(line.at),
        word: WORDS[line.kind],
        text: line.text,
        ...(running && { runningFor: formatDuration(Math.max(0, now - line.at), "fine") }),
        ...(line.ref !== undefined && { ref: line.ref }),
      });
    }
    return rows;
  });
}

export const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "21 commands · 5 files changed · 1 question · 2 errors"; a part with no count is left out;
 * undefined when nothing ran. Attempts that ended with no count (a restart ended them) are named
 * last, so the line never reads as the whole of what ran.
 */
export function ranText(ran: Ran, notCounted = 0): string | undefined {
  const parts = [
    ran.commands > 0 ? unit(ran.commands, "command") : undefined,
    ran.files > 0 ? `${unit(ran.files, "file")} changed` : undefined,
    ran.questions > 0 ? unit(ran.questions, "question") : undefined,
    ran.errors > 0 ? unit(ran.errors, "error") : undefined,
  ].filter((part): part is string => part !== undefined);
  if (parts.length === 0) return undefined;
  if (notCounted > 0) parts.push(`${unit(notCounted, "attempt")} not counted`);
  return parts.join(" · ");
}

/** A server's name as an item shows it: text, cut after 24 characters. */
const MAX_SERVER_CHARS = 24;
export const serverLabel = (name: string): string => {
  const chars = [...name];
  return chars.length > MAX_SERVER_CHARS ? `${chars.slice(0, MAX_SERVER_CHARS).join("")}…` : name;
};

/** The MCP servers the attempts called, in the order of their first call, each once. */
export const serversOf = (attempts: readonly { readonly servers?: readonly string[] | undefined }[]): string[] => [...new Set(attempts.flatMap((attempt) => attempt.servers ?? []))];

/** The most names the step row shows; the Log tab shows all of them. */
export const ROW_SERVERS = 3;

/** "used: sql, logs", or "used: sql, logs, mail +2 more" with a `limit`; undefined when no server was called. Names only, as text. */
export function usedText(servers: readonly string[], limit?: number): string | undefined {
  if (servers.length === 0) return undefined;
  const shown = limit === undefined ? servers : servers.slice(0, limit);
  const more = servers.length - shown.length;
  return `used: ${shown.map(serverLabel).join(", ")}${more > 0 ? ` +${more} more` : ""}`;
}

/** How many attempts ended with no count of what they ran (a restart ended them, or they ended before the log existed). */
export const notCountedOf = (attempts: readonly { readonly result?: unknown; readonly ran?: Ran | undefined }[]): number => attempts.filter((attempt) => attempt.result !== undefined && attempt.ran === undefined).length;

/** What the attempts ran, added up; undefined when none of them says (older records, or attempts still running). */
export function sumRan(attempts: readonly { readonly ran?: Ran | undefined }[]): Ran | undefined {
  const counted = attempts.flatMap((attempt) => (attempt.ran === undefined ? [] : [attempt.ran]));
  if (counted.length === 0) return undefined;
  return counted.reduce((sum, ran) => ({ commands: sum.commands + ran.commands, files: sum.files + ran.files, questions: sum.questions + ran.questions, errors: sum.errors + ran.errors }), { commands: 0, files: 0, questions: 0, errors: 0 });
}

/** "14:24 to 14:41" for the attempts of an ended step; undefined when they carry no times. */
export function spanText(attempts: readonly { readonly startedAt?: number | undefined; readonly endedAt?: number | undefined }[]): string | undefined {
  const start = attempts.find((attempt) => attempt.startedAt !== undefined)?.startedAt;
  const end = attempts.findLast((attempt) => attempt.endedAt !== undefined)?.endedAt;
  return start === undefined || end === undefined ? undefined : `${clock(start)} to ${clock(end)}`;
}

/** How long ago the last line came: "1 s ago", "3 m 02 s ago"; undefined with no line. */
export function agoText(last: LogLine | undefined, now: number): string | undefined {
  return last === undefined ? undefined : `${formatDuration(Math.max(0, now - last.at), "fine")} ago`;
}
