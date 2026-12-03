import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { checkAttempts, checksOf, checksWords, doneFacts, factsOf, failedFacts, failureLine, finishedLine, onDiskFacts, stoppedAtWords } from "./item-facts.js";

const check = (command: string, passed = true) => ({ command, passed, exitCode: passed ? 0 : 1 });
const attempt = (n: number, checks: ReturnType<typeof check>[], fields: Record<string, unknown> = {}) => ({ attempt: n, result: checks.every((c) => c.passed) ? "passed" : "failed", checks, ...fields });
const step = (name: string, state: string, fields: Record<string, unknown> = {}) => ({ name, state, stage: "working", data: "none", ...fields });
const item = (fields: Record<string, unknown> = {}): ItemRecord => ({ kind: "task", state: "done", steps: [], ...fields }) as unknown as ItemRecord;

const THREE = [check("pnpm typecheck"), check("pnpm lint"), check("pnpm test")];

describe("checkAttempts", () => {
  it("lists each step's latest attempt that ran checks, with its step, and none for steps without", () => {
    const build = step("Build", "passed", { attempts: [attempt(1, [check("pnpm test", false)]), attempt(2, THREE), attempt(3, [], { result: "run_failed" })] });
    const found = checkAttempts(item({ steps: [step("Plan", "passed"), build] }));
    expect(found.map(({ step: { name }, attempt: { attempt: n } }) => [name, n])).toEqual([["Build", 2]]);
  });
});

describe("checksOf", () => {
  it("adds up the latest attempt with checks of each step", () => {
    const build = step("Build", "passed", { attempts: [attempt(1, [check("pnpm test", false)]), attempt(2, THREE)] });
    const verify = step("Verify", "passed", { attempts: [attempt(1, [check("pnpm e2e", false)])] });
    expect(checksOf(item({ steps: [step("Plan", "passed"), build, verify] }))).toEqual({ passed: 3, total: 4 });
  });

  it("looks past a later attempt that ran no checks, and counts none for a step without any", () => {
    const build = step("Build", "passed", { attempts: [attempt(1, THREE), attempt(2, [], { result: "run_failed" })] });
    expect(checksOf(item({ steps: [build] }))).toEqual({ passed: 3, total: 3 });
    expect(checksOf(item({ steps: [step("Plan", "passed", { attempts: [attempt(1, [])] })] }))).toBeUndefined();
  });

  it("is undefined for an item from before checks were recorded", () => {
    expect(checksOf(item({ steps: [step("Build", "passed")] }))).toBeUndefined();
    expect(checksWords(item())).toBeUndefined();
  });

  it("says it in words for a banner", () => {
    expect(checksWords(item({ steps: [step("Build", "passed", { attempts: [attempt(1, THREE)] })] }))).toBe("checks 3/3 passed");
  });
});

describe("doneFacts", () => {
  const withChecks = (checks: ReturnType<typeof check>[]) => item({ steps: [step("Build", "passed", { attempts: [attempt(1, checks)] })] });

  it("names the checks with no symbol when all passed", () => {
    expect(doneFacts(withChecks(THREE))).toEqual([{ text: "checks 3/3" }]);
  });

  it("marks checks that did not pass with a symbol and a word", () => {
    expect(doneFacts(withChecks([check("a"), check("b", false), check("c")]))).toEqual([{ text: "checks 2/3", mark: { symbol: "✕", tone: "fail", word: "failed" } }]);
  });

  it("says no checks for a task from before they were recorded, and nothing for an investigation", () => {
    expect(doneFacts(item())).toEqual([{ text: "no checks" }]);
    expect(doneFacts(item({ kind: "investigation" }))).toEqual([]);
  });
});

describe("failedFacts and failureLine", () => {
  const failing = () => attempt(3, [check("pnpm lint"), check("pnpm test", false), check("pnpm typecheck")]);
  const build = (fields: Record<string, unknown> = {}) => step("Build", "failed", { runs: 3, attempts: [failing(), failing(), failing()], ...fields });
  const crashed = (steps: unknown[], fields: Record<string, unknown> = {}) => item({ state: "failed", steps, ...fields });

  it("names the failing check, its runs, where it stopped and the checks that did not pass", () => {
    const failed = crashed([step("Plan", "passed"), build(), step("Review", "pending")]);
    expect(failedFacts(failed)).toEqual([{ text: "pnpm test failed 3 times" }, { text: "stopped at Build, step 2 of 3" }, { text: "checks 2/3", mark: { symbol: "✕", tone: "fail", word: "failed" } }]);
    expect(failureLine(failed)).toBe("Stopped at Build, step 2 of 3: pnpm test failed 3 times");
  });

  it("counts the attempts in which that check failed, not the runs of the step", () => {
    const attempts = [attempt(1, [check("pnpm test", false)]), attempt(2, [], { result: "run_failed" }), attempt(3, [check("pnpm test", false)])];
    expect(failureLine(crashed([step("Build", "failed", { runs: 2, attempts })]))).toBe("Stopped at Build, step 1 of 1: pnpm test failed 2 times");
    // Another check failed first: pnpm test failed once in two runs.
    const other = [attempt(1, [check("pnpm lint", false), check("pnpm test")]), attempt(2, [check("pnpm lint"), check("pnpm test", false)])];
    expect(failureLine(crashed([step("Build", "failed", { runs: 2, attempts: other })]))).toBe("Stopped at Build, step 1 of 1: pnpm test failed");
  });

  it("gives the step's own line when no check failed, as for a crash", () => {
    const failed = crashed([step("Build", "failed", { detail: "the agent crashed" })]);
    expect(failedFacts(failed)).toEqual([{ text: "the agent crashed" }, { text: "stopped at Build, step 1 of 1" }]);
    expect(failureLine(failed)).toBe("Stopped at Build, step 1 of 1: the agent crashed");
  });

  it("falls back to the item's outcome when the step has no line", () => {
    const failed = crashed([step("Build", "failed")], { outcome: { kind: "failed", detail: "The engine stopped." } });
    expect(failureLine(failed)).toBe("Stopped at Build, step 1 of 1: The engine stopped.");
  });

  it("gives the reason of a stopped step, not its bare word, and without the outcome's 'Stopped: ' prefix", () => {
    const reason = "the item branch tokama/c73b7aad moved while Tokama ran its checks (node --test).";
    const stopped = crashed([step("Change", "stopped", { detail: "stopped" })], { outcome: { kind: "failed", detail: `Stopped: ${reason}` } });
    expect(failureLine(stopped)).toBe(`Stopped at Change, step 1 of 1: ${reason}`);
    expect(failedFacts(stopped).map((fact) => fact.text)).toEqual([reason, "stopped at Change, step 1 of 1"]);
    // Without an outcome the step's own word is all there is.
    expect(failureLine(crashed([step("Change", "stopped", { detail: "stopped" })]))).toBe("Stopped at Change, step 1 of 1: stopped");
  });

  it("names the step the item was in when none is marked failed, and only the outcome when it has no steps", () => {
    const stopped = crashed([step("Plan", "passed"), step("Build", "running")], { outcome: { kind: "failed", detail: "The engine stopped." } });
    expect(failureLine(stopped)).toBe("Stopped at Build, step 2 of 2: The engine stopped.");
    expect(failureLine(crashed([step("Build", "running")]))).toBe("Stopped at Build, step 1 of 1");
    expect(failureLine(crashed([], { outcome: { kind: "failed", detail: "The engine stopped." } }))).toBe("The engine stopped.");
    expect(failedFacts(crashed([], { outcome: { kind: "failed", detail: "The engine stopped." } }))).toEqual([{ text: "The engine stopped." }]);
  });

  it("never says that a step failed without saying which, and gives no facts for an item with nothing recorded", () => {
    expect(failureLine(crashed([]))).toBe("Stopped.");
    expect(failedFacts(crashed([]))).toEqual([]);
  });

  it("leaves out the checks when they all passed", () => {
    const failed = crashed([step("Build", "failed", { detail: "timed out", attempts: [attempt(1, THREE)] })]);
    expect(failedFacts(failed).map((fact) => fact.text)).toEqual(["timed out", "stopped at Build, step 1 of 1"]);
  });
});

describe("finishedLine", () => {
  const checked = item({ steps: [step("Build", "passed", { attempts: [attempt(1, THREE)] })] });
  it("says the time and the checks, then what can be done", () => {
    expect(finishedLine(checked, "9 min", true)).toBe("Done in 9 min · checks 3/3 passed. Ready to merge or open a PR.");
    expect(finishedLine(checked, "9 min", false)).toBe("Done in 9 min · checks 3/3 passed.");
  });
  it("leaves the checks out when there were none, and ends with the outcome's own line", () => {
    expect(finishedLine(item({ outcome: { kind: "no_action_needed", detail: "Nothing to change." } }), "1 h", false)).toBe("Done in 1 h. Nothing to change.");
  });
  it("names a risk that is not low in words, and says nothing of a low one", () => {
    const risky = { ...checked, change: { files: 5, added: 61, removed: 40, touches: [{ kind: "dependencies", files: 2 }] }, risk: { level: "high", reasons: ["no_review_sensitive"] } } as unknown as ItemRecord;
    expect(finishedLine(risky, "9 min", true)).toBe("Done in 9 min · checks 3/3 passed · risk high: changes dependencies, no review. Ready to merge or open a PR.");
    expect(finishedLine({ ...checked, risk: { level: "not_rated", reasons: ["unreadable_change"] } } as unknown as ItemRecord, "9 min", false)).toBe("Done in 9 min · checks 3/3 passed · risk not rated.");
    expect(finishedLine({ ...checked, risk: { level: "low", reasons: ["small_checked"] } } as unknown as ItemRecord, "9 min", false)).toBe("Done in 9 min · checks 3/3 passed.");
  });
});

describe("the change and the risk among the facts of a done item", () => {
  const checked = { steps: [step("Build", "passed", { attempts: [attempt(1, THREE)] })] };
  const withRisk = (fields: Record<string, unknown>) => item({ ...checked, ...fields });

  it("puts the files and lines first, then the checks, then a risk that is low as plain text", () => {
    const low = withRisk({ change: { files: 6, added: 214, removed: 12 }, risk: { level: "low", reasons: ["small_checked_reviewed"] } });
    expect(doneFacts(low)).toEqual([{ text: "6 files +214 −12" }, { text: "checks 3/3" }, { text: "risk low" }]);
  });

  it("marks a high risk with ! and its first reason, and a risk not rated with ?", () => {
    const high = withRisk({ change: { files: 5, added: 61, removed: 40, touches: [{ kind: "dependencies", files: 2 }] }, risk: { level: "high", reasons: ["no_review_sensitive"] } });
    expect(doneFacts(high).at(-1)).toEqual({ text: "risk high · changes dependencies, no review", mark: { symbol: "!", tone: "fail", word: "warning" } });
    const binary = withRisk({ change: { files: 212, unreadable: "binary_only" }, risk: { level: "not_rated", reasons: ["unreadable_change"] } });
    expect(doneFacts(binary)).toEqual([{ text: "212 files" }, { text: "checks 3/3" }, { text: "risk not rated", mark: { symbol: "?", tone: "muted", word: "unknown" } }]);
  });

  it("says nothing of change or risk for an item that changed nothing or has none recorded", () => {
    expect(doneFacts(withRisk({ change: { files: 0 } }))).toEqual([{ text: "checks 3/3" }]);
    expect(doneFacts(withRisk({}))).toEqual([{ text: "checks 3/3" }]);
    expect(factsOf(item({ state: "failed", steps: [step("Build", "failed", { detail: "x" })], change: { files: 3, added: 1, removed: 1 } })).map((fact) => fact.text)).toEqual(["x", "stopped at Build, step 1 of 1"]);
  });
});

describe("doneFacts: an answer that needed no change", () => {
  it("is 0 files, not the checks that never ran", () => {
    const answer = { headline: "x", source: "headline", points: [], morePoints: 0, bodyBytes: 1, noChange: true };
    const answered = item({ outcome: { kind: "no_action_needed", at: 1 }, steps: [step("Plan", "stopped", { attempts: [{ attempt: 1, result: "passed", checks: [], said: answer }] } as never)] } as never);
    expect(doneFacts(answered)).toEqual([{ text: "0 files" }]);
    expect(doneFacts(item())).toEqual([{ text: "no checks" }]);
  });
});

describe("factsOf", () => {
  it("gives the facts of a done or failed item and none for another", () => {
    expect(factsOf(item())).toEqual([{ text: "no checks" }]);
    expect(factsOf(item({ state: "failed", steps: [step("Build", "failed", { detail: "x" })] })).map((fact) => fact.text)).toEqual(["x", "stopped at Build, step 1 of 1"]);
    expect(factsOf(item({ state: "running" }))).toEqual([]);
    expect(factsOf(item({ state: "stopped" }))).toEqual([]);
  });
});

describe("onDiskFacts", () => {
  const texts = (onDisk: object | undefined) => onDiskFacts({ onDisk } as never).map((fact) => fact.text);

  it("says the commits and files not committed, then the worktree with its branch", () => {
    expect(texts({ worktree: { branch: "tokama/00000021", commits: 1, uncommittedFiles: 3 }, readCopies: [] })).toEqual(["1 commit · 3 files not committed", "worktree kept · tokama/00000021"]);
    expect(texts({ worktree: { branch: "tokama/00000021", commits: 2, uncommittedFiles: 0 }, readCopies: [] })).toEqual(["2 commits", "worktree kept · tokama/00000021"]);
    expect(texts({ worktree: { branch: "tokama/00000021", commits: 0, uncommittedFiles: 1 }, readCopies: [] })).toEqual(["1 file not committed", "worktree kept · tokama/00000021"]);
  });

  it("says no changes for a worktree that was read and is clean, and nothing of changes when they could not be read", () => {
    expect(texts({ worktree: { branch: "tokama/00000020", commits: 0, uncommittedFiles: 0 }, readCopies: [] })).toEqual(["no changes", "worktree kept · tokama/00000020"]);
    expect(texts({ worktree: { branch: "tokama/00000020" }, readCopies: [] })).toEqual(["worktree kept · tokama/00000020"]);
  });

  it("says only the read copies kept when there is no worktree, one or many, and adds them after the worktree", () => {
    const copy = (repoId: string) => ({ repoId, reason: "changed", files: 2 });
    expect(texts({ readCopies: [copy("payments-api")] })).toEqual(["1 read copy kept"]);
    expect(texts({ readCopies: [copy("payments-api"), copy("ledger")] })).toEqual(["2 read copies kept"]);
    expect(texts({ worktree: { branch: "tokama/00000020", commits: 0, uncommittedFiles: 0 }, readCopies: [copy("payments-api")] })).toEqual(["no changes", "worktree kept · tokama/00000020", "1 read copy kept"]);
  });

  it("says nothing when nothing is left", () => {
    expect(texts(undefined)).toEqual([]);
    expect(texts({ readCopies: [] })).toEqual([]);
  });
});

describe("stoppedAtWords", () => {
  it("names the step the item stopped in, and nothing for an item with no step", () => {
    expect(stoppedAtWords(item({ state: "stopped", steps: [step("Plan", "passed"), step("Build", "stopped"), step("Verify", "pending")] }))).toBe("stopped at Build, step 2 of 3");
    expect(stoppedAtWords(item({ state: "stopped" }))).toBeUndefined();
  });
});
