// What Tokama measured about a finished item, as short facts: the checks that passed, where a
// failed item stopped and why. The list rows and kanban cards show the facts as parts, with a
// symbol for what is not normal; the notifier says the same in words only. Type imports only: the
// renderer and the main process both use this file.
import type { AttemptSummary, ItemRecord, StepRecord } from "@tokama/core";
import { answeredNoChange } from "./item-said.js";
import { changeText, RISK_MARKS, riskBanner, riskWords } from "./risk-words.js";

type FactItem = Pick<ItemRecord, "kind" | "steps" | "outcome"> & Partial<Pick<ItemRecord, "change" | "risk">>;

/** A symbol for a fact that is not normal, with its word for screen readers. */
export interface FactMark {
  readonly symbol: "✕" | "!" | "?";
  readonly tone: "fail" | "warn" | "muted";
  readonly word: string;
}

/** One part of a facts line. The text is always words; a fact that is not normal also has a mark. */
export interface Fact {
  readonly text: string;
  readonly mark?: FactMark;
}

const FAILED_MARK: FactMark = { symbol: "✕", tone: "fail", word: "failed" };

export interface Checks {
  readonly passed: number;
  readonly total: number;
}

/** For each step, its latest attempt that ran checks, with the step. An earlier attempt of a step is not listed. */
export function checkAttempts(item: Pick<ItemRecord, "steps">): { readonly step: StepRecord; readonly attempt: AttemptSummary }[] {
  return item.steps.flatMap((step) => {
    const latest = step.attempts?.findLast((attempt) => attempt.checks.length > 0);
    return latest === undefined ? [] : [{ step, attempt: latest }];
  });
}

/**
 * The checks of an item: the checks of each step's latest attempt that ran any, added up.
 * Undefined when no step recorded a check, as for an item from before checks were recorded.
 */
export function checksOf(item: Pick<ItemRecord, "steps">): Checks | undefined {
  const latest = checkAttempts(item).flatMap(({ attempt }) => attempt.checks);
  return latest.length === 0 ? undefined : { passed: latest.filter((check) => check.passed).length, total: latest.length };
}

const checksText = (checks: Checks): string => `checks ${checks.passed}/${checks.total}`;

/** "checks 3/3 passed", or undefined when there were none. */
export function checksWords(item: Pick<ItemRecord, "steps">): string | undefined {
  const checks = checksOf(item);
  return checks === undefined ? undefined : `${checksText(checks)} passed`;
}

/**
 * A done item in words, for a banner: "Done in 9 min · checks 3/3 passed. Ready to merge or open a PR."
 * A risk that is not low comes last: "· risk high: changes dependencies, no review".
 * `took` is the time already worded; `ready` is whether Merge is offered.
 */
export function finishedLine(item: Pick<ItemRecord, "steps" | "outcome"> & Partial<Pick<ItemRecord, "change" | "risk">>, took: string, ready: boolean): string {
  const checks = checksWords(item);
  const risk = riskBanner(item);
  const next = ready ? " Ready to merge or open a PR." : item.outcome?.detail === undefined ? "" : ` ${item.outcome.detail}`;
  return `Done in ${took}${checks === undefined ? "" : ` · ${checks}`}${risk === undefined ? "" : ` · ${risk}`}.${next}`;
}

/** The part for the checks: plain when all passed, with a ✕ when some did not. */
function checksFact(checks: Checks): Fact {
  return checks.passed === checks.total ? { text: checksText(checks) } : { text: checksText(checks), mark: FAILED_MARK };
}

/** The part for the risk: plain when low; "! risk high · changes dependencies, no review" and "? risk not rated" carry their symbol. */
function riskFact(item: Pick<ItemRecord, "risk"> & Partial<Pick<ItemRecord, "change">>): Fact | undefined {
  const words = riskWords(item);
  if (words === undefined) return undefined;
  if (words.level === "low") return { text: "risk low" };
  return words.level === "high" ? { text: `risk high · ${words.first}`, mark: RISK_MARKS.high } : { text: "risk not rated", mark: RISK_MARKS.not_rated };
}

/**
 * The facts of a done item: what it changed, its checks (or that it had none) and its risk. An
 * investigation has no checks to name, and an item that changed nothing says nothing of change or risk.
 */
export function doneFacts(item: FactItem): Fact[] {
  // An answer that needed no change changed nothing: that is its one fact.
  if (answeredNoChange(item)) return [{ text: "0 files" }];
  const checks = checksOf(item);
  const change = item.change !== undefined && item.change.files > 0 ? { text: changeText(item.change) } : undefined;
  const checked = checks !== undefined ? checksFact(checks) : item.kind === "task" ? { text: "no checks" } : undefined;
  return [change, checked, riskFact(item)].filter((fact) => fact !== undefined);
}

interface Failure {
  /** Where the item stopped, e.g. "Build, step 2 of 3"; undefined when it has no step. */
  readonly at: string | undefined;
  /** Why, e.g. "pnpm test failed 3 times"; undefined when nothing says. */
  readonly cause: string | undefined;
}

/** The step a failed item stopped at: the one that failed, else the one it was in. */
function stoppedStep(item: Pick<ItemRecord, "steps">): number {
  const failed = item.steps.findIndex((step) => step.state === "failed");
  return failed === -1 ? item.steps.findIndex((step) => step.state !== "passed") : failed;
}

function failureOf(item: FactItem): Failure {
  const index = stoppedStep(item);
  const step = item.steps[index];
  if (step === undefined) return { at: undefined, cause: item.outcome?.detail };
  const at = `${step.name}, step ${index + 1} of ${item.steps.length}`;
  const check = step.attempts?.at(-1)?.checks.find((candidate) => !candidate.passed)?.command;
  // A stopped step's own detail is the bare word "stopped"; the reason is the item's outcome, whose "Stopped: " prefix the "Stopped at" before it already says.
  if (check === undefined) return { at, cause: step.state === "stopped" ? (item.outcome?.detail?.replace(/^Stopped:\s*/, "") ?? step.detail) : (step.detail ?? item.outcome?.detail) };
  // How often this check failed, not how often the step ran: another check may have failed in an earlier attempt.
  const times = step.attempts?.filter((attempt) => attempt.checks.some((candidate) => candidate.command === check && !candidate.passed)).length ?? 0;
  return { at, cause: `${check} failed${times > 1 ? ` ${times} times` : ""}` };
}

/** The facts of a failed item: why, where it stopped, and its checks when one did not pass. */
export function failedFacts(item: FactItem): Fact[] {
  const { at, cause } = failureOf(item);
  const checks = checksOf(item);
  return [
    ...(cause === undefined ? [] : [{ text: cause }]),
    ...(at === undefined ? [] : [{ text: `stopped at ${at}` }]),
    ...(checks === undefined || checks.passed === checks.total ? [] : [checksFact(checks)]),
  ];
}

/** The facts a row or card shows for an item: those of a done or failed one, none for any other. */
export function factsOf(item: FactItem & Pick<ItemRecord, "state">): Fact[] {
  if (item.state === "done") return doneFacts(item);
  return item.state === "failed" ? failedFacts(item) : [];
}

/** A stopped item in a few words, for a banner: "Stopped at Build, step 2 of 3". The stop is the cause, so none is repeated. */
export function stoppedLine(item: FactItem): string {
  const { at } = failureOf(item);
  return at === undefined ? "Stopped." : `Stopped at ${at}`;
}

/** Where an item stopped, for a row: "stopped at Build, step 2 of 3"; undefined when it has no step. */
export function stoppedAtWords(item: FactItem): string | undefined {
  const { at } = failureOf(item);
  return at === undefined ? undefined : `stopped at ${at}`;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * What a stopped item still has on disk, as the facts of its row: the commits and the files not
 * committed as read when it ended, the worktree with its branch, and the read copies kept. An item
 * that kept only read copies says only that. Empty when nothing is left.
 */
export function onDiskFacts(item: Pick<ItemRecord, "onDisk">): Fact[] {
  const { worktree, readCopies } = item.onDisk ?? { worktree: undefined, readCopies: [] };
  const copies = readCopies.length === 0 ? [] : [{ text: `${plural(readCopies.length, "read copy", "read copies")} kept` }];
  if (worktree === undefined) return copies;
  const read = [worktree.commits, worktree.uncommittedFiles].some((count) => count !== undefined);
  const changes = [
    worktree.commits === undefined || worktree.commits === 0 ? undefined : plural(worktree.commits, "commit", "commits"),
    worktree.uncommittedFiles === undefined || worktree.uncommittedFiles === 0 ? undefined : `${plural(worktree.uncommittedFiles, "file", "files")} not committed`,
  ].filter((part) => part !== undefined);
  return [...(read ? [{ text: changes.length === 0 ? "no changes" : changes.join(" · ") }] : []), { text: `worktree kept · ${worktree.branch}` }, ...copies];
}

/** A failed item in one sentence of words, for a banner: "Stopped at Build, step 2 of 3: pnpm test failed 3 times". */
export function failureLine(item: FactItem): string {
  const { at, cause } = failureOf(item);
  if (at === undefined) return cause ?? "Stopped.";
  return cause === undefined ? `Stopped at ${at}` : `Stopped at ${at}: ${cause}`;
}
