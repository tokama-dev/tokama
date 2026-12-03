import type { LogLine } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { agoText, FOLDED_LINES, type AttemptLines, notCountedOf, ranText, ROW_SERVERS, rowsOf, serverLabel, serversOf, spanText, sumRan, tookText, usedText } from "./log-view.js";

const T = 1_760_000_000_000;
const line = (seq: number, kind: LogLine["kind"], text: string, extra: Partial<LogLine> = {}): LogLine => ({ seq, at: T + seq * 1000, by: "agent", kind, text, ...extra });
const attempt = (lines: LogLine[], extra: Partial<AttemptLines> = {}): AttemptLines => ({ attempt: 1, lines, last: lines.at(-1)?.seq ?? 0, running: false, ...extra });
const none = new Set<string>();

describe("rowsOf", () => {
  it("gives each kind its word and tone", () => {
    const rows = rowsOf([attempt([line(1, "say", "Hi"), line(2, "read", "a.ts"), line(3, "edit", "a.ts"), line(4, "ask", "Which?"), line(5, "event", "Started", { by: "tokama" }), line(6, "other", "WebFetch")])], T, none);
    expect(rows.map((row) => [row.word, row.tone, row.text])).toEqual([
      ["says", "say", "Hi"],
      ["read", "read", "a.ts"],
      ["± edit", "edit", "a.ts"],
      ["? asks", "ask", "Which?"],
      ["tokama", "event", "Started"],
      ["tool", "read", "WebFetch"],
    ]);
  });

  it("folds a command's output after three lines, and counts the lines that were never kept", () => {
    const lines = [line(1, "run", "pnpm test"), line(2, "run_end", "1\n2\n3\n4\n5", { of: 1, exitCode: 0, durationMs: 6100, more: 4 })];
    const [, end] = rowsOf([attempt(lines)], T, none);
    expect(end).toMatchObject({ tone: "out", word: "", time: "", text: "1\n2\n3", end: { ok: true, facts: "exit 0 · 6.1 s", foldable: 2 + 4, notKept: 0 } });
    expect(FOLDED_LINES).toBe(3);
    const [, open] = rowsOf([attempt(lines)], T, new Set(["1:2"]));
    expect(open).toMatchObject({ text: "1\n2\n3\n4\n5", end: { foldable: 6, notKept: 4 } });
  });

  it("says a failed command is an error with its exit, and a command ended by a signal as stopped", () => {
    const [, failed, stopped] = rowsOf([attempt([line(1, "run", "x"), line(2, "error", "boom", { of: 1, exitCode: 2 }), line(3, "run_end", "", { of: 1, exitCode: null })])], T, none);
    expect(failed).toMatchObject({ tone: "error", word: "✕ error", end: { ok: false, facts: "exit 2", foldable: 0 } });
    expect(stopped?.end?.facts).toBe("stopped");
  });

  it("says why an error row with exit 0 is an error", () => {
    const [, failed] = rowsOf([attempt([line(1, "run", "cat x | tee y"), line(2, "error", "cat: x: No such file or directory", { of: 1, exitCode: 0, durationMs: 400 })])], T, none);
    expect(failed?.end?.facts).toBe("exit 0, but a part of it wrote an error · 0.4 s");
  });

  it("folds an error row of exit 0 to the 3 non-blank lines from the deciding line, and opens to all of it", () => {
    const text = "ℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n\n✖ failing tests:\n\ntest at a.test.mjs:5:1\n✖ 2.5 rounds to 2\n  3 !== 2";
    const lines = [line(1, "run", "node --test 2>&1 | tail -25"), line(2, "error", text, { of: 1, exitCode: 0, decides: 4, more: 5 })];
    const [, folded] = rowsOf([attempt(lines)], T, none);
    expect(folded).toMatchObject({ text: "✖ failing tests:\ntest at a.test.mjs:5:1\n✖ 2.5 rounds to 2", end: { foldable: 9 - 3 + 5 } });
    const [, open] = rowsOf([attempt(lines)], T, new Set(["1:2"]));
    expect(open?.text).toBe(text);
  });

  it("shows the deciding line alone when it is the last line, and the first lines when its place is not in the text", () => {
    const last = [line(1, "run", "x | cat"), line(2, "error", "a\nb\nc\nd\n…\n# fail 1", { of: 1, exitCode: 0, decides: 5 })];
    expect(rowsOf([attempt(last)], T, none)[1]).toMatchObject({ text: "# fail 1", end: { foldable: 5 } });
    const stale = [line(1, "run", "x | cat"), line(2, "error", "a\nb\nc\nd", { of: 1, exitCode: 0, decides: 9 })];
    expect(rowsOf([attempt(stale)], T, none)[1]).toMatchObject({ text: "a\nb\nc", end: { foldable: 1 } });
  });

  it("says how long a command that has not ended has run, only while its attempt runs", () => {
    const run = [line(1, "run", "pnpm test")];
    expect(rowsOf([attempt(run, { running: true })], T + 65_000, none)[0]?.runningFor).toBe("1 m 04 s");
    expect(rowsOf([attempt(run, { running: false })], T + 65_000, none)[0]?.runningFor).toBeUndefined();
    const ended = [line(1, "run", "pnpm test"), line(2, "run_end", "", { of: 1, exitCode: 0 })];
    expect(rowsOf([attempt(ended, { running: true })], T + 5000, none)[0]?.runningFor).toBeUndefined();
  });

  it("carries the link of a line, and puts a gap row where lines are missing", () => {
    const ref = { tab: "diff" as const, path: "a.ts" };
    const rows = rowsOf([attempt([line(3, "edit", "a.ts", { ref }), line(4, "say", "x"), line(8, "say", "y")], { attempt: 2 })], T, none);
    expect(rows.map((row) => [row.id, row.tone, row.gap])).toEqual([
      ["2:gap", "gap", { attempt: 2, lines: 2, first: true }],
      ["2:3", "edit", undefined],
      ["2:4", "say", undefined],
      ["2:8:gap", "gap", { attempt: 2, lines: 3, first: false }],
      ["2:8", "say", undefined],
    ]);
    expect(rows[1]?.ref).toEqual(ref);
  });

  it("lists the attempts oldest first, with ids that are not shared", () => {
    const rows = rowsOf([attempt([line(1, "say", "a")], { attempt: 1 }), attempt([line(1, "say", "b")], { attempt: 2 })], T, none);
    expect(rows.map((row) => row.id)).toEqual(["1:1", "2:1"]);
  });
});

describe("ranText", () => {
  it("counts what ran, with units and no part for a zero", () => {
    expect(ranText({ commands: 21, files: 5, questions: 1, errors: 2 })).toBe("21 commands · 5 files changed · 1 question · 2 errors");
    expect(ranText({ commands: 1, files: 1, questions: 0, errors: 0 })).toBe("1 command · 1 file changed");
    expect(ranText({ commands: 0, files: 0, questions: 0, errors: 0 })).toBeUndefined();
  });

  it("names the attempts that ended with no count, so a partial sum does not read as all of it", () => {
    expect(ranText({ commands: 4, files: 0, questions: 0, errors: 0 }, 1)).toBe("4 commands · 1 attempt not counted");
    expect(ranText({ commands: 4, files: 0, questions: 0, errors: 0 }, 2)).toBe("4 commands · 2 attempts not counted");
  });
});

describe("notCountedOf", () => {
  it("counts the attempts that ended without a count; one that still runs is not one of them", () => {
    const ran = { commands: 1, files: 0, questions: 0, errors: 0 };
    expect(notCountedOf([{ result: "passed", ran }, { result: "run_failed" }, { result: "failed" }, {}])).toBe(2);
  });
});

describe("sumRan", () => {
  it("adds the attempts that say, and is nothing when none does", () => {
    expect(sumRan([{ ran: { commands: 2, files: 1, questions: 0, errors: 1 } }, {}, { ran: { commands: 3, files: 0, questions: 1, errors: 0 } }])).toEqual({ commands: 5, files: 1, questions: 1, errors: 1 });
    expect(sumRan([{}, {}])).toBeUndefined();
    expect(sumRan([])).toBeUndefined();
  });
});

describe("spanText", () => {
  it("is the first start to the last end, and nothing when a time is missing", () => {
    const start = new Date(2026, 10, 27, 14, 24).getTime();
    const end = new Date(2026, 10, 27, 14, 41).getTime();
    expect(spanText([{ startedAt: start, endedAt: start + 60_000 }, { startedAt: start + 120_000, endedAt: end }])).toBe("14:24 to 14:41");
    expect(spanText([{ startedAt: start }])).toBeUndefined();
    expect(spanText([{ endedAt: end }])).toBeUndefined();
    expect(spanText([])).toBeUndefined();
  });
});

describe("agoText and tookText", () => {
  it("says how long ago the last line came, and never a negative time", () => {
    expect(agoText(line(1, "say", "x"), T + 1000 + 3000)).toBe("3.0 s ago");
    expect(agoText(line(1, "say", "x"), T)).toBe("0.0 s ago");
    expect(agoText(undefined, T)).toBeUndefined();
  });

  it("says a command's time with one decimal under ten seconds", () => {
    expect(tookText(6100)).toBe("6.1 s");
    expect(tookText(168_000)).toBe("2 m 48 s");
  });
});

describe("the MCP servers a step called", () => {
  it("collects the attempts' servers in the order of their first call, each once", () => {
    expect(serversOf([{ servers: ["sql", "logs"] }, {}, { servers: ["logs", "mail", "sql"] }])).toEqual(["sql", "logs", "mail"]);
    expect(serversOf([{}, { servers: undefined }])).toEqual([]);
  });

  it("says nothing for none, names all of them without a limit, and counts what a limit leaves out", () => {
    expect(usedText([])).toBeUndefined();
    expect(usedText(["sql", "logs", "mail", "tickets", "metrics"])).toBe("used: sql, logs, mail, tickets, metrics");
    expect(usedText(["sql", "logs", "mail", "tickets", "metrics"], ROW_SERVERS)).toBe("used: sql, logs, mail +2 more");
    expect(usedText(["sql", "logs", "mail"], ROW_SERVERS)).toBe("used: sql, logs, mail");
  });

  it("cuts a name after 24 characters with an ellipsis, and a name of 24 stays whole", () => {
    expect(serverLabel("a".repeat(24))).toBe("a".repeat(24));
    expect(serverLabel("a".repeat(25))).toBe(`${"a".repeat(24)}…`);
    // Whole characters: a pair of code units is one character.
    expect(serverLabel("😀".repeat(25))).toBe(`${"😀".repeat(24)}…`);
  });
});
