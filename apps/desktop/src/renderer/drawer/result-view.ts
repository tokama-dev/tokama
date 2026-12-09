// What the result card on an ended item says, as plain data: the agent's words (its headline, in
// one of three sizes, or the first lines of its output), why the item stopped when it did not
// finish, and the fact rows Checked, Reviewed and Sent out, each from the item's own record. A
// fact that is normal is grey text; only ✕ and ! carry a colour, and every mark has a word for
// screen readers. A row with nothing to say is left out, except where its absence is the news
// ("– Quick change has no review step"). Pure functions, tested without React.
import type { AgentSummary, ItemRecord, Setup, StepRecord } from "@tokama/core";
import { checkAttempts, checksOf, failureLine, stoppedLine } from "../../shared/item-facts.js";
import { openedText, shortCommit } from "../../shared/item-reads.js";
import { answeredNoChange, findingsEndOf, latestAttemptOf, readTag, saidOf } from "../../shared/item-said.js";
import { type FindingsView, FOLLOW_UP_LIMIT, followUp, leadingFindings, pointCount } from "../../shared/said-summary.js";
import { changeText, RISK_MARKS, riskWords, touchesText } from "../../shared/risk-words.js";
import { agentInfo, itemHasDiff } from "../agent/agent-info.js";
import { backendOf } from "../brand/backends/index.js";
import { type Mark, markOf } from "../ui/status.js";
import { bytesText, discardedLine } from "./attempt-view.js";
import { launchOf, stepAgent, workflowName } from "./describe.js";
import { unit } from "./log-view.js";

/**
 * A reply without points has "more to read" from this size on: about 60 words, at the 6 to 7
 * bytes a word of English takes. Below it the headline is the whole output.
 */
const LONG_BODY_BYTES = 400;

/** The marks of the rows, from the status table. The card colours only ✕ and !: a normal fact is grey. */
export const MARKS = {
  ok: markOf("passed"),
  fail: markOf("failed"),
  warn: markOf("warning"),
  none: markOf("unknown", "none"),
  sent: markOf("pull_request", "sent out"),
  notStarted: markOf("unknown", "not started"),
} as const;

/** A grey point under a row that says something stayed off, not that something went wrong: its words, a hint, and where the person can change it. */
export interface ResultNote {
  readonly mark: Mark;
  readonly text: string;
  /** The hint on the point. */
  readonly hint: string;
  /** The repo whose Edit repo the point links to, on the switch; absent when nothing there can change it or the repo is gone, and the point then has no link. */
  readonly repoId?: string;
}

/** Why the engine recorded a repo MCP server as left out of a call. */
type LeftOutReason = NonNullable<NonNullable<ItemRecord["steps"][number]["attempts"]>[number]["repoServersSkipped"]>[number]["reason"];

export interface ResultRow {
  readonly key: "read" | "checked" | "reviewed" | "changed" | "setup" | "sent" | "ownSetup" | "risk" | "ran";
  readonly label: string;
  readonly mark?: Mark;
  readonly text: string;
  /** The words "check commands" in the text open the Checks tab, where the commands Tokama ran are. */
  readonly checksLink?: true;
  /** A row that says no checks ran offers to add them, where the repo lists its check commands. */
  readonly addChecks?: true;
  /** One line per repo, under the text: the repos read, and what was opened in each. */
  readonly repoLines?: readonly string[];
  /** Lines that raise a point, under the text, each with a ! and its word: they say what the reader may want to check, never what the content was. */
  readonly points?: readonly string[];
  /** Grey points under the row, after the `points`, one of which can link to a screen where the person changes what it says. */
  readonly notes?: readonly ResultNote[];
  /** A second line in mono: the commands that ran, the tool and model that reviewed. */
  readonly detail?: string;
  /** Risk reasons past the two the row names, shown behind "+N more". */
  readonly more?: readonly string[];
  /** What the row's label means, for a tooltip on it. */
  readonly help?: string;
}

/** What the step's agent said in its own words: a headline, the points it wrote, and how much more there is to read. */
export interface SaidWords {
  readonly kind: "said";
  readonly agent: string;
  readonly stepIndex: number;
  readonly headline: string;
  readonly points: readonly string[];
  /** Points the agent wrote past the ones carried. */
  readonly morePoints: number;
  /** A must-read: "6 min read". The card then offers the reader and does not shorten anything. */
  readonly read: string | undefined;
  /** The size of the output ("2.4 KB") when there is more than the card shows. */
  readonly more: string | undefined;
  /** Of a step's later attempt: the headline is about the whole change, or (the agent left its SINCE line out) only about its last run. Absent for a first attempt. */
  readonly scope?: "whole" | "last_run";
  /** The evidence and next step the agent wrote; the card shows them under the headline. Undefined for an old item or a reply without the lines. */
  readonly findings?: FindingsView | undefined;
}

/** The first lines of an output, for an agent that wrote no headline, as the engine kept them. */
export interface LinesWords {
  readonly kind: "lines";
  readonly agent: string;
  readonly stepIndex: number;
  readonly lines: readonly string[];
  readonly more: string | undefined;
}

/** An item that has no words of its agent at all: the card asks for the first lines of this attempt's output. */
export interface FetchWords {
  readonly kind: "fetch";
  readonly agent: string;
  readonly stepIndex: number;
  readonly attempt: number;
}

export type ResultWords = SaidWords | LinesWords | FetchWords;

/** What the Reviewer said in its own words, for a Reviewer that wrote points: shown after the Builder's words. */
export interface ReviewerWords {
  readonly agent: string;
  readonly stepIndex: number;
  readonly headline: string;
  readonly points: readonly string[];
  /** Points the Reviewer wrote past the ones carried. */
  readonly morePoints: number;
  /** The size of the whole review ("1.2 KB") when there is more than the card shows. */
  readonly more: string | undefined;
}

/** What one agent said about one of the engineer's notes, in its own claim and in Tokama's check of the place it named. */
export interface NoteLine {
  readonly agent: string;
  readonly mark: Mark;
  /** The word that always goes with the mark. */
  readonly word: "kept" | "not kept" | "did not answer";
  /** The place the agent named (file:line); undefined for an agent that did not answer or named none. */
  readonly where: string | undefined;
  /** What the agent said shows it there. */
  readonly what: string | undefined;
  /** Tokama's own check of `where`, in words; undefined when there is no place. */
  readonly place: string | undefined;
}

/** One note of the engineer, with the agents' lines about it. */
export interface NoteView {
  readonly number: number;
  readonly text: string;
  readonly givenAt: string;
  /** Set when the note is an answer to an agent's question, with the name of the agent that asked (undefined when its step is gone from the item); undefined for a Request changes note. */
  readonly answer: { readonly agent: string | undefined } | undefined;
  readonly lines: readonly NoteLine[];
  /** The note was over the notes limit and was not sent to any agent: `text` is Tokama's marker, not the note. */
  readonly leftOut: boolean;
}

export interface ResultView {
  /** Why an item that did not finish stopped, in Tokama's words: "Stopped at Build, step 2 of 3: pnpm test failed 3 times". */
  readonly failure: string | undefined;
  /** The mark in front of `failure`: ✕ for a failed item, ■ for one the engineer stopped. */
  readonly failureMark: Mark;
  readonly words: ResultWords | undefined;
  /** The last Reviewer's headline and points; undefined when no Reviewer ran or it wrote no points. */
  readonly reviewer?: ReviewerWords | undefined;
  /** The engineer's notes with what the agents said about each; undefined when the item has none. */
  readonly notes?: readonly NoteView[] | undefined;
  readonly rows: readonly ResultRow[];
  /** The card's heading when it is not "Result": "Done · no change needed". */
  readonly heading?: string;
}

const list = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const isReviewer = (step: Pick<StepRecord, "doneWhen">): boolean => step.doneWhen === "reviewer approves";

/** The latest ended attempt of an agent's step: the output that stands for it. */
const endedAttempt = (step: StepRecord): number | undefined => (step.agentId === undefined ? undefined : step.attempts?.findLast((attempt) => attempt.result !== undefined)?.attempt);

/** The step whose output stands for the item when its agent wrote no headline: the last worker that passed, else the last agent that ended an attempt. */
function outputStep(item: Pick<ItemRecord, "steps">): { readonly stepIndex: number; readonly attempt: number } | undefined {
  const find = (accept: (step: StepRecord) => boolean) => {
    for (let stepIndex = item.steps.length - 1; stepIndex >= 0; stepIndex--) {
      const step = item.steps[stepIndex]!;
      const attempt = accept(step) ? endedAttempt(step) : undefined;
      if (attempt !== undefined) return { stepIndex, attempt };
    }
    return undefined;
  };
  return find((step) => step.state === "passed" && !isReviewer(step)) ?? find(() => true);
}

function wordsOf(item: ItemRecord, setup: Setup | undefined): ResultWords | undefined {
  const agents = setup?.agents ?? [];
  const found = saidOf(item);
  if (found !== undefined) {
    const { said, stepIndex } = found;
    const agent = stepAgent(item.steps[stepIndex]!, agents).name;
    const size = bytesText(said.bodyBytes);
    if (said.source === "first_lines") {
      return { kind: "lines", agent, stepIndex, lines: [said.headline, ...said.points], more: said.bodyBytes > 0 ? size : undefined };
    }
    const mustRead = said.readMinutes !== undefined;
    // A reply that is only the headline block has nothing more to read, whatever points it carries.
    const more = !mustRead && said.bodyBytes > 0 && (said.points.length + said.morePoints > 0 || said.bodyBytes >= LONG_BODY_BYTES);
    const findings = leadingFindings(said);
    // From a step's second attempt on the agent was asked for the whole change: its SINCE line says it did. An attempt that was asked and wrote none is about its last run only.
    const asked = item.steps[stepIndex]!.attempts?.some((attempt) => attempt.attempt < found.attempt && attempt.result !== undefined && attempt.result !== "run_failed" && attempt.result !== "asked" && attempt.result !== "no_change") === true;
    const scope = said.since !== undefined ? "whole" : asked ? "last_run" : undefined;
    return { kind: "said", agent, stepIndex, headline: said.headline, points: said.points, morePoints: said.morePoints, read: readTag(said), more: more ? size : undefined, ...(scope !== undefined && { scope }), ...(findings !== undefined && { findings }) };
  }
  const step = outputStep(item);
  return step === undefined ? undefined : { kind: "fetch", agent: stepAgent(item.steps[step.stepIndex]!, agents).name, ...step };
}

/** The words of the last Reviewer step's last verdict, only when it wrote points: a review with a headline alone is the Reviewed row's business. */
function reviewerWordsOf(item: ItemRecord, setup: Setup | undefined): ReviewerWords | undefined {
  const stepIndex = item.steps.findLastIndex(isReviewer);
  const step = item.steps[stepIndex];
  const said = step?.attempts?.findLast((attempt) => attempt.result !== undefined && attempt.result !== "run_failed")?.said;
  if (step === undefined || said === undefined || pointCount(said) === 0) return undefined;
  const agent = stepAgent(step, setup?.agents ?? []).name;
  return { agent, stepIndex, headline: said.headline, points: said.points, morePoints: said.morePoints, more: said.bodyBytes > 0 ? bytesText(said.bodyBytes) : undefined };
}

function checkedRow(item: ItemRecord, setup: Setup | undefined, described: boolean): ResultRow | undefined {
  const label = "Checked";
  // The item waits on a setup that failed before the checks: they were not run, which is neither passed nor failed.
  const notRun = item.decision?.setupFailed;
  if (notRun?.when === "checks") {
    return { key: "checked", label, mark: MARKS.warn, text: `Not checked · setup failed, ${notRun.checksNotRun} ${notRun.checksNotRun === 1 ? "check" : "checks"} did not run` };
  }
  const checks = checksOf(item);
  const latest = checkAttempts(item);
  if (checks !== undefined) {
    // What is counted is check commands (a test command, a lint command), not test cases.
    const counts = `${checks.passed} of ${checks.total} ${checks.total === 1 ? "check command" : "check commands"} passed`;
    if (checks.passed < checks.total) {
      const owner = latest.find(({ attempt }) => attempt.checks.some((check) => !check.passed))?.attempt;
      const failed = owner?.checks.find((check) => !check.passed);
      // A run that failed in its checks recorded the command that could not run or left a process: its exit code says nothing true, so only the command shows.
      const why = failed === undefined ? undefined : owner?.result === "run_failed" ? failed.command : `${failed.command} ${failed.exitCode === null ? "stopped by a signal" : `exit ${failed.exitCode}`}`;
      return { key: "checked", label, mark: MARKS.fail, text: counts, checksLink: true, ...(why !== undefined && { detail: why }) };
    }
    // The checks that decided it ran again after a failure: who ran them, and after which attempt.
    const last = latest.reduce((best, entry) => (entry.attempt.attempt > best.attempt.attempt ? entry : best));
    // Checks that are a step of their own follow the agent step they check: that step is named.
    const lastAt = item.steps.indexOf(last.step);
    const checked = last.step.agentId === undefined ? (item.steps.slice(0, lastAt).findLast((step) => step.agentId !== undefined) ?? last.step) : last.step;
    const retried = last.attempt.attempt > 1 ? ` · run by Tokama after ${checked.name} ${last.attempt.attempt}` : "";
    const commands = [...new Set(latest.flatMap(({ attempt }) => attempt.checks.map((check) => check.command)))];
    // Every command exited 0, yet an attempt that ran them failed and so did the item: the engine ends an attempt that way only when it stops the item for something a check did (it moved the branch, or the worktree's .git pointer). A tick would clear the run that did it. Any step's attempt counts, not only the latest one.
    // A run that failed after its checks passed (a check moved another branch, left a process running, or a later check could not run) is the same: the item waits on Retry or Stop, or was stopped there.
    if ((item.state === "failed" && latest.some(({ attempt }) => attempt.result === "failed")) || (item.state !== "done" && latest.some(({ attempt }) => attempt.result === "run_failed"))) {
      return { key: "checked", label, mark: MARKS.warn, text: `the item stopped during these checks · ${counts}`, checksLink: true, detail: commands.join(" · ") };
    }
    return { key: "checked", label, mark: MARKS.ok, text: `${counts}${retried}`, checksLink: true, detail: commands.join(" · ") };
  }
  if (!described) return undefined;
  // Findings are read, not checked: an approval is not a check, so no row says "passed" for it.
  if (item.kind === "investigation") return undefined;
  // A workflow that commits nothing has no checks to run before a commit: a row would warn about a step it does not have.
  if (item.commitsNothing === true) return undefined;
  // An item that ended early with nothing to change has nothing to check.
  if (item.outcome?.kind === "no_action_needed") return undefined;
  // A workflow whose last step you approve commits (the item does not record a template that finishes without a commit), and runs the repo's check commands before it asks; a repo with none says so, and offers to add some.
  // With "Commit by itself" on, the last step waits for checks instead, and a repo with none commits right after the agent.
  // The step before the commit (the last one that is not a reviewer step) runs the repo's checks, whatever it waits for.
  const beforeCommit = item.steps.findLast((step) => step.doneWhen !== "reviewer approves");
  if (beforeCommit !== undefined || (item.commitByItself === true && item.steps.at(-1)?.doneWhen === "checks pass")) {
    const repo = setup?.repos.find((candidate) => candidate.id === item.repoIds[0]);
    if (repo !== undefined && repo.checks.length === 0) return { key: "checked", label, mark: MARKS.warn, text: "No checks ran · this repo has no check commands", addChecks: true };
  }
  const workflowRuns = item.steps.some((step) => step.doneWhen === "checks pass") || beforeCommit !== undefined;
  if (!workflowRuns) return { key: "checked", label, mark: MARKS.warn, text: "This workflow runs no checks" };
  return item.state === "done" ? { key: "checked", label, mark: MARKS.warn, text: "No checks ran" } : { key: "checked", label, mark: MARKS.none, text: "Checks did not run" };
}

const PLACE_WORDS = { in_change: "place found, in the change", outside_change: "place found, outside the change", found: "place found", not_found: "place not found in the code" } as const;

const NOTE_MARKS = { kept: markOf("passed", "kept"), notKept: markOf("failed", "not kept"), none: markOf("pending", "did not answer") } as const;

/** The agent of the step an answer was given at, which is the agent that asked the question. */
function answeredAgent(item: Pick<ItemRecord, "steps">, givenAt: string, agents: readonly AgentSummary[]): string | undefined {
  const step = item.steps.find((candidate) => candidate.name === givenAt);
  return step === undefined ? undefined : stepAgent(step, agents).name;
}

/**
 * The notes of an item with the lines of each agent that was asked; undefined when the item has no
 * note, or no agent of the view was asked about any (a read-only item). `plan` is the plan approval,
 * which shows only the lines of the step that wrote the plan, and, given `planStep`, only those of
 * the step of that name (the planner slot is the latest plan of the item, which may be an earlier
 * step's); the change (the result card and the commit approval) shows the lines of the agents that
 * edited and reviewed.
 */
export function notesView(item: Pick<ItemRecord, "notes" | "steps">, setup: Setup | undefined, on: "plan" | "change" = "change", planStep?: string): readonly NoteView[] | undefined {
  const slotsOf = (note: NonNullable<ItemRecord["notes"]>[number]) => note.answers.filter((slot) => (slot.by === "planner") === (on === "plan") && (on === "change" || planStep === undefined || slot.step === planStep));
  if (item.notes === undefined || !item.notes.some((note) => slotsOf(note).length > 0)) return undefined;
  const agents = setup?.agents ?? [];
  return item.notes.map((note) => ({
    number: note.number,
    text: note.text,
    leftOut: note.leftOut === true,
    givenAt: note.givenAt,
    answer: note.source === "answer" ? { agent: answeredAgent(item, note.givenAt, agents) } : undefined,
    lines: slotsOf(note).map(({ agentId, answer }): NoteLine => {
      const agent = stepAgent({ agentId, data: "none" }, agents).name;
      if (answer === undefined) return { agent, mark: NOTE_MARKS.none, word: "did not answer", where: undefined, what: undefined, place: undefined };
      return { agent, mark: answer.kept ? NOTE_MARKS.kept : NOTE_MARKS.notKept, word: answer.kept ? "kept" : "not kept", where: answer.where, what: answer.what, place: answer.place === undefined ? undefined : PLACE_WORDS[answer.place] };
    }),
  }));
}

/** What the Reviewed row adds for an item with notes: the Reviewer said they were kept, or did not check them; nothing more when any agent said one was not kept (the Risk row says it). A note that was left out is counted as not sent. */
function reviewedNotesText(notes: ItemRecord["notes"]): string {
  if (notes === undefined || notes.length === 0) return "";
  const notKept = notes.some((note) => note.answers.some((slot) => slot.by !== "planner" && slot.answer?.kept === false));
  // A note that was left out went to no agent: the row says so, so "kept" is not read as covering it.
  const notSent = notes.filter((note) => note.leftOut === true).length;
  const sent = notSent === 0 ? "" : ` · ${notSent} ${notSent === 1 ? "note was" : "notes were"} not sent`;
  const answers = notes.filter((note) => note.leftOut !== true).map((note) => note.answers.find((slot) => slot.by === "reviewer")?.answer);
  if (notKept) return sent;
  return (answers.every((answer) => answer?.kept === true && answer.place !== undefined && answer.place !== "not_found") ? " · says your note was kept" : " · did not check your note") + sent;
}

export function reviewedRow(item: ItemRecord, setup: Setup | undefined, described: boolean): ResultRow | undefined {
  const label = "Reviewed";
  const at = item.steps.findLastIndex(isReviewer);
  if (at === -1) {
    // A read-only item has nothing to review; for others a missing review is said, so it is seen and not guessed.
    if (!described || item.kind === "investigation") return undefined;
    return { key: "reviewed", label, mark: MARKS.none, text: `${workflowName(item, setup)} has no review step` };
  }
  const step = item.steps[at]!;
  const name = stepAgent(step, setup?.agents ?? []).name;
  if (step.state === "passed") {
    const info = agentInfo(item, at, setup);
    const who = [info?.cliId === undefined ? undefined : backendOf(info.cliId).name, info?.model].filter((part) => part !== undefined);
    return { key: "reviewed", label, mark: MARKS.ok, text: `${name} approved${reviewedNotesText(item.notes)}`, ...(who.length > 0 && { detail: who.join(" · ") }) };
  }
  // A run that failed gave no verdict; the last attempt that did decides.
  const verdict = step.attempts?.findLast((attempt) => attempt.result !== undefined && attempt.result !== "run_failed" && attempt.result !== "asked");
  if (verdict?.result === "failed") return { key: "reviewed", label, mark: MARKS.warn, text: `${name} asked for changes` };
  return { key: "reviewed", label, mark: MARKS.none, text: "Review did not run" };
}

const SENT_PHRASE = { "repo-and-diff": "Code and diffs to", "summary-after-approval": "The summary you approved to", results: "Your text and earlier results to" } as const;

const SENT_HELP =
  "Beyond what Tokama put in the prompt, a cloud agent also gets the output of every command it runs and of every file it reads itself. Tokama counts them from the agent's live log: numbers only, never the content. A file the agent read through a shell command (cat, sed) is one of the commands; files read are those the agent opened with its own Read tool.";

/** What the agents of the sending steps reached on their own, added up over the attempts that were counted. */
interface Reach {
  commands: number;
  read: number;
  outsideFiles: number;
  outsideCommands: number;
  /** Ended attempts with no count (the engine restarted, or they ended before the log existed). */
  notCounted: number;
}

/** The output the agents of the sending steps sent on, as "plus the output of 12 commands and 4 files read"; undefined when there was none. */
function reachText(reach: Reach): string | undefined {
  const parts = [reach.commands > 0 ? unit(reach.commands, "command") : undefined, reach.read > 0 ? `${unit(reach.read, "file")} read` : undefined].filter((part) => part !== undefined);
  // Nothing counted says nothing: an older record has no counts, and a count of 0 is not a claim about its attempts.
  if (parts.length === 0) return undefined;
  return `plus the output of ${parts.join(" and ")}${reach.notCounted > 0 ? ` (${unit(reach.notCounted, "attempt")} not counted)` : ""}`;
}

/** The point that says files outside the repo were used, with counts by kind; undefined when none were. */
function outsidePoint(reach: Reach): string | undefined {
  const parts = [
    reach.outsideFiles > 0 ? `${unit(reach.outsideFiles, "path")} named in its file tools` : undefined,
    reach.outsideCommands > 0 ? `${unit(reach.outsideCommands, "command")} that ${reach.outsideCommands === 1 ? "names" : "name"} a file outside the repo` : undefined,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : `Files outside the repo · ${parts.join(" · ")}`;
}

/**
 * The grey points for the repo's own MCP servers that no step of the item started: the different names over all attempts,
 * counted by the reason the item recorded when each call began (the first one for a name), never by asking the repo again.
 * Switched off, and new or changed since the switch was turned on, link to Edit repo while the item's repo is still in the
 * setup: the person can change them there. A server Tokama could not check has no link: no switch starts it.
 */
function repoServersNotes(item: ItemRecord, setup: Setup | undefined, left: ReadonlyMap<string, LeftOutReason>): ResultNote[] {
  const reasons = [...left.values()];
  const counted = (...of: LeftOutReason[]) => reasons.filter((reason) => of.includes(reason)).length;
  const off = counted("off");
  const waiting = counted("not_approved", "changed");
  const unchecked = counted("unchecked");
  const repoId = item.repoIds[0];
  const where = repoId ?? "The repo";
  const link = repoId !== undefined && setup?.repos.some((repo) => repo.id === repoId) === true ? { repoId } : {};
  const notes: ResultNote[] = [];
  const verb = (count: number, one: string, many: string) => (count === 1 ? one : many);
  if (off > 0) {
    notes.push({
      mark: MARKS.notStarted,
      text: `Repo MCP servers not started (${off})`,
      hint: `${where} defines ${unit(off, "MCP server")}. ${verb(off, "It is", "They are")} switched off for this repo, so no step started ${verb(off, "it", "them")}. Your own MCP servers were not affected.`,
      ...link,
    });
  }
  if (waiting > 0) {
    notes.push({
      mark: MARKS.notStarted,
      text: `Repo MCP servers not started (${waiting}) · new or changed since you turned them on`,
      hint: `${where} defines ${unit(waiting, "MCP server")}. ${verb(waiting, "It is", "They are")} new or changed since you turned the repo's servers on, so no step started ${verb(waiting, "it", "them")}. Your own MCP servers were not affected.`,
      ...link,
    });
  }
  if (unchecked > 0) {
    notes.push({
      mark: MARKS.notStarted,
      text: `MCP servers Tokama could not check (${unchecked})`,
      hint: `${unit(unchecked, "MCP server")} could not be checked. ${verb(unchecked, "Its definition is", "Their definitions are")} hidden, so Tokama does not start ${verb(unchecked, "it", "them")} in a repo that defines Codex servers.`,
    });
  }
  return notes;
}

/** What left the machine, from the steps that ran: a step that never ran sent nothing, and a step that may send is always listed. */
function sentRow(item: ItemRecord, setup: Setup | undefined): ResultRow {
  const label = "Sent out";
  const agents = setup?.agents ?? [];
  const to = new Map<keyof typeof SENT_PHRASE, Set<string>>();
  const reach: Reach = { commands: 0, read: 0, outsideFiles: 0, outsideCommands: 0, notCounted: 0 };
  // Each name once over all attempts, with the reason of the first attempt that named it.
  const notStarted = new Map<string, LeftOutReason>();
  let counted = 0;
  for (const step of item.steps) {
    if (step.agentId === undefined || step.data === "none") continue;
    // A step that stopped at its approval question has no attempt: nothing was sent. A passed step with none is an old record.
    if ((step.attempts?.length ?? 0) === 0 && step.state !== "passed") continue;
    // A step that ran went where its tool sent it, whatever its agent is set to now (as `whereLine` does).
    const launch = launchOf(step);
    const agent = stepAgent(step, agents);
    const runsOn = launch === undefined ? agent.runsOn : launch.cliId === "ollama" ? "local" : "cloud";
    // A local agent runs on this machine: its data rule allows sending, but it sent nothing. An agent the setup no longer lists counts as cloud.
    if (runsOn === "local") continue;
    const tools = to.get(step.data) ?? new Set<string>();
    const cliId = launch?.cliId ?? agent.cliId;
    tools.add(cliId === undefined ? agent.name : backendOf(cliId).name);
    to.set(step.data, tools);
    for (const attempt of step.attempts ?? []) {
      for (const { name, reason } of attempt.repoServersSkipped ?? []) if (!notStarted.has(name)) notStarted.set(name, reason);
      if (attempt.ran === undefined) {
        if (attempt.result !== undefined) reach.notCounted++;
        continue;
      }
      counted++;
      reach.commands += attempt.ran.commands;
      reach.read += attempt.ran.read ?? 0;
      reach.outsideFiles += attempt.ran.outsideFiles ?? 0;
      reach.outsideCommands += attempt.ran.outsideCommands ?? 0;
    }
  }
  // Nothing in this item edits or reviews a change: there is no diff to send, only the code.
  const phrase = (rule: keyof typeof SENT_PHRASE) => (rule === "repo-and-diff" && !itemHasDiff(item, setup) ? "The code to" : SENT_PHRASE[rule]);
  const parts = [...to].map(([rule, tools]) => `${phrase(rule)} ${list.format(tools)}`);
  const plus = reachText(reach);
  if (plus !== undefined) parts.push(plus);
  // A cloud step with no counted attempt at all: say so, rather than let the row read as if the agent fetched nothing.
  else if (to.size > 0 && counted === 0) parts.push("what the agent fetched itself was not counted");
  // Counted attempts that ran nothing beside ended attempts with no count: the zero must not hide the attempts that were not counted.
  else if (to.size > 0 && reach.notCounted > 0) parts.push(`${unit(reach.notCounted, "attempt")} not counted`);
  // Open PR pushed the branch: that left the machine too, even when gh then failed. An item from before the push was recorded has only its pull request.
  if (item.finish?.pushed === true || item.finish?.pullRequest !== undefined) parts.push(`The branch to ${item.finish.pushTarget ?? "the remote"}`);
  if (parts.length === 0) return { key: "sent", label, text: "Nothing to a cloud AI" };
  // An item that read several repos says what was opened in each: a repo in the agent's folder is never "nothing sent".
  const repoLines = item.reads?.map((read) => `${read.repoId} · ${openedText(read, reach.commands)}`);
  const outside = outsidePoint(reach);
  const notes = repoServersNotes(item, setup, notStarted);
  return { key: "sent", label, mark: MARKS.sent, text: parts.join(" · "), ...(repoLines !== undefined && { repoLines }), ...(outside !== undefined && { points: [outside] }), ...(notes.length > 0 && { notes }), ...(plus !== undefined && { help: SENT_HELP }) };
}

/** Whether the agents loaded the person's own setup, when the attempts recorded it: a result under your own hooks and skills reads differently from one under the repo's setup alone. */
function ownSetupRow(item: ItemRecord): ResultRow | undefined {
  const recorded = item.steps.flatMap((step) => (step.attempts ?? []).flatMap((attempt) => attempt.ownSetup ?? []));
  if (recorded.length === 0) return undefined;
  const on = recorded.filter(Boolean).length;
  // Some attempts on and some off: say how many, so one attempt under your setup does not read as the whole item.
  const text = on === 0 ? "Repo setup only: your own setup was off" : on === recorded.length ? "Your own setup was on" : `Your own setup was on for ${on} of ${recorded.length} attempts`;
  return { key: "ownSetup", label: "Agent setup", text };
}

const MAX_REF_CHANGES_SHOWN = 5;

/**
 * One point per repo the item only reads where a branch or tag changed during a step, over all
 * attempts: "Branch side was created in payments-api during a step". Tokama went on; the
 * point says what the reader may want to check, in the engineer's own repo.
 */
export function readRefPoints(item: Pick<ItemRecord, "steps">): string[] {
  const byRepo = new Map<string, { changes: string[]; uncounted: number }>();
  for (const attempt of item.steps.flatMap((step) => step.attempts ?? [])) {
    for (const { repoId, changes, more } of attempt.readRefs ?? []) {
      const known = byRepo.get(repoId);
      // `more` counts the changes the record did not keep; across attempts they add up.
      byRepo.set(repoId, { changes: [...new Set([...(known?.changes ?? []), ...changes])], uncounted: (known?.uncounted ?? 0) + (more ?? 0) });
    }
  }
  return [...byRepo].map(([repoId, { changes, uncounted }]) => {
    const rest = changes.length - MAX_REF_CHANGES_SHOWN + uncounted;
    const text = `${changes.slice(0, MAX_REF_CHANGES_SHOWN).join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
    return `${text.charAt(0).toUpperCase()}${text.slice(1)} in ${repoId} during a step`;
  });
}

/** The Read row of an item whose repos it only reads changed branches or tags: the answer shows it also when the card has no other repo row. */
const readPointsRow = (item: ItemRecord): ResultRow | undefined => (readRefPoints(item).length === 0 ? undefined : readRow(item));

/** The repos an item read, with the branch and commit of each; undefined for an item of one repo. */
function readRow(item: ItemRecord): ResultRow | undefined {
  if (item.reads === undefined) return undefined;
  const points = readRefPoints(item);
  const repoLines = item.reads.map((read) => {
    const at = read.branch === undefined ? "" : ` ${read.branch}${read.commit === undefined ? "" : ` · ${shortCommit(read.commit)}`}`;
    return `${read.repoId}${at} · ${read.role === "main" ? "main repo" : "also read"}`;
  });
  return { key: "read", label: "Read", text: "", repoLines, ...(points.length > 0 && { points }) };
}

/**
 * What "Start work from this…" puts in New work: the question, the headline and the points of the
 * answer, then the evidence and the next step when the agent wrote them. Undefined when the item
 * has no headline to carry.
 */
export function followUpText(item: ItemRecord): string | undefined {
  const said = saidOf(item)?.said;
  if (said === undefined) return undefined;
  return followUp(item.text, said.headline, said.points, leadingFindings(said), item.followUps);
}

/** An investigation whose agent wrote evidence or a next step can start work from it, whatever its workflow. */
export const hasFindings = (item: ItemRecord): boolean => item.kind === "investigation" && leadingFindings(saidOf(item)?.said) !== undefined;

/** What an item that ended on a no-change answer changed, and which steps ran: its answer is the result, and Build never started. */
function noChangeRows(item: ItemRecord): ResultRow[] {
  const ran = item.steps.filter((step) => (step.attempts?.length ?? 0) > 0).map((step) => step.name);
  const skipped = item.steps.filter((step) => (step.attempts?.length ?? 0) === 0).map((step) => step.name);
  const removed = item.finish?.worktreeRemoved === true ? " · the worktree is removed" : "";
  return [
    { key: "changed", label: "Changed", text: `none · 0 files changed, nothing committed${removed}` },
    {
      key: "ran",
      label: "Ran",
      text: `${ran.length === 1 ? `${ran[0]} only` : `${list.format(ran)} ran`}${skipped.length === 0 ? "" : ` · ${list.format(skipped)} did not run`}`,
    },
  ];
}

/**
 * What the item changed: files and lines, then how many of them are tests or sensitive. A read-only
 * item changed nothing; a task that ended with no file changed says so. A failed or stopped item
 * has no row: what it left in its worktree is not what it changed.
 */
function changedRow(item: ItemRecord, described: boolean): ResultRow | undefined {
  const label = "Changed";
  if (item.state !== "done") return undefined;
  // Files a step that may not edit wrote, which Tokama put back: said by step, whatever the item changed.
  const discarded = item.steps.flatMap((step) => discardedLine(step) ?? []);
  if (item.kind === "investigation") {
    if (discarded.length > 0) return { key: "changed", label, text: `Nothing kept. ${discarded.join("; ")}` };
    return described ? { key: "changed", label, text: item.reads === undefined ? "Nothing: read-only" : `Nothing: read-only in all ${item.reads.length} repos` } : undefined;
  }
  const { change } = item;
  if (change === undefined) return undefined;
  // No file and no way to count: the diff could not be read, which is not the same as nothing changed.
  if (change.files === 0) return { key: "changed", label, text: [change.unreadable === undefined ? "No files changed" : "Tokama could not count the change", ...discarded].join(" · ") };
  const parts = change.unreadable === "binary_only" ? ["binary, no line counts"] : change.unreadable === "too_large" ? ["too many files to count lines"] : touchesText(change);
  return { key: "changed", label, text: [changeText(change), ...parts, ...discarded].join(" · ") };
}

/**
 * What the repo's own setup command did at Start: the files it wrote, which are not counted in
 * the change, its flags or its risk, and the shared git config or hooks it changed. A setup that
 * did neither has no row.
 */
export function setupRow(item: Pick<ItemRecord, "setupWrote">): ResultRow | undefined {
  const wrote = item.setupWrote;
  if (wrote === undefined) return undefined;
  const count = wrote.files.length + (wrote.moreFiles ?? 0);
  const named = wrote.moreFiles === undefined ? list.format(wrote.files) : `${wrote.files.join(", ")} and ${wrote.moreFiles} more`;
  const gitLines = wrote.git.map((change) => {
    const values = change.before !== undefined && change.after !== undefined ? `${change.before} → ${change.after}` : change.after !== undefined ? `→ ${change.after}` : change.before !== undefined ? `was ${change.before}` : "";
    return `Changed git config, hooks or object redirects: ${change.what}${values === "" ? "" : ` ${values}`}`;
  });
  return {
    key: "setup",
    label: "Setup",
    text: count > 0 ? `Wrote ${count === 1 ? "1 file" : `${count} files`} (${named}) · counted in the change only where the agent changed it too` : "Changed the repo's git config, hooks or object redirects · not the agent's work",
    ...(gitLines.length > 0 && { repoLines: gitLines }),
    help: "The repo's own setup command ran before the agent. What it wrote is reported here and is not counted as the agent's work, unless the agent changed the same file afterwards. What it changed in git's config, hooks or object redirects is listed as setup's.",
  };
}

/** How far to trust the change: low, or high or not rated with their reasons. An item that changed nothing has no row. */
export function riskRow(item: Pick<ItemRecord, "risk" | "change"> & Partial<Pick<ItemRecord, "notes">>, setup?: Setup): ResultRow | undefined {
  const words = riskWords(item, setup?.agents);
  if (words === undefined) return undefined;
  const mark = words.level === "low" ? undefined : RISK_MARKS[words.level];
  return {
    key: "risk",
    label: "Risk",
    ...(mark !== undefined && { mark }),
    text: `${words.word} · ${words.shown.join("; ")}`,
    ...(words.more.length > 0 && { more: words.more }),
    help: "Rated by fixed rules from what Tokama measured: how unusual the change is, not whether it is right.",
  };
}

/**
 * A stopped item whose last attempt changed nothing: what its agent said, as the text New work
 * starts from (the task, then the agent's words), and the agent's name. Undefined for any other item.
 */
export function endedNothingChanged(item: ItemRecord, setup: Setup | undefined): { readonly agent: string; readonly start: string } | undefined {
  const latest = item.state === "stopped" ? latestAttemptOf(item) : undefined;
  if (latest === undefined || latest.attempt.result !== "no_change") return undefined;
  const agent = stepAgent(latest.step, setup?.agents ?? []).name;
  const said = latest.attempt.said;
  const start = [item.text.trim(), "", `${agent} changed nothing${said === undefined ? "." : ` and said: ${said.headline}`}`, ...(said?.points.map((point) => `- ${point}`) ?? [])].join("\n");
  return { agent, start: start.slice(0, FOLLOW_UP_LIMIT) };
}

/** What a stopped item's agent asked and nobody answered: its question and suggestions, and the text New work starts from. */
export interface UnansweredQuestion {
  readonly agent: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly start: string;
}

/**
 * The question that ended an item: it is stopped and its latest attempt asked. Undefined for any
 * other item. The start text is the task, the question and the suggestions, so the next try begins
 * with what the agent was missing.
 */
export function unansweredQuestion(item: ItemRecord, setup: Setup | undefined): UnansweredQuestion | undefined {
  if (item.state !== "stopped") return undefined;
  const latest = latestAttemptOf(item);
  const asks = latest?.attempt.result === "asked" ? latest.attempt.said?.asks : undefined;
  if (latest === undefined || asks === undefined) return undefined;
  const agent = stepAgent(latest.step, setup?.agents ?? []).name;
  const first = asks.questions[0]!;
  const start = [item.text.trim(), "", ...asks.questions.flatMap((question) => [`${agent} asked: ${question.title}`, ...question.options.map((option) => `- ${option}`)])].join("\n");
  return { agent, question: asks.questions.length > 1 ? `${first.title} (+ ${asks.questions.length - 1} more)` : first.title, options: asks.questions.length > 1 ? [] : first.options, start: start.slice(0, FOLLOW_UP_LIMIT) };
}

/** The card of an item that has ended: done, failed or stopped. */
export function resultView(item: ItemRecord, setup: Setup | undefined): ResultView {
  if (answeredNoChange(item)) return { failure: undefined, failureMark: MARKS.fail, words: wordsOf(item, setup), heading: "Done · no change needed", rows: [readPointsRow(item), ...noChangeRows(item), sentRow(item, setup), ownSetupRow(item)].filter((row) => row !== undefined) };
  // An item ended after its agent changed nothing: stopped, never done. No check ran and nothing was reviewed, so there is no Checked, Reviewed or Risk row.
  if (endedNothingChanged(item, setup) !== undefined) {
    const words = wordsOf(item, setup);
    return { failure: item.outcome?.detail ?? "Nothing changed.", failureMark: markOf("stopped"), words: words?.kind === "said" ? words : undefined, heading: "Ended · nothing changed", rows: [readPointsRow(item), ...noChangeRows(item), sentRow(item, setup), ownSetupRow(item)].filter((row) => row !== undefined) };
  }
  // Without the workflow's own words for its steps (a record the snapshot does not describe), what a workflow lacks cannot be said.
  const described = item.steps.some((step) => step.doneWhen !== undefined);
  const stopped = item.state === "stopped";
  const failure = item.state === "done" ? undefined : stopped ? stoppedLine(item) : failureLine(item);
  const words = wordsOf(item, setup);
  // With no worker step that said anything, the Reviewer's words stand for the item already: they are not shown twice.
  const reviewer = failure === undefined ? reviewerWordsOf(item, setup) : undefined;
  const ending = findingsEndOf(item);
  return {
    failure: ending === "stopped" ? "Stopped · you stopped at the findings" : failure,
    ...(ending === "delivered" && { heading: "Done · findings delivered" }),
    failureMark: stopped ? markOf("stopped") : MARKS.fail,
    // What an item that did not finish says is what its agent wrote, not the first lines of its output.
    words: failure !== undefined && !(words?.kind === "said") ? undefined : words,
    reviewer: reviewer !== undefined && words?.kind === "said" && words.stepIndex === reviewer.stepIndex ? undefined : reviewer,
    notes: notesView(item, setup),
    rows: [readRow(item), checkedRow(item, setup, described), reviewedRow(item, setup, described), changedRow(item, described), setupRow(item), sentRow(item, setup), ownSetupRow(item), riskRow(item, setup)].filter((row) => row !== undefined),
  };
}
