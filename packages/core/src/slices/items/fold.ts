// The item record is a pure fold over its events. `applyEvent` also guards the log: a writer
// folds each new event before appending it, so an event that does not fit the item's history
// (an attempt for a step the item is not in, a second answer to a decision) is never written.
//
// Two ways to fold. `applyEvent` copies the item first and never changes its argument; the writer
// uses it. `foldItem` builds one working copy and changes it in place for every later event, so a
// whole log costs no copy per event. The result may share nested values with its events
// (`workflow`, `repoIds`, `choices`, `usage`, `tree`, `commits`, ...): a case replaces such a value
// and never writes into it.
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  MAX_SKIPPED_SERVERS,
  MAX_ATTEMPT_CONNECTIONS,
  MAX_USED_SERVERS,
  STORED_ITEM_SCHEMA_VERSION,
  type AttemptRecord,
  type ItemEvent,
  type ItemState,
  type StoredDecision,
  type StoredItem,
  type StoredStep,
} from "../../kernel/schemas/index.js";

export interface FoldError {
  readonly seq: number;
  readonly message: string;
}

/**
 * Folds a whole log on one working copy. An empty log, or one that does not start with
 * `item_created`, is an error. The events are not changed; the item is handed out only after the
 * last event, so nobody sees it half folded.
 */
export function foldItem(events: readonly ItemEvent[]): Result<StoredItem, FoldError> {
  let item: StoredItem | undefined;
  for (const event of events) {
    if (item === undefined) {
      const first = applyEvent(undefined, event);
      if (!first.ok) return first;
      item = first.value;
      continue;
    }
    const failed = applyTo(item, event);
    if (failed !== undefined) return err(failed);
  }
  return item ? ok(item) : err({ seq: 0, message: "the log is empty" });
}

/** The item after one more event. Never changes `item`. */
export function applyEvent(item: StoredItem | undefined, event: ItemEvent): Result<StoredItem, FoldError> {
  const fail = (message: string) => err({ seq: event.seq, message });
  if (item === undefined) {
    if (event.type !== "item_created") return fail("the log must start with item_created");
    if (event.seq !== 0) return fail(`the first event must have seq 0, not ${event.seq}`);
    const ids = event.steps.map((step) => step.id);
    if (new Set(ids).size !== ids.length) return fail("step ids repeat");
    return ok({
      schemaVersion: STORED_ITEM_SCHEMA_VERSION,
      id: event.itemId,
      hostId: event.hostId,
      workflowRef: event.workflowRef,
      workflow: event.workflow,
      ...(event.workflowVersion !== undefined && { workflowVersion: event.workflowVersion }),
      title: event.title,
      text: event.text,
      ...(event.inputs !== undefined && { inputs: event.inputs }),
      repoIds: event.repoIds,
      worktrees: [],
      ...(event.reads !== undefined && { reads: event.reads }),
      ...(event.commitByItself === true && { commitByItself: true as const }),
      ...(event.workFolder === "scratch" && { workFolder: "scratch" as const }),
      state: "queued",
      steps: event.steps.map((step) => ({ id: step.id, state: "pending", attempts: [] })),
      decisions: [],
      deleted: false,
      createdAt: event.at,
      updatedAt: event.at,
      lastSeq: 0,
    });
  }

  const next = structuredClone(item);
  const failed = applyTo(next, event);
  return failed === undefined ? ok(next) : err(failed);
}

/** Applies one more event to `next` in place. A failure leaves `next` partly changed: drop it. */
function applyTo(next: StoredItem, event: ItemEvent): FoldError | undefined {
  const fail = (message: string): FoldError => ({ seq: event.seq, message });
  if (event.itemId !== next.id) return fail(`event for ${event.itemId} in the log of ${next.id}`);
  if (event.seq !== next.lastSeq + 1) return fail(`expected seq ${next.lastSeq + 1}, got ${event.seq}`);
  if (next.deleted) return fail("nothing may follow a tombstone");
  // A call that a stop ended reports its usage after the item ended; finish actions follow a done item.
  const finishEvent = FINISH_EVENTS.has(event.type);
  if (next.outcome !== undefined && event.type !== "tombstone" && event.type !== "usage_recorded" && event.type !== "read_copy_kept" && event.type !== "read_copy_removed" && event.type !== "worktree_kept" && event.type !== "item_reopened" && !finishEvent) return fail(`the item has ended; ${event.type} is not allowed`);
  if ((event.type === "read_copy_kept" || event.type === "read_copy_removed" || event.type === "worktree_kept") && next.outcome === undefined) return fail(`${event.type} is allowed only once the item has ended`);
  if (finishEvent && next.outcome?.kind !== "done" && !(DISCARDABLE.has(next.outcome?.kind ?? "") && isDiscard(event))) return fail(`${event.type} is allowed only once the item is done`);

  next.lastSeq = event.seq;
  // Usage is accounting, and a read of the pull request's state happens when a drawer opens: neither moves the item on the board.
  if (event.type !== "usage_recorded" && event.type !== "pr_state_changed") next.updatedAt = Math.max(next.updatedAt, event.at);
  const step = "stepId" in event && event.stepId !== undefined ? next.steps.find((s) => s.id === event.stepId) : undefined;
  if ("stepId" in event && event.stepId !== undefined && step === undefined) return fail(`no step ${event.stepId}`);

  switch (event.type) {
    case "item_created":
      return fail("item_created may only be the first event");

    case "worktree_added":
      if (next.worktrees.some((w) => w.repoId === event.repoId)) return fail(`the item already has a worktree for ${event.repoId}`);
      next.worktrees.push({
        repoId: event.repoId,
        branch: event.branch,
        dir: event.dir,
        ...(event.baseCommit !== undefined && { baseCommit: event.baseCommit }),
        ...(event.baseBranch !== undefined && { baseBranch: event.baseBranch }),
        ...(event.pushUrl !== undefined && { pushUrl: event.pushUrl }),
      });
      break;

    case "read_copy_added":
      if (next.reads?.some((read) => read.repoId === event.repoId) !== true) return fail(`the item does not read ${event.repoId}`);
      if (next.readCopies?.some((copy) => copy.repoId === event.repoId) === true) return fail(`the item already has a copy of ${event.repoId}`);
      (next.readCopies ??= []).push({ repoId: event.repoId, dir: event.dir });
      break;

    case "read_copy_kept": {
      if (next.reads?.some((read) => read.repoId === event.repoId) !== true) return fail(`the item does not read ${event.repoId}`);
      if (next.finish?.worktreeRemoved === true) return fail("the item was discarded already");
      const kept = { repoId: event.repoId, reason: event.reason, ...(event.files !== undefined && { files: event.files }) };
      next.keptReads = [...(next.keptReads ?? []).filter((read) => read.repoId !== event.repoId), kept];
      break;
    }

    case "read_copy_removed": {
      if (next.reads?.some((read) => read.repoId === event.repoId) !== true) return fail(`the item does not read ${event.repoId}`);
      const kept = (next.keptReads ?? []).filter((read) => read.repoId !== event.repoId);
      if (kept.length > 0) next.keptReads = kept;
      else delete next.keptReads;
      if (next.finish?.readCopiesLeft !== undefined) {
        const left = next.finish.readCopiesLeft.filter((id) => id !== event.repoId);
        if (left.length > 0) next.finish.readCopiesLeft = left;
        else delete next.finish.readCopiesLeft;
      }
      break;
    }

    case "worktree_kept":
      if (next.worktrees.length === 0) return fail("the item has no worktree");
      if (next.finish?.worktreeRemoved === true || next.finish?.running !== undefined) return fail("the worktree is being removed or is gone");
      next.keptWorktree = { commits: event.commits, files: event.files };
      break;

    case "baseline_recorded": {
      const worktree = next.worktrees.find((w) => w.repoId === event.repoId);
      if (worktree === undefined) return fail(`the item has no worktree for ${event.repoId}`);
      if (worktree.protectedDigest !== undefined) return fail(`the worktree for ${event.repoId} already has a baseline`);
      worktree.protectedDigest = event.protectedDigest;
      if (event.setup !== undefined) next.setupWrote = event.setup;
      break;
    }

    case "step_started": {
      const target = must(step);
      if (openAttempt(next) !== undefined) return fail("an attempt is still running");
      if (next.currentStepId !== undefined && next.currentStepId !== event.stepId) return fail(`the item is still in step ${next.currentStepId}`);
      if (next.decisions.some((d) => d.stepId === event.stepId && d.resolved === undefined)) return fail(`step ${event.stepId} waits on a decision`);
      next.currentStepId = event.stepId;
      target.state = "running";
      // Entered again after a step sent the work back: a new round.
      if (target.attempts.length > 0) target.roundStart = target.attempts.length;
      break;
    }

    case "attempt_started": {
      const target = must(step);
      if (next.currentStepId !== target.id || target.state !== "running") return fail(`step ${target.id} is not running`);
      if (openAttempt(next) !== undefined) return fail("an attempt is still running");
      if (event.attempt !== target.attempts.length + 1) return fail(`expected attempt ${target.attempts.length + 1}, got ${event.attempt}`);
      target.attempts.push({ attempt: event.attempt, startedAt: event.at, ...(event.why !== undefined && { why: event.why }), ...(event.reply !== undefined && { reply: event.reply }), processes: [], checks: [], ...(target.stoppedAtStart !== undefined && { stopped: target.stoppedAtStart }) });
      delete target.stoppedAtStart;
      break;
    }

    case "processes_stopped": {
      const target = must(step);
      if ((event.during === "agent") === (event.command !== undefined)) return fail("command is given exactly for a setup or a check");
      const record = { during: event.during, ...(event.command !== undefined && { command: event.command }), count: event.count, names: event.names, at: event.at };
      const running = runningAttempt(target, event.attempt);
      if (running !== undefined) (running.stopped ??= []).push(record);
      // The setup at Start ran before the step's first attempt: kept on the step until that attempt starts.
      else if (event.attempt === 1 && target.attempts.length === 0 && event.during === "setup") (target.stoppedAtStart ??= []).push(record);
      else return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      break;
    }

    case "process_started": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      running.processes.push({
        role: event.role,
        pid: event.pid,
        startedAt: event.at,
        bootTime: event.bootTime,
        ...(event.pgid !== undefined && { pgid: event.pgid }),
        hostId: event.hostId,
      });
      // An attempt can start two agent processes (a resumed session, then a new one): the last one is what it ran with.
      if (event.launch !== undefined) running.launch = event.launch;
      break;
    }

    case "server_used": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      // The first call of a server only: a repeat adds nothing, and a name past the cap is not kept.
      const servers = (running.servers ??= []);
      if (!servers.includes(event.server) && servers.length < MAX_USED_SERVERS) servers.push(event.server);
      break;
    }

    case "connections_given": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      // A second call of the attempt (a session that did not continue) names the same connections again: each is kept once, with its counts.
      const kept = (running.connections ??= []);
      for (const given of event.connections) if (!kept.some((one) => one.connectionId === given.connectionId) && kept.length < MAX_ATTEMPT_CONNECTIONS) kept.push({ connectionId: given.connectionId, ...(given.sentTo !== undefined && { sentTo: given.sentTo }), ...(given.given === false && { given: false as const }), calls: 0 });
      break;
    }

    case "connection_calls": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      for (const counted of event.calls) {
        const one = running.connections?.find((kept) => kept.connectionId === counted.connectionId);
        if (one !== undefined) one.calls += counted.calls;
      }
      break;
    }

    case "repo_servers_skipped": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      // A second call of the attempt names the same servers again: each name is kept once, with the first reason, up to the cap.
      const skipped = (running.repoServersSkipped ??= []);
      for (const server of event.servers) if (!skipped.some((kept) => kept.name === server.name) && skipped.length < MAX_SKIPPED_SERVERS) skipped.push({ name: server.name, reason: server.reason });
      break;
    }

    case "check_result": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      const record = {
        command: event.command,
        exitCode: event.exitCode,
        passed: event.passed,
        ...(event.outputFile !== undefined && { outputFile: event.outputFile }),
        ...(event.durationMs !== undefined && { durationMs: event.durationMs }),
        at: event.at,
      };
      // The setup before the checks is kept apart: it is never a check, so counts and risk never see it.
      if (event.setup === true) running.setup = record;
      else {
        // A check that ran after a failed setup means that setup no longer stands (its command was removed before the rerun).
        if (running.setup?.passed === false) delete running.setup;
        running.checks.push(record);
      }
      break;
    }

    case "attempt_ended": {
      const running = runningAttempt(must(step), event.attempt);
      if (running === undefined) return fail(`attempt ${event.attempt} of ${event.stepId} is not running`);
      if ((event.result === "run_failed") !== (event.failure !== undefined)) return fail("failure is given exactly when result is run_failed");
      if (event.problem !== undefined && event.failure !== "crash") return fail("problem is given only with failure crash");
      running.endedAt = event.at;
      running.result = event.result;
      if (event.failure !== undefined) running.failure = event.failure;
      if (event.problem !== undefined) running.problem = event.problem;
      if (event.detail !== undefined) running.detail = event.detail;
      if (event.transcriptSaved !== undefined) running.transcriptSaved = event.transcriptSaved;
      if (event.transcriptBytes !== undefined) running.transcriptBytes = event.transcriptBytes;
      if (event.said !== undefined) running.said = event.said;
      if (event.opened !== undefined) running.opened = event.opened;
      if (event.endTree !== undefined) running.endTree = event.endTree;
      if (event.delta !== undefined) running.delta = event.delta;
      if (event.outputCut !== undefined) running.outputCut = event.outputCut;
      if (event.passedEnv !== undefined) running.passedEnv = event.passedEnv;
      if (event.discarded !== undefined) running.discarded = event.discarded;
      if (event.readRefs !== undefined) running.readRefs = event.readRefs;
      if (event.ran !== undefined) running.ran = event.ran;
      if (event.sessionId !== undefined) running.sessionId = event.sessionId;
      if (event.reply !== undefined) running.reply = event.reply;
      // An attempt that asked and changed nothing ends as `asked` and carries its questions; questions that ride on a plan or a change the engineer approves are on a passed attempt.
      if (event.result === "asked" && event.said?.asks === undefined) return fail("an attempt that ended as asked carries its questions");
      if (event.tree !== undefined) {
        if (event.result !== "passed") return fail("tree is given only on a passed attempt");
        running.tree = event.tree;
      }
      break;
    }

    case "step_ended": {
      const target = must(step);
      if (next.currentStepId !== target.id) return fail(`step ${target.id} is not the current step`);
      if (openAttempt(next) !== undefined) return fail("an attempt is still running");
      target.state = event.result;
      // A step ends failed only when it sends the work back.
      if (event.result === "failed") target.sentBack = (target.sentBack ?? 0) + 1;
      delete next.currentStepId;
      break;
    }

    case "item_reopened": {
      const target = must(step);
      if (next.outcome?.kind !== "done") return fail("only a done item can be reopened");
      if (next.finish?.running !== undefined) return fail(`${next.finish.running} is still running`);
      if (next.steps.at(-1)?.id !== target.id || target.state !== "passed") return fail(`step ${target.id} is not the last step, passed`);
      // What a merge, a pull request or a push recorded stays in the log: such an item is never reopened.
      if (next.finish?.merged !== undefined || next.finish?.pullRequest !== undefined || next.finish?.pushed !== undefined || (next.outcome.commits?.length ?? 0) > 0) return fail("an item that committed, merged or pushed cannot be reopened");
      delete next.outcome;
      delete next.finish;
      delete next.keptReads;
      delete next.keptWorktree;
      next.currentStepId = target.id;
      target.state = "running";
      break;
    }

    case "decision_opened":
      if (next.decisions.some((d) => d.id === event.decisionId)) return fail(`decision ${event.decisionId} exists`);
      next.decisions.push({
        id: event.decisionId,
        kind: event.kind,
        ...(event.stepId !== undefined && { stepId: event.stepId }),
        askedAt: event.at,
        choices: event.choices,
        ...(event.detail !== undefined && { detail: event.detail }),
        ...(event.tree !== undefined && { tree: event.tree }),
        ...(event.change !== undefined && { change: event.change }),
        ...(event.proposes !== undefined && { proposes: event.proposes }),
        ...(event.setupFailed !== undefined && { setupFailed: event.setupFailed }),
        ...(event.asks !== undefined && { asks: event.asks }),
        ...(event.session !== undefined && { session: event.session }),
      });
      if (step !== undefined && step.state === "running") step.state = "needs_you";
      // The log shows the question on the step's newest attempt. When that attempt has ended its
      // count is fixed already, so the question that opens after it (a plan to approve, a failure
      // to answer) is added here. A run failure question has no line, and one on a running
      // attempt is counted from its line when the attempt ends.
      if (event.kind !== "run_failure") {
        const last = step?.attempts.at(-1);
        if (last?.result !== undefined && last.ran !== undefined) last.ran = { ...last.ran, questions: last.ran.questions + 1 };
      }
      break;

    case "decision_resolved": {
      const decision = next.decisions.find((d) => d.id === event.decisionId);
      if (decision === undefined) return fail(`no decision ${event.decisionId}`);
      if (decision.resolved !== undefined) return fail(`decision ${event.decisionId} is already resolved`);
      if (!decision.choices.some((c) => c.id === event.choice)) return fail(`"${event.choice}" is not a choice of ${event.decisionId}`);
      decision.resolved = { choice: event.choice, ...(event.note !== undefined && { note: event.note }), at: event.at };
      const asked = next.steps.find((s) => s.id === decision.stepId);
      const stillOpen = next.decisions.some((d) => d.stepId === decision.stepId && d.resolved === undefined);
      if (asked !== undefined && asked.state === "needs_you" && !stillOpen) asked.state = "running";
      break;
    }

    case "item_ended": {
      if (openAttempt(next) !== undefined) return fail("an attempt is still running");
      const current = next.steps.find((s) => s.id === next.currentStepId);
      if (current !== undefined && (current.state === "running" || current.state === "needs_you")) current.state = "stopped";
      delete next.currentStepId;
      if (event.commits !== undefined && event.outcome !== "done") return fail("commits are given only when the item is done");
      next.outcome = {
        kind: event.outcome,
        ...(event.detail !== undefined && { detail: event.detail }),
        ...(event.commits !== undefined && { commits: event.commits }),
        ...(event.change !== undefined && { change: event.change }),
        ...(event.tree !== undefined && { tree: event.tree }),
        at: event.at,
      };
      break;
    }

    case "usage_recorded": {
      const { usage } = event;
      const target = next.steps.find((s) => s.id === usage.stepId);
      if (target === undefined) return fail(`no step ${usage.stepId}`);
      if (target.attempts.find((a) => a.attempt === usage.attempt) === undefined) return fail(`attempt ${usage.attempt} of ${usage.stepId} never started`);
      if (next.calls?.some((call) => call.callId === usage.callId)) return fail(`call ${usage.callId} is already recorded`);
      next.calls = [...(next.calls ?? []), usage];
      // The state is the item's own; usage does not change it.
      return undefined;
    }

    case "finish_started": {
      // An item with a scratch folder has no worktree; its folder is what Discard removes.
      if (next.worktrees.length === 0 && next.workFolder !== "scratch") return fail("the item has no worktree");
      const finish = next.finish ?? { worktreeRemoved: false };
      if (finish.running !== undefined) return fail(`${finish.running} is still running`);
      // A Discard may run again while a read copy it left is still there.
      if (finish.worktreeRemoved && !(event.action === "discard" && (finish.readCopiesLeft?.length ?? 0) > 0)) return fail("the worktree is gone");
      if (event.action !== "discard") {
        if ((next.outcome?.commits?.length ?? 0) === 0) return fail("the item has no commit");
        if (finish.merged !== undefined || finish.pullRequest !== undefined) return fail("the branch is merged or has a pull request");
      }
      delete finish.failed;
      delete finish.detail;
      next.finish = { ...finish, running: event.action };
      break;
    }

    case "branch_pushed": {
      if (next.finish?.running !== "pull_request") return fail("branch_pushed without a running pull_request");
      next.finish.pushed = { at: event.at };
      break;
    }

    case "merged":
    case "pr_opened":
    case "discarded":
    case "finish_failed": {
      const action = event.type === "finish_failed" ? event.action : RESULT_OF[event.type];
      const finish = next.finish;
      if (finish?.running !== action) return fail(`${event.type} without a running ${action}`);
      delete finish.running;
      finish.at = event.at;
      if (event.type === "merged") {
        finish.merged = { baseBranch: event.baseBranch, commit: event.commit, at: event.at };
        finish.worktreeRemoved = event.worktreeRemoved;
        if (event.detail !== undefined) finish.detail = event.detail;
      } else if (event.type === "pr_opened") {
        finish.pullRequest = { url: event.url, state: "open", at: event.at };
      } else if (event.type === "discarded") {
        // A second Discard (for a copy the first left) adds to the first one's count.
        finish.readCopiesRemoved = (finish.worktreeRemoved ? (finish.readCopiesRemoved ?? 0) : 0) + event.readCopiesRemoved;
        finish.worktreeRemoved = true;
        if (event.readCopiesLeft !== undefined) finish.readCopiesLeft = event.readCopiesLeft;
        else delete finish.readCopiesLeft;
        // A copy Discard left is still kept; the rest is gone, and so is the worktree.
        const left = new Set<string>(event.readCopiesLeft ?? []);
        const stillKept = (next.keptReads ?? []).filter((read) => left.has(read.repoId));
        if (stillKept.length > 0) next.keptReads = stillKept;
        else delete next.keptReads;
        delete next.keptWorktree;
      } else {
        finish.failed = {
          action,
          detail: event.detail,
          ...(event.reason !== undefined && { reason: event.reason }),
          ...(event.changes !== undefined && { changes: event.changes }),
          ...(event.gitDigest !== undefined && { gitDigest: event.gitDigest }),
          at: event.at,
        };
      }
      break;
    }

    // Not a Finish action: it may come while one runs, and after Discard.
    case "pr_state_changed":
      if (next.finish?.pullRequest === undefined) return fail("the item has no pull request");
      next.finish.pullRequest.state = event.state;
      break;

    case "git_changes_accepted": {
      const worktree = next.worktrees.find((w) => w.repoId === event.repoId);
      if (worktree === undefined) return fail(`the item has no worktree for ${event.repoId}`);
      if (next.finish?.running !== undefined) return fail(`${next.finish.running} is still running`);
      if (next.finish?.failed?.reason !== "steering_changed") return fail("no Finish action was refused for changed git config or hooks");
      worktree.protectedDigest = event.protectedDigest;
      delete next.finish.failed;
      break;
    }

    case "tombstone":
      if (next.finish?.running !== undefined) return fail(`${next.finish.running} is still running`);
      if (openAttempt(next) !== undefined) return fail("an attempt is still running");
      next.deleted = true;
      break;
  }

  next.state = itemState(next);
  return undefined;
}

const FINISH_EVENTS: ReadonlySet<string> = new Set(["finish_started", "merged", "branch_pushed", "pr_opened", "pr_state_changed", "discarded", "finish_failed", "git_changes_accepted"]);
/** The outcomes, besides done, that leave something on disk for Discard: the unused worktree of a no-action answer, and what a stopped or failed item left. */
const DISCARDABLE: ReadonlySet<string> = new Set(["no_action_needed", "stopped", "failed"]);
/** The finish events of a discard: the only ones that may follow such an item. */
const isDiscard = (event: ItemEvent): boolean => event.type === "discarded" || ((event.type === "finish_started" || event.type === "finish_failed") && event.action === "discard");
const RESULT_OF ={ merged: "merge", pr_opened: "pull_request", discarded: "discard" } as const;

/** The attempt of the current step that has started and not ended, if any. */
export function openAttempt(item: StoredItem): { step: StoredStep; attempt: AttemptRecord } | undefined {
  for (const step of item.steps) {
    const last = step.attempts.at(-1);
    if (last !== undefined && last.endedAt === undefined) return { step, attempt: last };
  }
  return undefined;
}

/** Decisions still waiting for the engineer. None once the item has ended. */
export function openDecisions(item: StoredItem): StoredDecision[] {
  if (item.outcome !== undefined) return [];
  return item.decisions.filter((d) => d.resolved === undefined);
}

/** The step's attempts in its current round: `max_attempts` limits each round on its own. */
export function roundAttempts(step: StoredStep): AttemptRecord[] {
  return step.attempts.slice(step.roundStart ?? 0);
}

/** Whether an attempt counts toward `max_attempts`: a run that failed, an attempt that asked a question and an attempt that changed nothing do not. */
export const countsAsRun = (attempt: { readonly result?: string | undefined }): boolean => attempt.result !== "run_failed" && attempt.result !== "asked" && attempt.result !== "no_change";

/** Whether an attempt counts toward the step's attempt limit: a run that counts, and not an answer to a follow-up about findings (only the time budget limits those). */
export const countsTowardLimit = (attempt: { readonly result?: string | undefined; readonly reply?: { readonly followUp?: true | undefined } | undefined }): boolean => countsAsRun(attempt) && attempt.reply?.followUp !== true;

/** Attempts of the current round that count toward `max_attempts`. */
export function countedAttempts(step: StoredStep): number {
  return roundAttempts(step).filter(countsTowardLimit).length;
}

function itemState(item: StoredItem): ItemState {
  if (item.outcome !== undefined) {
    if (item.outcome.kind === "failed") return "failed";
    if (item.outcome.kind === "stopped") return "stopped";
    return "done";
  }
  if (openDecisions(item).length > 0) return "needs_you";
  return item.steps.some((s) => s.state !== "pending") ? "running" : "queued";
}

function runningAttempt(step: StoredStep, attempt: number): AttemptRecord | undefined {
  const last = step.attempts.at(-1);
  return last !== undefined && last.attempt === attempt && last.endedAt === undefined ? last : undefined;
}

/** The step lookup above has already failed the event when the step is missing. */
function must(step: StoredStep | undefined): StoredStep {
  if (step === undefined) throw new Error("unreachable: step checked above");
  return step;
}
