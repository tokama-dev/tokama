// The question wizard's data: which questions an item asks, what an answer is, and the state the wizard
// keeps while you answer (the open screen and the answers so far). The questions are the choices a plan
// marked Unsure and the question an agent asks. Everything an agent wrote is text here; the screen draws
// it as text. Pure functions and one hook, no drawing.
import type { ItemRecord, PlanSummary, Question, QuestionType, StepRecord } from "@tokama/core";
import { useCallback, useState, useSyncExternalStore } from "react";
import { answersNote, leadingPlan, PLAN_NOTE_LIMIT, planView, type PlanNote, type QuestionAnswer, questionsNote, splitRisks } from "../../shared/plan-summary.js";
import { questionKey, waitingPlan } from "./answer-view.js";
import { questionView } from "./question-view.js";

/** The longest answer typed into "Something else": a few of them fit in one note. */
export const ANSWER_LIMIT = 300;

export interface WizardQuestion {
  /** Stable for the question: `choice 2` for the plan's third choice, `ask 0` for the agent's first question. */
  readonly key: string;
  /** Where the choice stands in what the agent wrote: the note is built by it. Absent for the agent's question. */
  readonly choiceId?: number;
  /** "unsure": a choice the agent was not sure about. "asks": a question the agent put to you. */
  readonly source: "unsure" | "asks";
  /** How it is answered: one option, several, or in your own words. Two options of a pick are drawn as two buttons. */
  readonly type: QuestionType;
  readonly title: string;
  /** What the agent picked, as words, when it picked (several joined by a comma). A question with a pick is answered by keeping it. */
  readonly pick?: string;
  /** The places of the agent's picks in `options`. */
  readonly picks: readonly number[];
  /** Why it matters, in the agent's words. */
  readonly why?: string;
  /** The answers the agent suggests, as text; the pick is the first of a choice. A text question has the one it suggests, or none. */
  readonly options: readonly string[];
  /** The risk of the plan that belongs to this choice: it sits on the agent's pick. */
  readonly risk?: string;
  /** The agent's line could not be read: it is a free-text question and Skip leaves it to the agent. */
  readonly unread?: true;
}

/** An answer: one option by place, several options and perhaps your own words, your own words alone, or "the agent decides". */
export type Answer =
  | { readonly kind: "option"; readonly index: number }
  | { readonly kind: "multi"; readonly indexes: readonly number[]; readonly other?: string }
  | { readonly kind: "other"; readonly text: string }
  | { readonly kind: "skip" };

const askedQuestion = (question: Question, at: number): WizardQuestion => {
  const pick = question.picks.map((place) => question.options[place]).filter((option) => option !== undefined);
  return {
    key: `ask ${at}`,
    source: "asks",
    type: question.type,
    title: question.title,
    picks: question.picks,
    options: question.options,
    ...(pick.length > 0 && { pick: pick.join(", ") }),
    ...(question.why !== undefined && { why: question.why }),
    ...(question.unread === true && { unread: true as const }),
  };
};

/** The questions the engineer's waiting approval carries from the agent's ASK lines: a plan's, or a Builder's doubts about its change. */
const askedWith = (item: Pick<ItemRecord, "steps">, decision: NonNullable<ItemRecord["decision"]>): WizardQuestion[] =>
  (item.steps[decision.stepIndex]?.attempts?.at(-1)?.said?.asks?.questions ?? []).map(askedQuestion);

/** The questions of the item's waiting decision, in the order they are asked. None when nothing waits. */
export function wizardQuestions(item: Pick<ItemRecord, "state" | "decision" | "steps">, agent: string | undefined): WizardQuestion[] {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision === undefined) return [];
  if (decision.kind === "agent_question") {
    const step: StepRecord | undefined = item.steps[decision.stepIndex];
    return decision.asks === undefined || questionView(decision, step, agent) === undefined ? [] : decision.asks.questions.map(askedQuestion);
  }
  if (decision.kind !== "plan_approval" || decision.proposes === "no_change") return [];
  // A Builder's doubts at "Commit this change?": only what it asked.
  if (decision.hasDiff === true) return askedWith(item, decision);
  const plan = leadingPlan(item.steps[decision.stepIndex]?.attempts?.at(-1)?.said);
  const inside = plan === undefined ? new Map<number, string>() : splitRisks(plan).inside;
  const unsure =
    plan === undefined
      ? []
      : planView(plan, undefined)
          .choices.filter((row) => row.choice.unsure === true)
          .map((row): WizardQuestion => ({ key: `choice ${row.id}`, choiceId: row.id, source: "unsure", type: "pick", title: row.choice.open ?? row.choice.picked, pick: row.choice.picked, picks: [0], ...(row.choice.means !== undefined && { why: row.choice.means }), options: [row.choice.picked], ...(inside.has(row.id) && { risk: inside.get(row.id)! }) }));
  return [...unsure, ...askedWith(item, decision)];
}

/** The risks of the plan that sit on an option of a question: how many, and the number of the first question that holds one. */
export function insideRisks(item: Pick<ItemRecord, "state" | "decision" | "steps">, plan: PlanSummary): { readonly count: number; readonly question: number } {
  return { count: splitRisks(plan).inside.size, question: wizardQuestions(item, undefined).findIndex((question) => question.risk !== undefined) + 1 };
}

/** The answer a question shows when you have given none: the agent's pick(s); a question with no pick has none. */
export function defaultAnswer(question: WizardQuestion): Answer | undefined {
  if (question.picks.length === 0) return undefined;
  return question.type === "multi" ? { kind: "multi", indexes: question.picks } : { kind: "option", index: question.picks[0]! };
}

/** The words of an answer; undefined when there is none or it is empty. Several picks are joined by a comma, in the agent's order. */
export function answerText(question: WizardQuestion, answer: Answer | undefined): string | undefined {
  if (answer === undefined || answer.kind === "skip") return undefined;
  let text: string | undefined;
  if (answer.kind === "option") text = question.options[answer.index];
  else if (answer.kind === "other") text = answer.text.trim();
  else text = [...[...answer.indexes].sort((a, b) => a - b).flatMap((index) => question.options[index] ?? []), ...(answer.other?.trim() ? [answer.other.trim()] : [])].join(", ");
  return text === undefined || text === "" ? undefined : text;
}

const quoted = (text: string): string => JSON.stringify(text.replace(/\s+/g, " ").trim());

/**
 * An answer as a note says it: every option the agent wrote is a JSON string, whole, and words the engineer typed stay bare
 * (`"Clouds", "Rain", and: at night only`), so an agent can tell its own words from the engineer's.
 */
export function noteWords(question: WizardQuestion, answer: Answer | undefined): string | undefined {
  if (answerText(question, answer) === undefined || answer === undefined || answer.kind === "skip") return undefined;
  if (answer.kind === "option") return quoted(question.options[answer.index]!);
  if (answer.kind === "other") return answer.text.trim();
  const chosen = [...answer.indexes].sort((a, b) => a - b).flatMap((index) => (question.options[index] === undefined ? [] : [quoted(question.options[index]!)]));
  const typed = answer.other?.trim() ?? "";
  return typed === "" ? chosen.join(", ") : chosen.length === 0 ? typed : `${chosen.join(", ")}, and: ${typed}`;
}

/** Whether the question has an answer: given words, a kept pick, or a skip that leaves it to the agent. */
export const isAnswered = (question: WizardQuestion, answer: Answer | undefined): boolean => answer?.kind === "skip" || answerText(question, answer) !== undefined;

/** An answer that is not the agent's pick: it changes the plan. A question the agent gave no pick is changed by any answer. */
export function isChange(question: WizardQuestion, answer: Answer | undefined): boolean {
  const words = answerText(question, answer);
  if (words === undefined) return false;
  return words !== answerText(question, defaultAnswer(question));
}

/** How many questions have an answer you gave (or kept). */
export const answeredCount = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): number => questions.filter((question) => isAnswered(question, answers.get(question.key))).length;

/** The answers to the agent's own questions that differ from its pick (`all` false), or every one (`all` true: a reply to a question that stopped the step). */
export function askedAnswers(questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>, all: boolean): QuestionAnswer[] {
  return questions.flatMap((question) => {
    if (question.source !== "asks") return [];
    const given = answers.get(question.key) ?? (all ? defaultAnswer(question) : undefined);
    const words = noteWords(question, given);
    if (words !== undefined) {
      if (isChange(question, given)) return [{ title: question.title, pick: question.pick, answer: words }];
      // A kept pick is not repeated: "keep your pick" says it.
      return all ? [{ title: question.title, pick: question.pick, answer: words, keep: true as const }] : [];
    }
    return all && given?.kind === "skip" ? [{ title: question.title, pick: question.pick, answer: "you decide" }] : [];
  });
}

/** The words of the answers that change the plan's choices, by choice: what the note is made of. */
export function changedChoices(questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): ReadonlyMap<number, string> {
  const changed = new Map<number, string>();
  for (const question of questions) {
    const answer = answers.get(question.key);
    if (question.choiceId !== undefined && isChange(question, answer)) changed.set(question.choiceId, noteWords(question, answer)!);
  }
  return changed;
}

/** The first question with no answer; the last screen's place (the count) when all have one. */
export const firstOpen = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): number => {
  const at = questions.findIndex((question) => !isAnswered(question, answers.get(question.key)));
  return at < 0 ? questions.length : at;
};

export interface Wizard {
  readonly open: boolean;
  /** The screen: a question's place, or the number of questions for the last screen. */
  readonly at: number;
  /** After "Change" on the last screen: the next screen goes back to it. */
  readonly fromEnd: boolean;
  readonly answers: ReadonlyMap<string, Answer>;
  readonly show: (at: number, fromEnd?: boolean) => void;
  readonly later: () => void;
  readonly setAt: (at: number) => void;
  readonly answer: (key: string, answer: Answer | undefined) => void;
}

// The answers you gave, kept for each decision until it is resolved: closing the full view or leaving the page does not
// lose them, and every Approve of that decision (drawer, Needs you row, bar) sends them. The key is `questionKey(item)`.
const kept = new Map<string, ReadonlyMap<string, Answer>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyMap<string, Answer> = new Map();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const changed = () => listeners.forEach((listener) => listener());

/** The answers kept for a decision; re-reads when they change. */
export function useKeptAnswers(storeKey: string | undefined): ReadonlyMap<string, Answer> {
  return useSyncExternalStore(subscribe, () => (storeKey === undefined ? NONE : (kept.get(storeKey) ?? NONE)));
}

/** Forgets the answers of a decision: it was resolved. Without a key it forgets all (for tests). */
export function dropAnswers(storeKey?: string): void {
  if (storeKey === undefined) kept.clear();
  else kept.delete(storeKey);
  changed();
}

/** What Approve of this item's decision sends with the answers you changed: no text when none changed. */
export function pendingAnswers(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, answers: ReadonlyMap<string, Answer>): PlanNote {
  const decision = item.decision;
  // Approve carries words only on a plan approval with no change to review (the engine refuses them on any other).
  if (decision?.kind !== "plan_approval" || decision.hasDiff === true || decision.proposes === "no_change") return { text: "", changes: 0, tooLong: false };
  const questions = wizardQuestions(item, undefined);
  return answersNote(waitingPlan(item)?.choices ?? [], changedChoices(questions, answers), askedAnswers(questions, answers, false));
}

/** What "Send N changes to Builder" sends with Request changes: the answers to a Builder's doubts that differ from its pick. */
export const doubtsNote = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): PlanNote =>
  questionsNote(askedAnswers(questions, answers, false), "My answers to your questions about this change. Change the work to match them:");

/** What a reply to a question that stopped the step sends: every question with its answer, kept picks too. */
export const replyNote = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): PlanNote =>
  questionsNote(askedAnswers(questions, answers, true), "My answers to your questions. Go on with them:");

/** Forgets the answers of every decision that an update of the items shows is gone: resolved, or replaced by another. */
export function pruneAnswers(items: readonly Pick<ItemRecord, "id" | "decision">[]): void {
  const current = new Map(items.map((item) => [item.id as string, questionKey(item)]));
  for (const key of [...kept.keys()]) {
    const now = current.get(key.split(" ")[0]!);
    if (now !== undefined && now !== key) kept.delete(key);
  }
  changed();
}

/** How many answers to a Builder's doubts differ from its pick: Approve cannot carry them, so it waits for "Send N changes". */
export function doubtChanges(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, answers: ReadonlyMap<string, Answer>): number {
  if (item.decision?.kind !== "plan_approval" || item.decision.hasDiff !== true) return 0;
  return doubtsNote(wizardQuestions(item, undefined), answers).changes;
}

/** How many characters the answers kept for this decision are over what one note can carry; 0 when they fit. */
export function answersOver(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, answers: ReadonlyMap<string, Answer>): number {
  const pending = pendingAnswers(item, answers);
  return pending.tooLong ? pending.text.length - PLAN_NOTE_LIMIT : 0;
}

/** Whether Approve of this decision must wait: the kept answers are too long to send. */
export const approveBlocked = (item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">): boolean => {
  const answers = kept.get(questionKey(item)) ?? NONE;
  return answersOver(item, answers) > 0 || doubtChanges(item, answers) > 0;
};

/** The note an Approve sends: the one given, or else the kept answers you changed. Never called while `approveBlocked`. */
export function approveNote(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, choice: string, note: string | undefined): string | undefined {
  if (choice !== "approve" || note !== undefined) return note;
  const pending = pendingAnswers(item, kept.get(questionKey(item)) ?? NONE);
  return pending.changes > 0 ? pending.text : undefined;
}

/**
 * The wizard's state for one question: it starts closed, and a new question (another decision) starts again.
 * The answers are kept apart (above), so Later, a closed view and another page leave them.
 */
export function useWizard(resetKey: string | undefined): Wizard {
  interface State {
    readonly key: string | undefined;
    readonly open: boolean;
    readonly at: number;
    readonly fromEnd: boolean;
  }
  const fresh = (key: string | undefined): State => ({ key, open: false, at: 0, fromEnd: false });
  const [stored, setState] = useState<State>(() => fresh(resetKey));
  // What was kept for another question is not this one's: it reads as new at once, with no render in between.
  const state = stored.key === resetKey ? stored : fresh(resetKey);
  const update = useCallback((change: (was: State) => Partial<State>) => setState((was) => ({ ...(was.key === resetKey ? was : fresh(resetKey)), ...change(was.key === resetKey ? was : fresh(resetKey)) })), [resetKey]);
  const show = useCallback((at: number, fromEnd = false) => update(() => ({ open: true, at, fromEnd })), [update]);
  const later = useCallback(() => update(() => ({ open: false, fromEnd: false })), [update]);
  const setAt = useCallback((at: number) => update(() => ({ at, fromEnd: false })), [update]);
  const answers = useKeptAnswers(resetKey);
  const answer = useCallback(
    (key: string, given: Answer | undefined) => {
      if (resetKey === undefined) return;
      const next = new Map(kept.get(resetKey) ?? NONE);
      if (given === undefined) next.delete(key);
      else next.set(key, given);
      kept.set(resetKey, next);
      changed();
    },
    [resetKey],
  );
  return { open: state.open, at: state.at, fromEnd: state.fromEnd, answers, show, later, setAt, answer };
}
