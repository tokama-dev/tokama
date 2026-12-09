// What an item's agent said about its work, for the one line a done row, a card or a banner
// shows. Type imports only: the renderer and the main process both use this file.
import type { AttemptSummary, ItemRecord, Said, StepRecord } from "@tokama/core";

/** What the agent said, and where: the step and the attempt of the agent that said it. */
export interface ItemSaid {
  readonly said: Said;
  readonly stepIndex: number;
  readonly attempt: number;
}

const isReviewer = (step: Pick<StepRecord, "doneWhen">): boolean => step.doneWhen === "reviewer approves";

/** What the step's last attempt said: of a passed step, the attempt that passed; an earlier attempt's words describe work that was not kept. */
function lastSaid(step: Pick<StepRecord, "attempts">): { said: Said; attempt: number } | undefined {
  // An answer to a follow-up adds to the findings; the cause and the next step stay those of the findings attempt.
  const last = step.attempts?.findLast((attempt) => attempt.reply?.followUp !== true);
  return last?.said === undefined ? undefined : { said: last.said, attempt: last.attempt };
}

/**
 * What the latest attempt of the step said, for a step that did not pass. An attempt that failed
 * without saying anything is the latest: the item was stopped during it (as when a script moved the
 * branch after the agent ran) or at its start (its agent may never have run). The words of an
 * attempt before it, a question for one, do not stand for it.
 * A run that failed and one the engineer stopped produced nothing to say; the attempt before them stands.
 */
function latestSaid(step: Pick<StepRecord, "attempts">): { said: Said; attempt: number } | undefined {
  const found = step.attempts?.findLast((attempt) => attempt.reply?.followUp !== true && (attempt.said !== undefined || attempt.result === "failed"));
  return found?.said === undefined ? undefined : { said: found.said, attempt: found.attempt };
}

/**
 * The words the item is known by: those of the last step that passed and is not a reviewer's
 * (the worker said what was done; the reviewer judged it), from its last attempt only, else those
 * of the last step that said anything. Undefined when no step said anything, as for an item from
 * before this existed.
 */
export function saidOf(item: Pick<ItemRecord, "steps"> & Partial<Pick<ItemRecord, "outcome">>): ItemSaid | undefined {
  const answered = noChangeSaidOf(item);
  if (answered !== undefined) return answered;
  // The findings of the last step, whether it passed, waits on them or was stopped at them: the cause and the next step are theirs.
  const lastIndex = item.steps.length - 1;
  const last = item.steps[lastIndex];
  const delivered = last?.attempts?.findLast((attempt) => attempt.result === "passed" && attempt.reply?.followUp !== true && attempt.said?.findings !== undefined);
  if (last !== undefined && delivered?.said !== undefined && (!isReviewer(last) || item.steps.length === 1)) return { said: delivered.said, stepIndex: lastIndex, attempt: delivered.attempt };
  const pick = (accept: (step: StepRecord) => boolean, find: typeof lastSaid): ItemSaid | undefined => {
    for (let stepIndex = item.steps.length - 1; stepIndex >= 0; stepIndex--) {
      const step = item.steps[stepIndex]!;
      if (!accept(step)) continue;
      const found = find(step);
      if (found !== undefined) return { ...found, stepIndex };
    }
    return undefined;
  };
  const worked = (step: StepRecord) => step.state === "passed" && !isReviewer(step);
  return pick(worked, lastSaid) ?? pick((step) => !worked(step), latestSaid);
}

/**
 * For an item that ended with no action needed: the words of the step whose answer said no change
 * is needed, whichever step that is (an earlier step may have passed). The flag is set only when
 * the engine offered it and the step changed nothing.
 */
function noChangeSaidOf(item: Pick<ItemRecord, "steps"> & Partial<Pick<ItemRecord, "outcome">>): ItemSaid | undefined {
  if (item.outcome?.kind !== "no_action_needed") return undefined;
  for (let stepIndex = item.steps.length - 1; stepIndex >= 0; stepIndex--) {
    const found = lastSaid(item.steps[stepIndex]!);
    if (found?.said.noChange === true) return { ...found, stepIndex };
  }
  return undefined;
}

/** The item ended on the answer of a step you approve, and its agent said no change is needed: the answer is the result. */
export const answeredNoChange = (item: Pick<ItemRecord, "outcome" | "steps">): boolean => noChangeSaidOf(item) !== undefined;

/** "no change needed · ended at Plan, step 1 of 3" for such an item, so its row says why it did not go on. */
export function noChangeLine(item: Pick<ItemRecord, "outcome" | "steps">): string | undefined {
  const found = noChangeSaidOf(item);
  const step = found === undefined ? undefined : item.steps[found.stepIndex];
  return found === undefined || step === undefined ? undefined : `no change needed · ended at ${step.name}, step ${found.stepIndex + 1} of ${item.steps.length}`;
}

/** How the engine words the end of a findings item: Done on the waiting card, or an Ask or Review code that finished by itself. */
export const FINDINGS_DELIVERED = "Findings delivered.";
/** How the engine words Stop on the waiting findings card. */
export const FINDINGS_STOPPED = "Stopped at the findings.";

/** How a findings item ended: its findings were delivered (Done, or by itself), or the engineer stopped at them. Undefined for any other item. */
export function findingsEndOf(item: Pick<ItemRecord, "state" | "outcome">): "delivered" | "stopped" | undefined {
  if (item.state === "stopped" && item.outcome?.detail === FINDINGS_STOPPED) return "stopped";
  return item.state === "done" && item.outcome?.kind === "done" && item.outcome.detail?.startsWith(FINDINGS_DELIVERED) === true ? "delivered" : undefined;
}

const nextOf = (item: Pick<ItemRecord, "steps">): string | undefined => saidOf(item)?.said.findings?.next;

/** The row text of an item that waits on its findings: "Findings are ready · Next: …", or that its agent answered a follow-up. */
export function findingsReadyLine(item: Pick<ItemRecord, "state" | "decision" | "steps" | "followUps">, agent?: string): string | undefined {
  if (item.state !== "needs_you" || item.decision?.kind !== "findings_ready") return undefined;
  const head = item.followUps?.at(-1)?.answer === undefined ? "Findings are ready" : `${agent ?? "The agent"} answered your follow-up`;
  const next = nextOf(item);
  return next === undefined ? head : `${head} · Next: ${next}`;
}

/** The row text of an item that ended on its findings: delivered, with the follow-ups and the next step, or stopped at them. */
export function findingsDeliveredLine(item: Pick<ItemRecord, "state" | "outcome" | "steps" | "followUps">): string | undefined {
  const end = findingsEndOf(item);
  if (end !== "delivered") return end === undefined ? undefined : "stopped at the findings";
  const count = item.followUps?.length ?? 0;
  const next = nextOf(item);
  return ["findings delivered", ...(count > 0 ? [`${count} ${count === 1 ? "follow-up" : "follow-ups"}`] : []), next === undefined ? "no next step given" : `Next: ${next}`].join(" · ");
}

/** The attempt that ran last in the item, with its step and the step's place in the item. */
export function latestAttemptOf(item: Pick<ItemRecord, "steps">): { readonly step: StepRecord; readonly stepIndex: number; readonly attempt: AttemptSummary } | undefined {
  return item.steps
    .flatMap((step, stepIndex) => (step.attempts ?? []).map((attempt) => ({ step, stepIndex, attempt })))
    .filter(({ attempt }) => attempt.endedAt !== undefined || attempt.result !== undefined)
    .sort((a, b) => (a.attempt.startedAt ?? 0) - (b.attempt.startedAt ?? 0) || a.attempt.attempt - b.attempt.attempt)
    .at(-1);
}

/** "nothing changed · ended at Change, step 1 of 1" for a stopped item whose last attempt changed nothing, so its row says why it did not go on. */
export function nothingChangedLine(item: Pick<ItemRecord, "state" | "steps">): string | undefined {
  const latest = item.state === "stopped" ? latestAttemptOf(item) : undefined;
  return latest?.attempt.result === "no_change" ? `nothing changed · ended at ${latest.step.name}, step ${latest.stepIndex + 1} of ${item.steps.length}` : undefined;
}

/** The tag of a must-read: its reading time, "6 min read" (never "read · 6 min", which reads as a run time). */
export const readTag = (said: Said): string | undefined => (said.readMinutes === undefined ? undefined : `${said.readMinutes} min read`);

/**
 * The tag that follows a headline on a row: the read time of a must-read, else "+3 points" when
 * the agent wrote points. The lines that follow the first line of a reply with no headline are
 * not points: they have no tag.
 */
export function saidTag(said: Said): string | undefined {
  const read = readTag(said);
  if (read !== undefined || said.source !== "headline") return read;
  const count = said.points.length + said.morePoints;
  return count === 0 ? undefined : `+${count} ${count === 1 ? "point" : "points"}`;
}
