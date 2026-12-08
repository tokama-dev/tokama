import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { retryUsage, wholeItem } from "../testing/attempts.js";
import { setup } from "../testing/drawer.js";
import { attemptsView, followUpAttempts, MAX_ROWS_SHOWN, shownRows } from "./attempts-view.js";

/** The item with one step's attempts replaced. */
const withAttempts = (stepName: string, attempts: object[]): ItemRecord => ({ ...wholeItem, steps: wholeItem.steps.map((step) => (step.name === stepName ? { ...step, attempts } : step)) }) as unknown as ItemRecord;
const view = (item: ItemRecord = wholeItem) => attemptsView(item, setup, retryUsage)!;

describe("the line of an item that ran a step more than once", () => {
  it("counts the attempts and reviews, tells which checks failed and when, the time, and the share of tokens that went to retries", () => {
    expect(view().line).toBe("3 Build attempts · 2 reviews · checks failed on attempt 1, passed on 2 and 3 · 14 m · 42 % of the tokens went to retries");
  });

  it("is absent when every step ran once", () => {
    expect(attemptsView({ ...wholeItem, steps: wholeItem.steps.map((step) => ({ ...step, attempts: step.attempts!.slice(0, 1) })) } as unknown as ItemRecord, setup, retryUsage)).toBeUndefined();
  });

  it("says nothing about the tokens when the usage has no retries, and names a run of failed checks", () => {
    const failing = withAttempts("Build", [wholeItem.steps[1]!.attempts![0]!, { ...wholeItem.steps[1]!.attempts![0]!, attempt: 2, startedAt: 3_000, why: "checks_failed" }]);
    expect(attemptsView(failing, setup, undefined)!.line).toBe("2 Build attempts · 2 reviews · checks failed on both · 13 m");
  });

  it("names the step in the checks part when more than one step ran checks", () => {
    const [plan, build, review] = wholeItem.steps;
    const tests = { name: "Add tests", stage: "working", state: "passed", agentId: "local-builder", data: "none", doneWhen: "checks pass", attempts: [{ attempt: 1, startedAt: 7_000, durationMs: 60_000, result: "passed", why: "first", said: { source: "headline", headline: "Tests added.", points: [], morePoints: 0, bodyBytes: 10 }, checks: [{ command: "pnpm test", passed: true, exitCode: 0 }] }] };
    const item = { ...wholeItem, steps: [plan, build, tests, review] } as unknown as ItemRecord;
    expect(attemptsView(item, setup, undefined)!.line).toContain("checks failed on Build 1, passed on Build 2, Build 3, and Add tests 1");
  });

  it("says how many runs failed, also for a step that counted one attempt", () => {
    const once = { ...wholeItem, steps: [{ ...wholeItem.steps[1], attempts: [{ attempt: 1, startedAt: 1_000, durationMs: 120_000, result: "run_failed", failure: "quota", checks: [] }, { ...wholeItem.steps[1]!.attempts![1]!, attempt: 2, durationMs: 180_000, why: "first" }] }] } as unknown as ItemRecord;
    expect(attemptsView(once, setup, undefined)!.line).toBe("1 run failed · 5 m");
  });

  it("tells a follow-up as a follow-up, not as an attempt or a retry", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const first = { ...built, durationMs: 60_000, result: "passed", checks: [] };
    const followUp = (attempt: number) => ({ ...first, attempt, startedAt: 2_000 + attempt * 1_000, why: undefined, reply: { toAttempt: 1, sameSession: true, followUp: true } });
    const alone = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "agent finishes", attempts: [first, followUp(2)] }] } as unknown as ItemRecord;
    // The usage has no retry for it, so no share is told either.
    expect(attemptsView(alone, setup, { tokens: 120_000 } as never)!.line).toBe("1 follow-up · 2 m");
    // Two of them after an attempt that ran again: only the two work attempts are attempts.
    const more = { ...alone, steps: [{ ...alone.steps[0], attempts: [{ ...first, result: "failed" }, { ...first, attempt: 2, startedAt: 2_500 }, followUp(3), followUp(4)] }] } as unknown as ItemRecord;
    expect(attemptsView(more, setup, undefined)!.line).toBe("2 Build attempts · 2 follow-ups · 4 m");
  });

  it("tells the answer to a question asked inside a follow-up as part of the follow-up, not as an attempt", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const base = { ...built, durationMs: 60_000, checks: [], why: undefined };
    const attempts = [
      { ...base, attempt: 1, result: "passed", why: "first" },
      { ...base, attempt: 2, startedAt: 3_000, result: "asked", reply: { toAttempt: 1, sameSession: true, followUp: true } },
      { ...base, attempt: 3, startedAt: 4_000, result: "passed", reply: { toAttempt: 2, sameSession: true, note: "Yes." } },
    ];
    const item = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "you approve", attempts }] } as unknown as ItemRecord;
    expect(attemptsView(item, setup, undefined)!.line).toBe("1 question · 1 follow-up · 3 m");
  });

  it("tells a reply as a reply", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const asked = { ...built, durationMs: 60_000, result: "asked", why: "first", checks: [], said: { source: "headline", headline: "What should be better?", points: [], morePoints: 0, bodyBytes: 20 } };
    const answered = { ...built, durationMs: 60_000, attempt: 2, startedAt: 3_000, result: "passed", why: undefined, checks: [], reply: { toAttempt: 1, sameSession: true, note: "Use lib." } };
    const item = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "agent finishes", attempts: [asked, answered] }] } as unknown as ItemRecord;
    expect(attemptsView(item, setup, undefined)!.line).toBe("1 question · 1 reply · 2 m");
  });

  it("counts every reply, also one whose attempt asked again, and an answer that ran again once", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const base = { ...built, durationMs: 60_000, checks: [], why: undefined };
    const reply = (toAttempt: number) => ({ toAttempt, sameSession: true, note: `Answer ${toAttempt}.` });
    const attempts = [
      { ...base, attempt: 1, startedAt: 1_000, result: "asked", why: "first" },
      { ...base, attempt: 2, startedAt: 2_000, result: "asked", reply: reply(1) },
      { ...base, attempt: 3, startedAt: 3_000, result: "asked", reply: reply(2) },
      { ...base, attempt: 4, startedAt: 4_000, result: "run_failed", failure: "quota", reply: reply(3) },
      { ...base, attempt: 5, startedAt: 5_000, result: "passed", reply: reply(3) },
    ];
    const item = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "agent finishes", attempts }] } as unknown as ItemRecord;
    expect(attemptsView(item, setup, undefined)!.line).toBe("1 run failed · 3 questions · 3 replies · 5 m");
  });

  it("counts the notes of Request changes, whatever came of the run they started", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const base = { ...built, durationMs: 60_000, checks: [], why: undefined };
    const empty = [
      { ...base, attempt: 1, startedAt: 1_000, result: "passed", why: "first" },
      { ...base, attempt: 2, startedAt: 2_000, result: "no_change", why: "your_note" },
      { ...base, attempt: 3, startedAt: 3_000, result: "no_change", why: "your_note" },
    ];
    const first = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "you approve", attempts: empty }] } as unknown as ItemRecord;
    expect(attemptsView(first, setup, undefined)!.line).toBe("2 notes · 2 runs changed nothing · 3 m");
    const worked = [empty[0]!, { ...empty[1]!, result: "passed" }];
    const second = { ...first, steps: [{ ...first.steps[0], attempts: worked }] } as unknown as ItemRecord;
    expect(attemptsView(second, setup, undefined)!.line).toBe("2 Build attempts · 1 note · 2 m");
  });

  it("counts a note once when its run failed and ran again, and twice for two notes", () => {
    const [built] = wholeItem.steps[1]!.attempts!;
    const base = { ...built, durationMs: 60_000, checks: [], why: undefined };
    const attempts = [
      { ...base, attempt: 1, startedAt: 1_000, result: "passed", why: "first" },
      { ...base, attempt: 2, startedAt: 2_000, result: "run_failed", failure: "quota", why: "your_note" },
      { ...base, attempt: 3, startedAt: 3_000, result: "passed", why: "your_note" },
    ];
    const one = { ...wholeItem, steps: [{ ...wholeItem.steps[1], doneWhen: "you approve", attempts }] } as unknown as ItemRecord;
    expect(attemptsView(one, setup, undefined)!.line).toBe("2 Build attempts · 1 run failed · 1 note · 3 m");
    const two = { ...one, steps: [{ ...one.steps[0], attempts: [...attempts, { ...base, attempt: 4, startedAt: 4_000, result: "passed", why: "your_note" }] }] } as unknown as ItemRecord;
    expect(attemptsView(two, setup, undefined)!.line).toContain("2 notes");
  });
});

describe("the attempts of a follow-up", () => {
  const at = (attempt: number, reply?: object) => ({ attempt, checks: [], ...(reply !== undefined && { reply }) }) as never;

  it("are numbered by question: a question that ran again, and the answers inside it, share a number", () => {
    const attempts = [at(1), at(2, { toAttempt: 1, sameSession: true, followUp: true, decisionId: "d1" }), at(3, { toAttempt: 2, sameSession: true }), at(4, { toAttempt: 1, sameSession: true, followUp: true, decisionId: "d2" }), at(5, { toAttempt: 1, sameSession: true, followUp: true, decisionId: "d2" })];
    expect([...followUpAttempts(attempts)]).toEqual([[2, 1], [3, 1], [4, 2], [5, 2]]);
  });
});

describe("the rows", () => {
  it("say the setup failed, not the checks, for an attempt that ran after a setup's output went to the agent", () => {
    const sent = withAttempts("Build", [wholeItem.steps[1]!.attempts![0]!, { ...wholeItem.steps[1]!.attempts![1]!, why: "setup_failed" }]);
    expect(view(sent).rows[2]!.why).toBe("setup failed");
  });

  it("are one per ended attempt, oldest first, each with why it ran", () => {
    expect(view().rows.map((row) => [row.name, row.why])).toEqual([
      ["Plan 1", "first run"],
      ["Build 1", "first run"],
      ["Build 2", "checks failed"],
      ["Review 1", "after Build 2"],
      ["Build 3", "Reviewer asked for changes"],
      ["Review 2", "after Build 3"],
    ]);
  });

  it("show the agent's first headline, then its SINCE line; a review says what it asked for or that it approved", () => {
    expect(view().rows.map((row) => row.says?.text)).toEqual([
      "A plan with 2 choices.",
      "Added the state mark to the Finish line, with tests.",
      "Fixed the type error in finish-view.test.ts.",
      "Asked for 1 change: the write-up button loses its fill",
      "Kept the write-up button filled; one test added.",
      "Approved.",
    ]);
    expect(view().rows[1]!.says?.agent).toBe("Local builder");
  });

  it("count the checks of each attempt and name the failed and the not-run commands, with a mark that has a word", () => {
    const [, build1, build2] = view().rows;
    expect(build1!.checks).toMatchObject({ mark: { symbol: "✕", word: "failed" }, text: "1 of 2 check commands passed · pnpm typecheck failed · pnpm test not run", at: { stepIndex: 1, attempt: 1 } });
    expect(build2!.checks).toMatchObject({ mark: { symbol: "✓", word: "passed" }, text: "3 of 3 check commands passed" });
  });

  it("count what each attempt changed against the base branch first, then since the attempt that changed files; no file is 'no files changed'", () => {
    expect(view().rows.map((row) => row.changed)).toEqual([
      "no files changed",
      "5 files +48 −10 · against main",
      "1 file +3 −2 · since Build 1",
      undefined,
      "2 files +7 −3 · since Build 2",
      undefined,
    ]);
  });

  it("say that a review runs no checks and changes no files", () => {
    expect(view().rows[3]!.reviewNote).toBe("a review runs no checks and changes no files");
    expect(view().rows[3]!.checks).toBeUndefined();
  });

  it("never show binary-only or too-large changes as 0", () => {
    const binary = withAttempts("Build", wholeItem.steps[1]!.attempts!.map((attempt, index) => (index === 0 ? { ...attempt, delta: { files: 2, unreadable: "binary_only" } } : index === 1 ? { ...attempt, delta: { files: 400, unreadable: "too_large" } } : attempt)));
    expect(view(binary).rows.map((row) => row.changed).slice(1, 3)).toEqual(["2 files · binary, no line counts · against main", "400 files · too many files to count lines · since Build 1"]);
  });

  it("make a run that failed a grey row that says it did not count", () => {
    const crashed = withAttempts("Build", [{ ...wholeItem.steps[1]!.attempts![0]!, result: "run_failed", failure: "crash", detail: "usage limit reached", delta: undefined, checks: [], said: undefined }, ...wholeItem.steps[1]!.attempts!.slice(1).map((attempt) => ({ ...attempt, why: attempt.why === "checks_failed" ? "first" : attempt.why }))]);
    const row = view(crashed).rows[1]!;
    expect(row).toMatchObject({ name: "Build 1", runFailed: { mark: { symbol: "!", word: "run failed" }, text: "run failed: usage limit reached · does not count as an attempt" } });
    expect(row.checks).toBeUndefined();
    expect(view(crashed).line).toContain("2 Build attempts");
  });

  it("take the checks of a step of their own that follows the agent's step", () => {
    const separate = {
      ...wholeItem,
      steps: [
        wholeItem.steps[0],
        { ...wholeItem.steps[1], doneWhen: "agent finishes", attempts: wholeItem.steps[1]!.attempts!.map((attempt) => ({ ...attempt, checks: [] })) },
        { name: "Run checks", stage: "verifying", state: "passed", data: "none", doneWhen: "checks pass", attempts: wholeItem.steps[1]!.attempts!.map((attempt) => ({ attempt: attempt.attempt, result: attempt.result, checks: attempt.checks })) },
        wholeItem.steps[2],
      ],
    } as unknown as ItemRecord;
    const rows = view(separate).rows;
    expect(rows[1]!.checks).toMatchObject({ text: "1 of 2 check commands passed · pnpm typecheck failed · pnpm test not run", at: { stepIndex: 2, attempt: 1 } });
  });
});

describe("the checks grid", () => {
  it("has a row for each check command and a column for each attempt that ran checks, each mark with its word", () => {
    const grid = view().grid!;
    expect(grid.columns.map((column) => column.name)).toEqual(["Build 1", "Build 2", "Build 3"]);
    expect(grid.rows.map((row) => [row.command, row.cells.map((cell) => `${cell.mark.symbol} ${cell.mark.word}`)])).toEqual([
      ["pnpm typecheck", ["✕ failed", "✓ passed", "✓ passed"]],
      ["pnpm lint", ["✓ passed", "✓ passed", "✓ passed"]],
      ["pnpm test", ["– not run", "✓ passed", "✓ passed"]],
    ]);
  });

  it("opens the Checks tab at the attempt of a cell; a command that did not run has no place to open", () => {
    const [typecheck, , test] = view().grid!.rows;
    expect(typecheck!.cells[0]!.at).toEqual({ stepIndex: 1, attempt: 1 });
    expect(test!.cells[0]!.at).toBeUndefined();
  });

  it("is absent with fewer than two attempts that ran checks", () => {
    expect(view(withAttempts("Build", [wholeItem.steps[1]!.attempts![1]!])).grid).toBeUndefined();
  });
});

describe("a question the agent asked", () => {
  const first = wholeItem.steps[1]!.attempts![0]!;
  const asks = { questions: [{ title: "Which parser?", type: "pick", options: ["lib"], picks: [] }], moreQuestions: 0 };
  const asked = { ...first, result: "asked", checks: [], said: { source: "headline", headline: "Need an answer.", points: [], morePoints: 0, bodyBytes: 4, asks } };
  const answered = { ...first, attempt: 2, startedAt: 3_000, why: undefined };

  it("is a row of its own that says it used no attempt, and the next run says which session got the answer", () => {
    const same = view(withAttempts("Build", [asked, { ...answered, reply: { toAttempt: 1, sameSession: true } }]));
    const build = (rows: typeof same.rows) => rows.filter((row) => row.name.startsWith("Build"));
    expect(build(same.rows)[0]).toMatchObject({ runFailed: { text: "asked a question · changed no file · does not count as an attempt" } });
    expect(build(same.rows)[1]!.why).toBe("your answer · same session");
    const fresh = view(withAttempts("Build", [asked, { ...answered, reply: { toAttempt: 1, sameSession: false } }]));
    expect(build(fresh.rows)[1]!.why).toBe("your answer · new session, with your answer");
  });

  it("keeps the question and a \"You answered\" row between the two runs once the reply run ended, and shows a repeated answer once", () => {
    const reply = { toAttempt: 1, sameSession: true, note: "Use lib." };
    const ended = { ...answered, result: "failed", reply };
    const retry = { ...answered, attempt: 3, startedAt: 4_000, result: "passed", reply };
    const rows = view(withAttempts("Build", [asked, ended, retry])).rows.filter((row) => row.name.startsWith("Build") || row.name === "You");
    expect(rows.map((row) => row.name)).toEqual(["Build 1", "You", "Build 2", "Build 3"]);
    expect(rows[0]).toMatchObject({ asks: { text: "Which parser?" } });
    expect(rows[1]).toMatchObject({ why: "answered", answer: "Use lib." });
  });

  it("is counted as a question, not as a failed run, and not as an attempt", () => {
    const line = view(withAttempts("Build", [asked, { ...answered, reply: { toAttempt: 1, sameSession: true } }])).line;
    expect(line).toContain("1 question");
    expect(line).not.toContain("run failed");
    expect(line).not.toContain("2 Build attempts");
  });
});

describe("an attempt that changed nothing", () => {
  const first = wholeItem.steps[1]!.attempts![0]!;
  const empty = { ...first, result: "no_change", checks: [], said: { source: "headline", headline: "Cannot be done.", points: [], morePoints: 0, bodyBytes: 4 } };
  const next = { ...first, attempt: 2, startedAt: 3_000, why: undefined, reply: { toAttempt: 1, sameSession: true } };

  it("is a grey row of its own: no check ran, and it says it used no attempt", () => {
    const rows = view(withAttempts("Build", [empty, next])).rows.filter((row) => row.name.startsWith("Build"));
    expect(rows[0]).toMatchObject({ runFailed: { mark: { symbol: "–", word: "no change" }, text: "changed nothing · no checks ran · does not count as an attempt" } });
  });

  it("is counted as a run that changed nothing, and not as an attempt", () => {
    const line = view(withAttempts("Build", [empty, next])).line;
    expect(line).toContain("1 run changed nothing");
    expect(line).not.toContain("2 Build attempts");
  });
});

describe("shownRows", () => {
  const rows = Array.from({ length: 9 }, (_, index) => index + 1);
  it("shows every row up to six", () => {
    expect(shownRows(rows.slice(0, MAX_ROWS_SHOWN), false)).toEqual({ head: rows.slice(0, 6), hidden: 0, tail: [] });
  });
  it("shows the first, the last four and how many are between with more than six", () => {
    expect(shownRows(rows, false)).toEqual({ head: [1], hidden: 4, tail: [6, 7, 8, 9] });
  });
  it("shows all of them once asked", () => {
    expect(shownRows(rows, true)).toEqual({ head: rows, hidden: 0, tail: [] });
  });
});
