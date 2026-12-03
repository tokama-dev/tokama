// The live log of an attempt: one typed line for each thing that happened while it ran, saved as
// it happens. The text of a line is plain text that was cleaned of terminal control sequences
// before it was saved; a screen shows it as text and makes no link from it.
import { z } from "zod";
import { cutText } from "../text/index.js";
import { MAX_ATTEMPT_CHECKS, terminalText } from "./attempt-files.js";
import { EpochMsSchema } from "./ids.js";
import { FlagKindSchema } from "./item.js";

/** The longest text of one line. */
export const MAX_LINE_CHARS = 2000;
/** The most lines one query answers with. */
export const MAX_LINES_PAGE = 400;
/** The most lines saved for one attempt; the last line says that the rest was left out. */
export const MAX_ATTEMPT_LINES = 20_000;
/** How much of a command's output a `run_end` line carries; `more` counts the lines left out. */
export const MAX_OUTPUT_LINES = 20;

/**
 * `say` the agent's words, `run` a command it started and `run_end` how it ended (`of` is the
 * `seq` of the run), `read` a file or a search, `edit` a file it changed, `ask` a question to
 * the engineer, `error` a failed command or check, `event` what Tokama did, `other` any other
 * tool call.
 */
export const LogLineKindSchema = z.enum(["say", "run", "run_end", "read", "edit", "ask", "error", "event", "other"]);

/** Where a line leads: the Diff tab (at a file, or with a flag), the Checks tab (at a check, or the setup, of an attempt), or the question's card. */
export const LogLineRefSchema = z.discriminatedUnion("tab", [
  z.strictObject({ tab: z.literal("diff"), path: z.string().min(1).max(500).optional(), flag: FlagKindSchema.optional() }),
  z.strictObject({ tab: z.literal("checks"), attempt: z.int().min(1).max(10_000), n: z.union([z.int().min(1).max(MAX_ATTEMPT_CHECKS), z.literal("setup")]) }),
  z.strictObject({ tab: z.literal("needs_you") }),
]);

export const LogLineSchema = z.strictObject({
  /** Counts the lines of one attempt, from 1. */
  seq: z.int().min(1),
  at: EpochMsSchema,
  by: z.enum(["agent", "tokama"]),
  kind: LogLineKindSchema,
  text: z.string().max(MAX_LINE_CHARS),
  /** On a `run_end`: the `seq` of the run it ends. */
  of: z.int().min(1).optional(),
  /** On a `run_end`: null when a signal ended the command. */
  exitCode: z.int().nullable().optional(),
  durationMs: z.int().nonnegative().optional(),
  /** On a `run_end`: how many lines of the output are not in `text`. */
  more: z.int().positive().optional(),
  /** On an `error` line of a command that exited 0: the index, from 0, of the line of `text` that made it an error. */
  decides: z.int().nonnegative().optional(),
  ref: LogLineRefSchema.optional(),
  /** A sub-agent's line. */
  depth: z.literal(1).optional(),
});

/**
 * The lines of an attempt after `after`, oldest first, at most the newest `MAX_LINES_PAGE` of
 * them. `last` is the highest `seq` saved. A first line whose `seq` is more than `after + 1`
 * means the lines between were left out of this answer.
 */
export const AttemptLinesSchema = z.strictObject({
  attempt: z.int().min(1),
  lines: z.array(LogLineSchema).max(MAX_LINES_PAGE),
  last: z.int().nonnegative(),
});

/** How much of a long output is looked at for its first lines; the rest is only counted. */
const OUTPUT_LOOK_CHARS = 16 * 1024;

/**
 * The first lines of a command's output as plain text, and how many lines are left out.
 * `clean` is applied to the shown lines (paths written short, tokens hidden).
 */
export function outputHead(raw: string, clean: (text: string) => string = (text) => text): { readonly output: string; readonly more: number } {
  const trimmed = raw.replace(/\s+$/, "");
  if (trimmed === "") return { output: "", more: 0 };
  let total = 1;
  for (let at = trimmed.indexOf("\n"); at !== -1; at = trimmed.indexOf("\n", at + 1)) total++;
  const looked = trimmed.length > OUTPUT_LOOK_CHARS ? trimmed.slice(0, OUTPUT_LOOK_CHARS).replace(/\n[^\n]*$/, "") : trimmed;
  const shown = terminalText(looked).split("\n").slice(0, MAX_OUTPUT_LINES);
  const output = cutText(clean(shown.join("\n")), MAX_LINE_CHARS);
  return { output, more: Math.max(0, total - shown.length) };
}

/** How much of the end of a long output is kept for the failed-command rule. */
const OUTPUT_TAIL_CHARS = 256 * 1024;

/** The last lines of a command's output (at most `OUTPUT_TAIL_CHARS`, from a line start) as plain text, cleaned the way `outputHead` cleans its lines. */
export function outputTail(raw: string, clean: (text: string) => string = (text) => text): string {
  const trimmed = raw.replace(/\s+$/, "");
  const looked = trimmed.length > OUTPUT_TAIL_CHARS ? trimmed.slice(-OUTPUT_TAIL_CHARS).replace(/^[^\n]*\n/, "") : trimmed;
  return clean(terminalText(looked));
}

export type LogLineKind =z.output<typeof LogLineKindSchema>;
export type LogLineRef = z.output<typeof LogLineRefSchema>;
export type LogLine = z.output<typeof LogLineSchema>;
export type AttemptLinesResult = z.output<typeof AttemptLinesSchema>;
