// The sample items' saved log lines, served by attempt_lines. A line says when it came as seconds
// after its attempt started, so the sample reads the same at any time of day. The raw text keeps
// colour codes and markup, as real agent output does; the reply is cleaned the way the real
// engine cleans a line before it saves it.
import { type AttemptLinesResult, cutText, type LogLine, MAX_LINE_CHARS, MAX_LINES_PAGE, terminalText } from "@tokama/core";
import { ITEM_IDS } from "./data.js";

type SampleLine = Omit<LogLine, "seq" | "at"> & { readonly t: number };

const RED = "\u001b[31m";
const GREEN = "\u001b[32m";
const RESET = "\u001b[39m";

const tokama = (t: number, text: string, extra: Partial<SampleLine> = {}): SampleLine => ({ t, by: "tokama", kind: "event", text, ...extra });
const say = (t: number, text: string): SampleLine => ({ t, by: "agent", kind: "say", text });
const read = (t: number, text: string): SampleLine => ({ t, by: "agent", kind: "read", text });
const edit = (t: number, path: string): SampleLine => ({ t, by: "agent", kind: "edit", text: path, ref: { tab: "diff", path } });
const run = (t: number, text: string): SampleLine => ({ t, by: "agent", kind: "run", text });
const runEnd = (t: number, of: number, text: string, durationMs: number, more?: number): SampleLine => ({ t, by: "agent", kind: "run_end", of, text, exitCode: 0, durationMs, ...(more !== undefined && { more }) });
const runError = (t: number, of: number, text: string, durationMs: number): SampleLine => ({ t, by: "agent", kind: "error", of, text, exitCode: 1, durationMs });

/** A piped command that exited 0 and still counts as an error: `decides` is the index of the line that says so. */
const decidedError = (t: number, of: number, text: string, decides: number, durationMs: number, more: number): SampleLine => ({ t, by: "agent", kind: "error", of, text, exitCode: 0, durationMs, decides, more });

/** A step that is running now: the agent is in a command that has not ended. */
const BUILDING: readonly SampleLine[] = [
  tokama(0, "Attempt 1 started"),
  say(7, "The orders list loads every order. I will add a cursor to the query and a limit to the route."),
  read(12, "src/orders/list.ts"),
  read(13, "src/orders/routes.ts"),
  read(14, "test/orders/list.test.ts"),
  edit(20, "src/orders/list.ts"),
  edit(26, "src/orders/routes.ts"),
  run(31, "pnpm test orders"),
  runEnd(39, 8, `Tests  14 passed (14)\n${GREEN}✓${RESET} exit 0`, 8_100, 22),
  run(52, "pnpm add zod@4.6.7"),
  runEnd(55, 10, "Done in 3.4s", 3_400),
  tokama(56, "Flags: new packages 1", { ref: { tab: "diff", flag: "new_packages" } }),
  run(70, "pnpm lint"),
  runError(72, 13,"src/orders/list.ts:41  'rows' is never reassigned", 2_000),
  edit(75, "src/orders/list.ts"),
  say(79, `Lint is clean after the fix. A note in the issue reads ${RED}<b>bold</b>${RESET} and <script>alert(1)</script> on purpose: it must show as text.`),
  run(83, "pnpm lint"),
];

/** A finished Build: three attempts in one step's log, the newest last. */
const WHOLE_BUILD_3: readonly SampleLine[] = [
  tokama(0, "Attempt 3 started · why: the reviewer asked for changes"),
  say(5, "The reviewer found that the write-up button loses its fill when there is no commit. I will keep the fill."),
  read(9, "apps/desktop/src/renderer/drawer/ResultCard.tsx"),
  edit(16, "apps/desktop/src/renderer/drawer/ResultCard.tsx"),
  edit(24, "apps/desktop/src/renderer/drawer/result-view.test.ts"),
  run(30, "pnpm test result-view"),
  runEnd(41, 6, "Tests  9 passed (9)\nexit 0", 11_000, 4),
  run(43, "node --test 2>&1 | tail -25"),
  decidedError(45, 8, "ℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 138.4\n\n✖ failing tests:\n\ntest at test/result.test.mjs:6:1\n✖ keeps the fill without a commit\n  AssertionError: 3 !== 2", 5, 300, 5),
  say(48, "Done. The write-up button keeps its fill on items without a commit."),
  tokama(52, "Checks started · 3 commands, run by Tokama", { ref: { tab: "checks", attempt: 3, n: 1 } }),
  tokama(158, "Check passed · pnpm test · 1 m 46 s", { ref: { tab: "checks", attempt: 3, n: 3 } }),
  tokama(160, "Flags: tests edited 2", { ref: { tab: "diff" } }),
];

/** The lines of each attempt, by item and step index, oldest attempt first. */
const SAMPLE_LINES: Readonly<Record<string, Readonly<Record<number, readonly (readonly SampleLine[])[]>>>> = {
  [ITEM_IDS.building]: { 1: [BUILDING] },
  [ITEM_IDS.wholeItem]: { 1: [[], [], WHOLE_BUILD_3] },
};

/** The sample lines of an attempt as the real reply gives them: numbered, timed, cleaned, after `after`. */
export function sampleLinesReply(itemId: string, stepIndex: number, attempt: number, startedAt: number, after = 0, limit = MAX_LINES_PAGE): AttemptLinesResult {
  const all = (SAMPLE_LINES[itemId]?.[stepIndex]?.[attempt - 1] ?? []).map(
    ({ t, ...line }, index): LogLine => ({ ...line, seq: index + 1, at: startedAt + t * 1000, text: cutText(terminalText(line.text), MAX_LINE_CHARS) }),
  );
  return { attempt, lines: all.filter((line) => line.seq > after).slice(-limit), last: all.length };
}
