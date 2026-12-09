// The item record the API serves, folded from a stored item: what the board card, the drawer
// header and its Steps tab show. A pure function of the stored item: step names, stages and data
// rules come from the workflow snapshot the item started with, never from today's workflows.
import {
  cutText,
  type AgentCallUsage,
  type AttemptRecord,
  type AttemptSummary,
  type Decision,
  attemptLimit,
  countedAttempts,
  type DecisionChoice,
  type DecisionKind,
  type EvidenceCheck,
  explainStop,
  followUpAttempts,
  followUpOffered,
  followUpWorkflowOk,
  replyAttemptOf,
  type FollowUp,
  MAX_FOLLOW_UPS,
  type PlacedNote,
  REPLY_ID,
  REQUEST_CHANGES_ID,
  hostedRepo,
  checksBeforeCommitStep,
  finishCommits,
  itemRisk,
  laterChecks,
  noteRecords,
  type ItemKind,
  type ItemRecord,
  openAttempt,
  openDecisions,
  parseItemRecord,
  parseWorkflowRecord,
  type Stage,
  type StepRecord,
  type StoredDecision,
  type StoredItem,
  type TokenUsage,
  type WorkflowRecord,
  type WorkflowStepDef,
} from "@tokama/core";
import { attemptMs, itemMs, stepTimes } from "./timing.js";

const MAX_ATTEMPTS_SHOWN = 50;
const MAX_CHECKS_SHOWN = 20;
/** The schema's cap on `AttemptSummary.stopped`: a setup, the agent's call and 20 checks, with room for reruns of the setup. */
const MAX_STOPPED_SHOWN = 30;

/** What each kind of decision asks when the workflow and the step are not known; the decision's own detail says why. */
const QUESTIONS: Readonly<Record<DecisionKind, string>> = {
  plan_approval: "Go on with this result?",
  cloud_summary: "Send this summary to the cloud agent?",
  outside_change: "Allow this change outside the worktree?",
  after_failure: "The step failed. Retry it, or end the item?",
  run_failure: "The run failed. Retry the step, or stop?",
  commit_failure: "Couldn't commit. Fix that, then commit again?",
  budget: "The item used its time budget. Continue?",
  tamper: "Files changed after they were checked or approved. How do you want to go on?",
  agent_question: "The agent asks a question. Answer it, or end the item?",
  nothing_changed: "The agent changed nothing. Send it a note, or end the item?",
  findings_ready: "Done with these findings?",
};

/** Step names that read as a command, so "Build it this way?" makes sense; any other name is asked as "Go on to <name> this way?". */
const COMMAND_VERBS = new Set(["build", "implement", "fix", "write", "refactor", "migrate", "update", "add", "create", "draft", "document", "deploy", "release"]);

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The step a plan approval comes from, the step after it, and what approving it does. */
function approvalOf(open: StoredDecision, workflow: WorkflowRecord | undefined) {
  const at = workflow?.steps.findIndex((step) => step.id === open.stepId) ?? -1;
  const step = workflow?.steps[at];
  const next = at < 0 ? undefined : workflow?.steps[at + 1];
  const last = step !== undefined && next === undefined;
  return { step, next, commits: last && finishCommits(workflow!), files: open.change?.files };
}

/** What the decision asks, in the words of the step it is about: the engineer reads the question, not the kind. */
export function questionOf(open: StoredDecision, workflow: WorkflowRecord | undefined, runLimit?: number): string {
  // A question with no step of its own (setup, Finish) names none.
  const step = workflow?.steps.find((s) => s.id === open.stepId);
  const name = step?.name;
  switch (open.kind) {
    case "plan_approval": {
      const { next, commits, files } = approvalOf(open, workflow);
      // No step, or a log from before both the tree and the count were kept: nothing tells what the approval covers.
      if (step === undefined || (files === undefined && open.tree === undefined)) return QUESTIONS.plan_approval;
      if (open.proposes === "no_change") return "No change needed. Finish with this answer?";
      if (files === 0) {
        if (next === undefined) return "Accept this result and finish?";
        return COMMAND_VERBS.has(next.name.toLowerCase()) ? `${next.name} it this way?` : `Go on to ${next.name} this way?`;
      }
      if (next === undefined) return commits ? "Commit this change?" : "Accept this result and finish?";
      return `Go on to ${next.name} with this change?`;
    }
    case "after_failure": {
      if (name === undefined) return QUESTIONS.after_failure;
      const choices = new Set(open.choices.map((c) => c.id));
      if (choices.has("one_more_attempt")) return `${name} used its ${plural(runLimit ?? step!.maxAttempts, "run")}. Run it once more?`;
      if (choices.has("one_more_round")) return `${name} sent the work back too often. Run one more round?`;
      return `${name} failed. Run ${name} again?`;
    }
    case "run_failure":
      // A setup that did not pass: before the first step it names that step; before a step's checks the checks did not start.
      if (open.setupFailed?.when === "checks") return "Setup failed, so the checks did not run. Run them again?";
      if (open.setupFailed?.when === "start") return `Setup failed before ${workflow?.steps[0]?.name ?? "the first step"} started. Run setup again?`;
      return name === undefined ? QUESTIONS.run_failure : `${name} could not run. Run ${name} again?`;
    case "tamper":
      // Objects that do not match their ids offer Check again; every other tamper question is about files that changed.
      return open.choices.some((c) => c.id === "check_again") ? "The objects behind the change do not match their ids. Check again, or stop?" : QUESTIONS.tamper;
    case "commit_failure":
      // The run loop writes the question as the first line and what to do as the rest.
      return cut(open.detail?.split("\n")[0], 120) ?? QUESTIONS.commit_failure;
    case "budget":
      // After a Continue the item has used more than one budget, so the question names only the time that is added.
      return workflow?.budget === undefined ? QUESTIONS.budget : `The item used its time budget. Continue for ${workflow.budget.timeMinutes} more min?`;
    case "agent_question":
      // "Builder asks: <question>": the row line and the notification say it as the run loop recorded it.
      return cut(open.detail, 120) ?? QUESTIONS.agent_question;
    case "nothing_changed":
      // "Builder changed nothing.": never "Fix failed".
      return cut(open.detail, 120) ?? QUESTIONS.nothing_changed;
    default:
      return QUESTIONS[open.kind];
  }
}

const cut = (text: string | undefined, max: number): string | undefined => {
  const line = text?.replace(/\s+/g, " ").trim();
  if (line === undefined || line === "") return undefined;
  return cutText(line, max);
};

/** A workflow edits a repo when Start picks one to edit; anything else only reads. */
export const kindOf = (workflow: Pick<WorkflowRecord, "uses">): ItemKind => (workflow.uses.repos.picked === "edit" ? "task" : "investigation");

/** The board column a step counts as, before it runs. */
export function stageOf(step: Pick<WorkflowStepDef, "doneWhen">): Stage {
  return step.doneWhen === "reviewer approves" || step.doneWhen === "you approve" ? "review" : "working";
}

/** "local_only" (shown as "no cloud AI") when no step may send anything off the machine. */
export const privacyOf = (steps: readonly Pick<WorkflowStepDef, "data">[]): ItemRecord["privacy"] =>
  steps.every((step) => step.data === "none") ? "local_only" : "local_and_cloud";

/**
 * The item as the API serves it; undefined for a deleted item.
 */
export function toItemRecord(item: StoredItem): ItemRecord | undefined {
  if (item.deleted) return undefined;
  const parsed = parseWorkflowRecord(item.workflow.record);
  const workflow = parsed.ok ? parsed.value : undefined;
  const defs = new Map(workflow?.steps.map((step) => [step.id as string, step]));
  const running = openAttempt(item);
  // The step before the commit runs checks of its own after its agent, whatever it waits for.
  const checksStepId = workflow === undefined ? undefined : checksBeforeCommitStep(workflow)?.id;

  const steps: StepRecord[] = item.steps.map((step) => {
    const def = defs.get(step.id);
    const checking = (def?.doneWhen === "checks pass" || (def !== undefined && def.id === checksStepId)) && running?.step.id === step.id && running.attempt.processes.some((p) => p.role === "check");
    const attempts = step.attempts.slice(-MAX_ATTEMPTS_SHOWN).map((attempt) => toAttempt(item, step.id, attempt));
    // Runs and the limit count the current round: a step sent back to starts again from run 1.
    const round = def && { runs: countedAttempts(step), maxAttempts: attemptLimit(item, step, def.maxAttempts) };
    const detail = stepDetail(step.state, step.attempts, round);
    const note = step.state === "running" ? changesNoteOf(item, step.id) : undefined;
    const replied = step.state === "running" ? replyNoteOf(item, step.id) : undefined;
    return {
      name: def?.name ?? step.id,
      stage: checking ? "verifying" : def ? stageOf(def) : "working",
      state: step.state,
      // A step the snapshot does not describe: say it may send data out.
      data: def?.data ?? "repo-and-diff",
      ...(def && { doneWhen: def.doneWhen }),
      ...(def && { agentId: def.agentId }),
      ...(def && def.connections.length > 0 && { uses: def.connections.map(({ connectionId, access }) => ({ connectionId, access })) }),
      ...(detail !== undefined && { detail }),
      ...(attempts.length > 0 && { attempts }),
      ...round,
      ...(note !== undefined && { changesNote: note }),
      ...(replied !== undefined && { replyNote: replied }),
      ...stepTimes(item, step),
    };
  });

  const decision = toDecision(item, workflow);
  const outcome = item.outcome && {
    kind: item.outcome.kind,
    ...(cut(item.outcome.detail, 500) !== undefined && { detail: cut(item.outcome.detail, 500)! }),
    at: item.outcome.at,
    ...(item.outcome.commits !== undefined && {
      commits: item.outcome.commits.map(({ repoId, commit }) => {
        const branch = item.worktrees.find((w) => w.repoId === repoId)?.branch;
        return { repoId, commit, ...(branch !== undefined && { branch }) };
      }),
    }),
  };
  const finish = toFinish(item);
  const onDisk = toOnDisk(item);
  // The card of an item that ended on an answer says so in the outcome's words, not "discarded".
  // A stopped or failed item's card keeps saying why, also once it is discarded.
  const cardLine = cut((item.outcome?.kind === "no_action_needed" || item.outcome?.kind === "stopped" || item.outcome?.kind === "failed" ? undefined : finishLine(finish, (item.outcome?.commits?.length ?? 0) > 0)) ?? cardLineOf(item, steps, setupLine(decision) ?? decision?.question), 120);
  const durationMs = itemMs(item);
  const { change, risk } = itemRisk(item, workflow);
  const notes = noteRecords(item, workflow);
  const reads = readsOf(item);
  const followUps = followUpsOf(item);
  // "Ask a follow-up…" is offered when the workflow only reads and delivers findings; the question goes into the session of the attempt it carries on from, when its CLI keeps one.
  const carried = replyAttemptOf(item.steps.at(-1)?.attempts ?? []);
  const followUpOffer =
    workflow !== undefined && followUpWorkflowOk(workflow) && followUpOffered({ state: item.state, outcome, steps, finish })
      ? { session: carried?.sessionId !== undefined && carried.launch?.resumes === true ? ("same" as const) : ("new" as const) }
      : undefined;

  const record = {
    schemaVersion: 1,
    id: item.id,
    kind: workflow ? kindOf(workflow) : "task",
    workflowId: item.workflowRef,
    title: cut(item.title, 200) ?? "Untitled",
    text: item.text,
    repoIds: item.repoIds,
    workFolder: item.workFolder === "scratch" ? ("scratch" as const) : ("worktree" as const),
    ...(reads !== undefined && { reads }),
    ...(workflow !== undefined && workflow.uses.repos.picked === "edit" && !finishCommits(workflow) && { commitsNothing: true as const }),
    ...(item.commitByItself === true && { commitByItself: true as const }),
    // An unreadable snapshot tells nothing about what may leave the machine: say it may.
    privacy: workflow ? privacyOf(workflow.steps) : "local_and_cloud",
    state: item.state,
    createdAt: item.createdAt,
    ...(cardLine !== undefined && { cardLine }),
    ...(decision !== undefined && item.state === "needs_you" && { decision }),
    steps,
    ...(durationMs !== undefined && { durationMs }),
    ...(outcome && { outcome }),
    ...(followUps !== undefined && { followUps }),
    ...(followUpOffer !== undefined && { followUpOffer }),
    ...(notes.length > 0 && { notes }),
    ...(change !== undefined && { change }),
    ...(risk !== undefined && { risk }),
    ...(item.setupWrote !== undefined && { setupWrote: item.setupWrote }),
    ...(finish !== undefined && { finish }),
    ...(onDisk !== undefined && { onDisk }),
  } satisfies ItemRecord;
  // The record is checked here, so a bad one is logged once instead of failing every board reply.
  const checked = parseItemRecord(record);
  if (!checked.ok) throw new Error(`item ${item.id} does not map to a valid record: ${checked.error.issues.map((i) => `${i.path} ${i.message}`).join("; ")}`);
  return checked.value;
}

/**
 * The repos an item that reads several repos reads, its own first, as the desktop shows them. The
 * folder is the name the agent's paths start with. `opened` is the most files any attempt opened
 * in the repo: a lower bound, and absent when no attempt counted.
 */
function readsOf(item: StoredItem): ItemRecord["reads"] {
  if (item.reads === undefined) return undefined;
  const counts = new Map<string, number>();
  for (const attempt of item.steps.flatMap((step) => step.attempts)) {
    for (const { repoId, files } of attempt.opened ?? []) counts.set(repoId, Math.max(counts.get(repoId) ?? 0, files));
  }
  const main = item.worktrees[0];
  const mainId = item.repoIds[0]!;
  const opened = (repoId: string) => (counts.has(repoId) ? { opened: counts.get(repoId)! } : {});
  return [
    { repoId: mainId, folder: mainId, role: "main", ...(main?.baseBranch !== undefined && { branch: main.baseBranch }), ...(main?.baseCommit !== undefined && { commit: main.baseCommit }), ...opened(mainId) },
    ...item.reads.map((read) => ({ repoId: read.repoId, folder: read.repoId, role: "also" as const, branch: read.baseBranch, commit: read.commit, ...opened(read.repoId) })),
  ];
}

/** A done item's worktree and what was done with it; undefined for other items. */
function toFinish(item: StoredItem): ItemRecord["finish"] {
  const worktree = item.worktrees[0];
  // An item the engineer ended with Finish on a no-change answer has one too: its unused worktree is removed, or still there to discard.
  const finished = item.outcome?.kind === "no_action_needed" && item.decisions.some((d) => d.proposes === "no_change" && d.resolved?.choice === "no_action_needed");
  // A stopped or failed item has one only once Discard ran on it.
  const left = (item.outcome?.kind === "stopped" || item.outcome?.kind === "failed") && item.finish !== undefined;
  // An item with no repo has no worktree: it has a finish only once Discard started on its scratch folder.
  if (item.workFolder === "scratch" ? item.finish === undefined : worktree === undefined || (item.outcome?.kind !== "done" && !finished && !left)) return undefined;
  const stored = item.finish;
  const hosted = worktree?.pushUrl === undefined ? undefined : hostedRepo(worktree.pushUrl);
  const failed = stored?.failed && cut(stored.failed.detail, 500);
  const detail = cut(stored?.detail, 500);
  const warning = cut(stored?.warning, 500);
  return {
    ...(stored?.running !== undefined && { running: stored.running }),
    ...(stored?.merged !== undefined && { merged: { baseBranch: stored.merged.baseBranch, commit: stored.merged.commit } }),
    ...(stored?.pullRequest !== undefined && { pullRequest: { url: stored.pullRequest.url, state: stored.pullRequest.state } }),
    ...(stored?.pushed !== undefined && { pushed: true as const }),
    worktreeRemoved: stored?.worktreeRemoved ?? false,
    ...(stored?.readCopiesRemoved !== undefined && { readCopiesRemoved: stored.readCopiesRemoved }),
    ...(stored?.readCopiesLeft !== undefined && { readCopiesLeft: stored.readCopiesLeft }),
    ...(stored?.failed !== undefined &&
      failed !== undefined && {
        failed: {
          action: stored.failed.action,
          detail: failed,
          ...(stored.failed.reason !== undefined && { reason: stored.failed.reason }),
          ...(stored.failed.changes !== undefined && { changes: stored.failed.changes.slice(0, 30) }),
        },
      }),
    ...(stored?.at !== undefined && { at: stored.at }),
    ...(detail !== undefined && { detail }),
    ...(warning !== undefined && { warning }),
    ...(hosted !== undefined && { pushTarget: `${hosted.host}/${hosted.owner}/${hosted.name}` }),
  };
}

/**
 * What a stopped or failed item still has on disk: its worktree (until Discard removes it) and the
 * read copies Tokama kept. Undefined for any other item, and when nothing is left.
 */
function toOnDisk(item: StoredItem): ItemRecord["onDisk"] {
  // An item with no repo keeps its scratch folder, with what the agent wrote there, from its end until Discard, whatever way it ended.
  if (item.workFolder === "scratch") return item.outcome !== undefined && item.finish?.worktreeRemoved !== true ? { scratch: true, readCopies: [] } : undefined;
  if (item.outcome?.kind !== "stopped" && item.outcome?.kind !== "failed") return undefined;
  const worktree = item.worktrees[0];
  const withWorktree = worktree !== undefined && item.finish?.worktreeRemoved !== true;
  const readCopies = (item.keptReads ?? []).map(({ repoId, reason, files }) => ({ repoId, reason, ...(files !== undefined && { files }) }));
  if (!withWorktree && readCopies.length === 0) return undefined;
  const kept = item.keptWorktree;
  return {
    ...(withWorktree && { worktree: { branch: worktree.branch, ...(kept !== undefined && { commits: kept.commits, uncommittedFiles: kept.files }) } }),
    readCopies,
  };
}

/** The card's line once a finish action ran. An item without a commit lost nothing when its unused worktree went, so it is not "discarded". */
function finishLine(finish: ItemRecord["finish"], committed: boolean): string | undefined {
  if (finish === undefined) return undefined;
  if (finish.merged !== undefined) return `merged into ${finish.merged.baseBranch} · ${finish.merged.commit.slice(0, 7)}`;
  if (finish.pullRequest !== undefined) return `PR #${/\/pull\/(\d+)$/.exec(finish.pullRequest.url)?.[1] ?? "?"} ${finish.pullRequest.state} · ${finish.pullRequest.url.replace(/^https:\/\//, "")}`;
  if (finish.worktreeRemoved && committed) return "discarded";
  return undefined;
}

/** The engineer's answer to the question an attempt asked: the first reply to that step's question that came after the attempt ended. */
function answerTo(item: StoredItem, stepId: string, askingAttempt: number): string | undefined {
  const asking = item.steps.find((step) => step.id === stepId)?.attempts.find((attempt) => attempt.attempt === askingAttempt);
  if (asking?.endedAt === undefined) return undefined;
  const decision = item.decisions.find((d) => (d.kind === "agent_question" || d.kind === "nothing_changed" || d.kind === "findings_ready") && d.stepId === stepId && d.askedAt >= asking.endedAt!);
  return decision?.resolved?.choice === REPLY_ID ? cut(decision.resolved.note, 2000) : undefined;
}

/** The model that did most of a call's work, by the tokens the tool reported per model (subagents may use others); undefined when the tool reported none. */
export function reportedModelOf(call: Pick<AgentCallUsage, "models">): string | undefined {
  const total = (t: TokenUsage) => t.input + t.output + t.cacheRead + t.cacheWrite;
  return Object.entries(call.models ?? {}).reduce<[string, number] | undefined>((best, [name, tokens]) => (best === undefined || total(tokens) > best[1] ? [name, total(tokens)] : best), undefined)?.[0];
}

function toAttempt(item: StoredItem, stepId: string, attempt: AttemptRecord): AttemptSummary {
  const detail = cut(attempt.detail, 500);
  // A follow-up knows the decision its question was asked on; any other reply is the first one after the attempt it answers.
  const answer =
    attempt.reply === undefined
      ? undefined
      : attempt.reply.decisionId !== undefined
        ? cut(item.decisions.find((d) => d.id === attempt.reply?.decisionId)?.resolved?.note, 2000)
        : answerTo(item, stepId, attempt.reply.toAttempt);
  const durationMs = attemptMs(item, attempt);
  // An attempt can make two calls (a resume, then a new session): the last one is what the attempt ended with.
  const call = item.calls?.findLast((c) => c.stepId === stepId && c.attempt === attempt.attempt);
  const ownSetup = call?.ownSetup;
  const reportedModel = call === undefined ? undefined : reportedModelOf(call);
  return {
    attempt: attempt.attempt,
    startedAt: attempt.startedAt,
    ...(attempt.endedAt !== undefined && { endedAt: attempt.endedAt }),
    ...(durationMs !== undefined && { durationMs }),
    ...(attempt.result !== undefined && { result: attempt.result }),
    ...(attempt.failure !== undefined && { failure: attempt.failure }),
    ...(detail !== undefined && { detail }),
    ...(attempt.transcriptSaved !== undefined && { transcriptSaved: attempt.transcriptSaved }),
    ...(attempt.transcriptBytes !== undefined && { transcriptBytes: attempt.transcriptBytes }),
    ...(attempt.said !== undefined && { said: attempt.said }),
    ...(attempt.outputCut !== undefined && { outputCut: attempt.outputCut }),
    ...(attempt.passedEnv !== undefined && { passedEnv: attempt.passedEnv }),
    ...(attempt.launch !== undefined && { launch: attempt.launch }),
    ...(reportedModel !== undefined && { reportedModel }),
    ...(attempt.why !== undefined && { why: attempt.why }),
    ...(attempt.reply !== undefined && { reply: { ...attempt.reply, ...(answer !== undefined && { note: answer }) } }),
    ...(attempt.delta !== undefined && { delta: attempt.delta }),
    ...(attempt.discarded !== undefined && { discarded: attempt.discarded }),
    ...(attempt.readRefs !== undefined && { readRefs: attempt.readRefs }),
    ...(attempt.ran !== undefined && { ran: attempt.ran }),
    ...(attempt.servers !== undefined && { servers: attempt.servers }),
    ...(attempt.repoServersSkipped !== undefined && { repoServersSkipped: attempt.repoServersSkipped }),
    ...(ownSetup !== undefined && { ownSetup }),
    checks: attempt.checks.slice(-MAX_CHECKS_SHOWN).map(({ command, passed, exitCode }) => ({ command, passed, exitCode })),
    ...(attempt.setup !== undefined && { setup: { command: attempt.setup.command, passed: attempt.setup.passed, exitCode: attempt.setup.exitCode } }),
    ...(attempt.stopped !== undefined && { stopped: attempt.stopped.slice(-MAX_STOPPED_SHOWN) }),
  };
}

function stepDetail(state: StepRecord["state"], attempts: readonly AttemptRecord[], round: { runs: number; maxAttempts: number } | undefined): string | undefined {
  const last = attempts.at(-1);
  switch (state) {
    case "pending":
      return undefined;
    case "running":
      if (last === undefined || round?.runs === 0) return "starting";
      return round === undefined ? `attempt ${last.attempt}` : `attempt ${round.runs} of ${round.maxAttempts}`;
    case "needs_you":
      return "waits for you";
    case "passed": {
      // A follow-up about the findings is not the step's work: it passed on the last attempt outside the follow-ups, and the follow-ups are told apart.
      const followUps = followUpAttempts(attempts);
      const work = attempts.findLast((attempt) => !followUps.has(attempt.attempt));
      const asked = new Set(attempts.filter((attempt) => attempt.reply?.followUp === true).map((attempt) => attempt.reply?.decisionId ?? attempt.attempt));
      if (work === undefined) return "passed";
      return `passed on attempt ${work.attempt}${asked.size === 0 ? "" : ` · ${asked.size === 1 ? "1 follow-up" : `${asked.size} follow-ups`}`}`;
    }
    case "failed":
      return cut(last?.detail, 200) ?? "failed";
    case "stopped":
      return "stopped";
  }
}

/** The note of Request changes, when it is the step's latest answer: the step runs again with it. */
function changesNoteOf(item: StoredItem, stepId: string): string | undefined {
  const last = item.decisions.findLast((d) => d.stepId === stepId && d.resolved !== undefined);
  return last?.kind === "plan_approval" && last.resolved?.choice === REQUEST_CHANGES_ID ? last.resolved.note : undefined;
}

/** The reply to the agent's question, when it is the step's latest answer: the step runs again with it. */
function replyNoteOf(item: StoredItem, stepId: string): string | undefined {
  const last = item.decisions.findLast((d) => d.stepId === stepId && d.resolved !== undefined);
  return (last?.kind === "agent_question" || last?.kind === "nothing_changed" || last?.kind === "findings_ready") && last.resolved?.choice === REPLY_ID ? last.resolved.note : undefined;
}

/**
 * The follow-ups the engineer asked about the findings, oldest first: the question, the answer's
 * headline, whether it went into the same session, and the evidence the answer added to what the
 * findings and the answers before it listed. A follow-up that was retried is listed once.
 */
function followUpsOf(item: StoredItem): FollowUp[] | undefined {
  const attempts = item.steps.at(-1)?.attempts ?? [];
  const key = (note: PlacedNote) => `${note.where ?? ""}\u0000${note.what}`;
  // The mark each line has now: a line is new when it was not listed before, and also when a follow-up ran it again and changed its mark.
  const known = new Map<string, EvidenceCheck | undefined>();
  // One entry per question, as the decision it was asked on: a question that was retried is listed once, one that never ran has no answer.
  const byQuestion = new Map<string, FollowUp>();
  for (const attempt of attempts) {
    const reply = attempt.reply;
    if (reply?.followUp !== true) {
      if (attempt.result === "passed") for (const note of attempt.said?.findings?.evidence ?? []) known.set(key(note), note.check);
      continue;
    }
    const question = cut(item.decisions.find((d) => d.id === reply.decisionId)?.resolved?.note, 2000);
    if (question === undefined || reply.decisionId === undefined) continue;
    const answered = attempt.result === "passed";
    const added = answered ? (attempt.said?.findings?.evidence ?? []).filter((note) => !known.has(key(note)) || known.get(key(note)) !== note.check) : [];
    for (const note of added) known.set(key(note), note.check);
    byQuestion.set(reply.decisionId, { question, ...(answered && attempt.said !== undefined && { answer: attempt.said.headline }), session: reply.sameSession ? "same" : "new", newEvidence: added, at: attempt.startedAt });
  }
  const listed = [...byQuestion.values()].slice(-MAX_FOLLOW_UPS);
  return listed.length === 0 ? undefined : listed;
}

/** The latest attempt whose checks all passed on exactly this tree: the same rule as the risk's "checked". Absent when no check ran on the tree. */
function checkedAttempt(item: StoredItem, tree: string): { readonly stepIndex: number; readonly attempt: number } | undefined {
  let found: { stepIndex: number; attempt: number } | undefined;
  item.steps.forEach((step, stepIndex) => {
    for (const a of step.attempts) {
      if (a.result === "passed" && a.tree === tree && a.checks.length > 0 && a.checks.every((check) => check.passed)) found = { stepIndex, attempt: a.attempt };
    }
  });
  return found;
}

/** The oldest open question. A restart can leave two open; the next shows once this one is answered. */
function toDecision(item: StoredItem, workflow: WorkflowRecord | undefined): Decision | undefined {
  const open = openDecisions(item)[0];
  if (open === undefined) return undefined;
  const at = [open.stepId, item.currentStepId].map((id) => item.steps.findIndex((step) => step.id === id)).find((index) => index >= 0);
  const pending = item.steps.findIndex((step) => step.state !== "passed");
  // A failed setup's card has its own rows for what ran and how it ended: only the data-rule sentence is a reason.
  // An agent's question, and "changed nothing", say it in the question already.
  // A failed commit's reason is its question; the lines after it say what to do.
  const why =
    open.kind === "commit_failure"
      ? cut(open.detail?.split("\n").slice(1).join(" "), 500)
      : (open.setupFailed !== undefined && !/cloud agent/.test(open.detail ?? "")) || open.kind === "agent_question" || open.kind === "nothing_changed" || open.kind === "findings_ready"
        ? undefined
        : cut(open.detail, 500);
  const stopped = explainStop(item, open, workflow);
  const stepIndex = at ?? (pending >= 0 ? pending : item.steps.length - 1);
  const stored = item.steps.find((step) => step.id === open.stepId);
  const def = workflow?.steps.find((step) => step.id === open.stepId);
  const runLimit = stored !== undefined && def !== undefined ? attemptLimit(item, stored, def.maxAttempts) : undefined;
  const checked = open.kind === "plan_approval" && open.tree !== undefined ? checkedAttempt(item, open.tree) : undefined;
  // "repo" is sent whether or not the repo lists commands now: the desktop reads the live setup, so adding checks changes the card at once.
  const later = open.kind === "plan_approval" && workflow !== undefined && open.stepId !== undefined ? laterChecks(workflow, open.stepId) : undefined;
  return {
    id: open.id,
    kind: open.kind,
    stepIndex,
    question: questionOf(open, workflow, runLimit),
    askedAt: open.askedAt,
    ...(why !== undefined && { why }),
    // A step that changed no files has nothing to diff; a log from before the count was kept shows the diff of its tree.
    // A failed commit keeps the Diff tab of the change that was approved.
    ...((open.kind === "plan_approval" || open.kind === "commit_failure") && open.tree !== undefined && (open.change?.files ?? 1) > 0 && { hasDiff: true }),
    ...(checked !== undefined && { checked }),
    ...(later !== undefined && { laterChecks: later }),
    ...(open.kind === "plan_approval" && open.proposes !== undefined && { proposes: open.proposes }),
    ...(open.setupFailed !== undefined && { setupFailed: open.setupFailed }),
    ...(open.asks !== undefined && { asks: open.asks }),
    ...(open.session !== undefined && { session: open.session }),
    ...(stopped !== undefined && { stopped }),
    choices: choicesOf(open, workflow).slice(0, 5),
  };
}

/** Choices that run a stopped step again name it ("Run Review again"), in logs written before they did too. */
const RUN_AGAIN = new Set(["retry_step", "one_more_attempt"]);

/** A label the question's words explain; a name too long for a label leaves the stored one. */
const relabel = (choice: DecisionChoice, label: string): DecisionChoice => (label.length <= 64 ? { ...choice, label } : choice);

/** The two answers of a "no change needed" question: end with the agent's answer, or run the step again with a note on what to build. */
const NO_CHANGE_LABELS: Readonly<Record<string, string>> = { no_action_needed: "Finish, keep the answer", [REQUEST_CHANGES_ID]: "Build anyway…" };

function choicesOf(open: StoredDecision, workflow: WorkflowRecord | undefined): DecisionChoice[] {
  if (open.kind === "plan_approval" && open.proposes === "no_change") return open.choices.map((choice) => relabel(choice, NO_CHANGE_LABELS[choice.id] ?? choice.label));
  // The choices of a failed setup are worded when they are made.
  if (open.setupFailed !== undefined) return open.choices;
  const name = workflow?.steps.find((step) => step.id === open.stepId)?.name;
  if (name === undefined) return open.choices;
  if (open.kind === "plan_approval") {
    const { next, commits, files } = approvalOf(open, workflow);
    return open.choices.map((choice) => {
      if (choice.id === "approve") return relabel(choice, next !== undefined ? `Approve and start ${next.name}` : commits && files !== 0 ? "Approve and commit" : "Approve and finish");
      if (choice.id === REQUEST_CHANGES_ID) return relabel(choice, files === 0 ? "Change the plan…" : "Request changes…");
      return choice;
    });
  }
  if (open.kind !== "after_failure" && open.kind !== "run_failure") return open.choices;
  const label = `Run ${name} again`;
  return open.choices.map((choice) => (RUN_AGAIN.has(choice.id) ? relabel(choice, label) : choice));
}

/** The list row of an item that waits on a failed setup: what ran and how it ended. */
function setupLine(decision: Decision | undefined): string | undefined {
  const failed = decision?.setupFailed;
  if (failed === undefined) return undefined;
  const ended = failed.exitCode !== undefined ? `exit ${failed.exitCode}` : failed.ended === "timed_out" ? "timed out" : "could not start";
  return failed.when === "checks" ? `Setup failed, checks not run: ${failed.command} · ${ended}` : `Setup failed before the first step: ${failed.command} · ${ended}`;
}

function cardLineOf(item: StoredItem, steps: readonly StepRecord[], question: string | undefined): string | undefined {
  const commit = item.outcome?.commits?.[0];
  if (commit !== undefined) {
    const branch = item.worktrees.find((w) => w.repoId === commit.repoId)?.branch;
    return `commit ${commit.commit.slice(0, 7)}${branch === undefined ? "" : ` · ${branch}`}`;
  }
  if (item.outcome !== undefined) return item.outcome.detail;
  if (question !== undefined) return question;
  const at = steps.findIndex((step) => step.state !== "passed");
  const step = steps[at];
  if (step === undefined || step.state === "pending") return item.state === "queued" ? "starting" : undefined;
  // The agent that is answering a follow-up says so on the running row.
  const answering = item.steps[at]?.attempts.findLast((a) => a.result === undefined)?.reply?.followUp === true ? "answers your follow-up · " : "";
  return `${answering}${step.detail === undefined ? step.name : `${step.name} · ${step.detail}`}`;
}
