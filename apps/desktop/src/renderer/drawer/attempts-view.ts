// How an item got to its result, as plain data: the measured line ("3 Build attempts · 2 reviews ·
// checks failed on attempt 1, passed on 2 and 3 · 16 m · 42 % of the tokens went to retries"; a
// follow-up or a reply is told as such, never as an attempt or a retry),
// one row per ended attempt of every agent step (why it ran, what its agent says, its checks, what
// it changed since the attempt before), and the grid of each check command over the attempts. The
// numbers are Tokama's; the words in `says` are the agent's. A step that ran once makes no view.
// Pure functions, tested without React.
import type { AttemptSummary, ItemRecord, ItemUsage, Setup, StepRecord } from "@tokama/core";
import { changeText } from "../../shared/risk-words.js";
import { formatDuration } from "../format/duration.js";
import { type Mark, markOf } from "../ui/status.js";
import { stepAgent } from "./describe.js";

/** More rows than this show the first, the last four and a "N more" button. */
export const MAX_ROWS_SHOWN = 6;
const LAST_ROWS_SHOWN = 4;

const MARKS = { passed: markOf("passed"), failed: markOf("failed"), notRun: markOf("unknown", "not run"), runFailed: markOf("run_failed"), asked: markOf("asked"), noChange: markOf("no_change") } as const;

const list = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const isReviewer = (step: Pick<StepRecord, "doneWhen">): boolean => step.doneWhen === "reviewer approves";
const counted = (attempt: AttemptSummary): boolean => attempt.result !== "run_failed" && attempt.result !== "asked" && attempt.result !== "no_change";

/**
 * The attempts of a step that belong to a follow-up: the one that answers the engineer's question about
 * the findings, and every attempt that answers a question the agent asked inside it. An answer after a
 * rework is not one of them. The usage report applies the same rule to its runs and retries. Each
 * is mapped to the number of its follow-up (1, 2, ...): a question that ran again, and the answers to
 * what the agent asked inside it, share one number.
 */
export function followUpAttempts(attempts: readonly AttemptSummary[]): ReadonlyMap<number, number> {
  const found = new Map<number, number>();
  const numbers = new Map<string, number>();
  for (const { attempt, reply } of [...attempts].sort((a, b) => a.attempt - b.attempt)) {
    if (reply?.followUp === true) {
      const key = reply.decisionId ?? `attempt ${attempt}`;
      if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
      found.set(attempt, numbers.get(key)!);
    } else if (reply !== undefined && found.has(reply.toAttempt)) found.set(attempt, found.get(reply.toAttempt)!);
  }
  return found;
}

/** Where a check result is shown in full: the Checks tab, on that step's attempt. */
export interface ChecksAt {
  readonly stepIndex: number;
  readonly attempt: number;
}

export interface AttemptRow {
  readonly key: string;
  /** "Build 2": the step and the attempt's number in it. */
  readonly name: string;
  /** Why it ran, in words: "first run", "checks failed", "Reviewer asked for changes", "your note". */
  readonly why: string;
  /** A run that failed (quota, crash) or an attempt that asked a question: grey, and says it did not count. The other fields are absent. */
  readonly runFailed?: { readonly mark: Mark; readonly text: string };
  /** An attempt that asked a question: what its agent asked, under "<Agent> asks". */
  readonly asks?: { readonly agent: string; readonly text: string };
  /** The row between the question and the run that went on: what the engineer answered. The other fields are absent. */
  readonly answer?: string;
  /** What the agent says: the line it wrote about this run, under "<Agent> says". */
  readonly says?: { readonly agent: string; readonly text: string };
  /** The checks of this attempt, measured by Tokama. */
  readonly checks?: { readonly mark: Mark; readonly text: string; readonly at: ChecksAt };
  /** What this attempt changed in the files, counted by Tokama. */
  readonly changed?: string;
  /** A review has no checks and changes no files: the row says so. */
  readonly reviewNote?: string;
}

export interface GridCell {
  readonly mark: Mark;
  /** Absent for a command the attempt did not run. */
  readonly at?: ChecksAt;
}

export interface ChecksGrid {
  readonly columns: readonly { readonly key: string; readonly name: string }[];
  readonly rows: readonly { readonly command: string; readonly cells: readonly GridCell[] }[];
}

export interface AttemptsView {
  /** The measured line under the card; the attempts open from it. */
  readonly line: string;
  readonly rows: readonly AttemptRow[];
  readonly grid: ChecksGrid | undefined;
}

interface Entry {
  readonly stepIndex: number;
  readonly step: StepRecord;
  readonly attempt: AttemptSummary;
  readonly name: string;
}

/** Every ended attempt of every agent step, oldest first. */
function entriesOf(item: ItemRecord): Entry[] {
  const found = item.steps.flatMap((step, stepIndex) =>
    step.agentId === undefined ? [] : (step.attempts ?? []).filter((attempt) => attempt.result !== undefined).map((attempt) => ({ stepIndex, step, attempt, name: `${step.name} ${attempt.attempt}` })),
  );
  return found.sort((a, b) => (a.attempt.startedAt ?? 0) - (b.attempt.startedAt ?? 0) || a.stepIndex - b.stepIndex || a.attempt.attempt - b.attempt.attempt);
}

/** Whether any agent step ran more than once: a run that failed counts, so a row that says it did not count is never hidden. */
export const ranAgain = (item: Pick<ItemRecord, "steps">): boolean => item.steps.some((step) => step.agentId !== undefined && (step.attempts?.filter((attempt) => attempt.result !== undefined).length ?? 0) > 1);

/**
 * The checks shown for an attempt: its own, or, for a step whose checks are a step of their own
 * right after it, those of the same-numbered counted attempt of that step.
 */
function checksFor(item: ItemRecord, entry: Entry): { readonly checks: readonly AttemptSummary["checks"][number][]; readonly at: ChecksAt } | undefined {
  if (isReviewer(entry.step) || !counted(entry.attempt)) return undefined;
  if (entry.attempt.checks.length > 0) return { checks: entry.attempt.checks, at: { stepIndex: entry.stepIndex, attempt: entry.attempt.attempt } };
  const next = item.steps[entry.stepIndex + 1];
  if (next === undefined || next.agentId !== undefined) return undefined;
  const nth = (entry.step.attempts ?? []).filter(counted).findIndex((attempt) => attempt.attempt === entry.attempt.attempt);
  const paired = (next.attempts ?? []).filter(counted)[nth];
  return paired === undefined || paired.checks.length === 0 ? undefined : { checks: paired.checks, at: { stepIndex: entry.stepIndex + 1, attempt: paired.attempt } };
}

const deltaText = (delta: NonNullable<AttemptSummary["delta"]>): string => {
  if (delta.files === 0) return "no files changed";
  if (delta.unreadable === "binary_only") return `${plural(delta.files, "file")} · binary, no line counts`;
  if (delta.unreadable === "too_large") return `${plural(delta.files, "file")} · too many files to count lines`;
  return changeText(delta);
};

function whyOf(entry: Entry, before: Entry | undefined, reviewer: string): string {
  // A review follows the work it reviews.
  if (isReviewer(entry.step)) return before === undefined ? "first run" : `after ${before.name}`;
  // The run after a question: the answer went into the same session, or into a new one that was told the question too.
  if (entry.attempt.reply?.followUp === true) {
    const session = entry.attempt.reply.sameSession ? "same session" : "new session, with the findings and your question";
    return entry.attempt.result === "passed" ? `answered · ${session} · added to the findings` : `follow-up · ${session}`;
  }
  if (entry.attempt.reply !== undefined) return entry.attempt.reply.sameSession ? "your answer · same session" : "your answer · new session, with your answer";
  switch (entry.attempt.why) {
    case "first":
      return "first run";
    case "checks_failed":
      return "checks failed";
    case "setup_failed":
      return "setup failed";
    case "changes_requested":
      return `${reviewer} asked for changes`;
    case "your_note":
      return "your note";
    case "your_answer":
      return "your answer";
    case undefined:
      // A later run that no feedback explains: a retry the engineer asked for.
      return entry.attempt.attempt === 1 ? "first run" : "ran again";
  }
}

function saysOf(entry: Entry, agent: string): AttemptRow["says"] {
  const said = entry.attempt.said;
  if (said === undefined) return undefined;
  if (isReviewer(entry.step)) {
    const asked = (said.review?.mustFix.length ?? 0) + (said.review?.moreMustFix ?? 0);
    const first = said.review?.mustFix[0]?.what;
    if (entry.attempt.result === "passed") return { agent, text: "Approved." };
    return { agent, text: asked === 0 ? said.headline : `Asked for ${plural(asked, "change")}${first === undefined ? "" : `: ${first}`}` };
  }
  // A later run's own line says what it changed; the first run (or an agent that left the line out) says it in its headline.
  return { agent, text: said.since ?? said.headline };
}

function checksText(checks: readonly AttemptSummary["checks"][number][], commands: readonly string[]): { readonly mark: Mark; readonly text: string } {
  const passed = checks.filter((check) => check.passed).length;
  const failed = checks.filter((check) => !check.passed).map((check) => check.command);
  const notRun = commands.filter((command) => !checks.some((check) => check.command === command));
  const parts = [`${passed} of ${checks.length} check ${checks.length === 1 ? "command" : "commands"} passed`, ...(failed.length > 0 ? [`${list.format(failed)} failed`] : []), ...(notRun.length > 0 ? [`${list.format(notRun)} not run`] : [])];
  return { mark: failed.length > 0 ? MARKS.failed : MARKS.passed, text: parts.join(" · ") };
}

/**
 * "checks failed on attempt 1, passed on 2 and 3"; undefined when every attempt that ran checks
 * passed. When more than one step ran checks the attempts carry their step's name ("Build 1",
 * "Add tests 1"), because their numbers alone would mix the steps.
 */
function checksStory(rows: readonly { readonly name: string; readonly attempt: number; readonly passed: boolean }[], named: boolean): string | undefined {
  const label = (row: { readonly name: string; readonly attempt: number }) => (named ? row.name : String(row.attempt));
  const failed = rows.filter((row) => !row.passed).map(label);
  const passed = rows.filter((row) => row.passed).map(label);
  if (failed.length === 0) return undefined;
  if (passed.length === 0) return failed.length === 1 ? `checks failed on ${named ? "" : "attempt "}${failed[0]}` : failed.length === 2 ? "checks failed on both" : `checks failed on all ${failed.length}`;
  return `checks failed on ${named ? "" : failed.length === 1 ? "attempt " : "attempts "}${list.format(failed)}, passed on ${list.format(passed)}`;
}

/** The share of the item's tokens that went to attempts that ran a step again, rounded; 0 when the usage does not say. A follow-up or a reply is not in it: the usage leaves those out. */
const retryShare = (usage: ItemUsage | undefined): number => Math.round((usage?.retries ?? []).reduce((sum, retry) => sum + retry.tokensPercent, 0));

function lineOf(item: ItemRecord, entries: readonly Entry[], usage: ItemUsage | undefined, checked: readonly { readonly name: string; readonly attempt: number; readonly passed: boolean }[], named: boolean): string {
  // An attempt that belongs to a follow-up (its answer, or the answer to a question asked inside it) is no attempt at the step's work.
  const followUpsOf = new Map(item.steps.map((step) => [step, followUpAttempts(step.attempts ?? [])] as const));
  const isFollowUp = (entry: Entry): boolean => followUpsOf.get(entry.step)?.has(entry.attempt.attempt) === true;
  // The steps that ran more than once, and every review: "3 Build attempts · 2 reviews".
  const runs = item.steps.flatMap((step) => {
    const ran = entries.filter((entry) => entry.step === step && counted(entry.attempt) && !isFollowUp(entry)).length;
    if (ran === 0 || (ran < 2 && !isReviewer(step))) return [];
    return [isReviewer(step) ? plural(ran, "review") : `${ran} ${step.name} ${ran === 1 ? "attempt" : "attempts"}`];
  });
  const total = entries.reduce((sum, entry) => sum + (entry.attempt.durationMs ?? 0), 0);
  const share = retryShare(usage);
  const runFailures = entries.filter((entry) => entry.attempt.result === "run_failed").length;
  const questions = entries.filter((entry) => entry.attempt.result === "asked").length;
  const empty = entries.filter((entry) => entry.attempt.result === "no_change").length;
  const followUps = entries.filter((entry) => counted(entry.attempt) && isFollowUp(entry)).length;
  // Every answer counts, whatever became of the attempt it started: one that asked again or changed nothing was still sent an answer.
  // An answer that was run again counts once, as the rows show it once.
  const replies = new Set(entries.flatMap((entry) => (entry.attempt.reply === undefined || isFollowUp(entry) ? [] : [`${entry.stepIndex}:${entry.attempt.reply.decisionId ?? entry.attempt.reply.toAttempt}`]))).size;
  // A note is Request changes: it has no reply, whatever came of the attempt it started.
  // A note whose run failed and was retried gives the next attempt the same why: that attempt is the same note.
  const notes = entries.filter((entry, index) => {
    if (entry.attempt.why !== "your_note" || entry.attempt.reply !== undefined) return false;
    const before = entries.slice(0, index).findLast((other) => other.step === entry.step);
    return !(before?.attempt.result === "run_failed" && before.attempt.why === "your_note" && before.attempt.reply === undefined);
  }).length;
  return [...runs, runFailures > 0 ? `${plural(runFailures, "run")} failed` : undefined, questions > 0 ? plural(questions, "question") : undefined, replies > 0 ? plural(replies, "reply", "replies") : undefined, notes > 0 ? plural(notes, "note") : undefined, followUps > 0 ? plural(followUps, "follow-up") : undefined, empty > 0 ? `${plural(empty, "run")} changed nothing` : undefined, checksStory(checked, named), total > 0 ? formatDuration(total, "coarse") : undefined, share > 0 ? `${share} % of the tokens went to retries` : undefined].filter((part) => part !== undefined).join(" · ");
}

/** What an item that ran a step more than once shows under its result: the line, the attempts and the grid. Undefined when no step ran twice. */
export function attemptsView(item: ItemRecord, setup: Setup | undefined, usage: ItemUsage | undefined): AttemptsView | undefined {
  if (!ranAgain(item)) return undefined;
  const entries = entriesOf(item);
  const agents = setup?.agents ?? [];
  const reviewer = entries.findLast((entry) => isReviewer(entry.step));
  const reviewerName = reviewer === undefined ? "The reviewer" : stepAgent(reviewer.step, agents).name;
  const base = setup?.repos.find((repo) => repo.id === item.repoIds[0])?.baseBranch;
  const commands = [...new Set(entries.flatMap((entry) => checksFor(item, entry)?.checks.map((check) => check.command) ?? []))];
  // The last row that changed files: a row's change is "against <base>" until a row has changed some, then "since <that row>".
  let changedBy: Entry | undefined;
  const rows: AttemptRow[] = [];
  const answered = new Set<string>();
  const grid: { entry: Entry; checks: readonly AttemptSummary["checks"][number][]; at: ChecksAt }[] = [];
  entries.forEach((entry, index) => {
    const agent = stepAgent(entry.step, agents).name;
    const why = whyOf(entry, entries.slice(0, index).findLast((before) => !isReviewer(before.step)), reviewerName);
    const key = `${entry.stepIndex}:${entry.attempt.attempt}`;
    // The engineer's answer sits between the question and the run that carried it on, and stays there once that run ended.
    // A retry of a reply that did not run carries the same answer: it shows once.
    const reply = entry.attempt.reply;
    const answerKey = reply === undefined ? undefined : `${entry.stepIndex}:${reply.decisionId ?? reply.toAttempt}`;
    if (reply?.note !== undefined && answerKey !== undefined && !answered.has(answerKey)) {
      answered.add(answerKey);
      rows.push({ key: `${key}:answer`, name: "You", why: reply.followUp === true ? "asked · follow-up" : "answered", answer: reply.note });
    }
    if (entry.attempt.result === "asked") {
      const asked = entry.attempt.said?.asks;
      const question = asked === undefined ? undefined : asked.questions.length > 1 ? `${asked.questions[0]!.title} (+ ${asked.questions.length - 1} more)` : asked.questions[0]!.title;
      rows.push({ key, name: entry.name, why, ...(question !== undefined && { asks: { agent, text: question } }), runFailed: { mark: MARKS.asked, text: "asked a question · changed no file · does not count as an attempt" } });
      return;
    }
    if (entry.attempt.result === "no_change") {
      rows.push({ key, name: entry.name, why, runFailed: { mark: MARKS.noChange, text: "changed nothing · no checks ran · does not count as an attempt" } });
      return;
    }
    if (!counted(entry.attempt)) {
      const reason = entry.attempt.detail ?? entry.attempt.failure?.replaceAll("_", " ") ?? "the run failed";
      rows.push({ key, name: entry.name, why, runFailed: { mark: MARKS.runFailed, text: `run failed: ${reason} · does not count as an attempt` } });
      return;
    }
    const says = saysOf(entry, agent);
    const found = checksFor(item, entry);
    if (found !== undefined) grid.push({ entry, ...found });
    const { delta } = entry.attempt;
    let changed: string | undefined;
    if (delta !== undefined) {
      const against = changedBy === undefined ? `against ${base ?? "the base commit"}` : `since ${changedBy.name}`;
      changed = `${deltaText(delta)}${delta.files === 0 ? "" : ` · ${against}`}`;
      if (delta.files > 0 || delta.unreadable !== undefined) changedBy = entry;
    }
    rows.push({
      key,
      name: entry.name,
      why,
      ...(says !== undefined && { says }),
      ...(found !== undefined && { checks: { ...checksText(found.checks, commands), at: found.at } }),
      ...(changed !== undefined && { changed }),
      ...(isReviewer(entry.step) && { reviewNote: "a review runs no checks and changes no files" }),
    });
  });
  const checked = grid.map(({ entry, checks }) => ({ name: entry.name, attempt: entry.attempt.attempt, passed: checks.every((check) => check.passed) }));
  const named = new Set(grid.map(({ entry }) => entry.stepIndex)).size > 1;
  const columns = grid.map(({ entry }) => ({ key: `${entry.stepIndex}:${entry.attempt.attempt}`, name: entry.name }));
  return {
    line: lineOf(item, entries, usage, checked, named),
    rows,
    grid:
      grid.length < 2
        ? undefined
        : {
            columns,
            rows: commands.map((command) => ({
              command,
              cells: grid.map(({ checks, at }): GridCell => {
                const ran = checks.find((check) => check.command === command);
                return ran === undefined ? { mark: MARKS.notRun } : { mark: ran.passed ? MARKS.passed : MARKS.failed, at };
              }),
            })),
          },
  };
}

/** The rows shown while the block is not fully open: the first, the last four, and how many are hidden between them. */
export function shownRows<T>(rows: readonly T[], all: boolean): { readonly head: readonly T[]; readonly hidden: number; readonly tail: readonly T[] } {
  if (all || rows.length <= MAX_ROWS_SHOWN) return { head: rows, hidden: 0, tail: [] };
  return { head: rows.slice(0, 1), hidden: rows.length - 1 - LAST_ROWS_SHOWN, tail: rows.slice(-LAST_ROWS_SHOWN) };
}
