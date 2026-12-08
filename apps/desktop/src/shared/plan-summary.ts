// What a plan the engineer approves says about its choices, reach and risks, as the cards, the
// Output tab and the reader show it, and the note "Change…" composes for the next plan. Pure
// functions over what the engine stored (`said.plan`); agent text passes through untouched and is
// drawn as text by the screens. Type imports only: the renderer and its tests both use this file.
import type { PlanChoice, PlanSummary, ReachKind, Said } from "@tokama/core";

/** The card shows this many risks; the reader and the Output tab show all that were carried. Choices are never cut from the card. */
export const CARD_RISKS = 2;
/** The longest note the engine takes for Request changes. */
export const PLAN_NOTE_LIMIT = 2000;

/** The reach rows, always in this order. */
export const REACH_ORDER: readonly ReachKind[] = ["files", "deps", "services", "secrets"];

export interface ChoiceRow {
  /** Where the choice stands in what the agent wrote: edits are kept by it. */
  readonly id: number;
  readonly choice: PlanChoice;
  /** Set when an earlier plan of the same step had this choice: its answer changed, or the choice is new. */
  readonly mark?: { readonly kind: "changed"; readonly was: string } | { readonly kind: "new" } | undefined;
}

export interface ReachRow {
  readonly kind: ReachKind;
  /** `value` is what the agent wrote, `none` that it wrote none, `unsaid` that it left the line out. */
  readonly state: "value" | "none" | "unsaid";
  readonly value?: string | undefined;
  readonly note?: string | undefined;
}

export interface PlanView {
  readonly choices: readonly ChoiceRow[];
  /** Choices past the ones shown: the ones the card cuts and the ones the engine only counted. */
  readonly moreChoices: number;
  readonly reach: readonly ReachRow[];
  readonly risks: readonly string[];
  readonly moreRisks: number;
  /** The agent wrote choices but not every reach line and a risk: some lines may be missing. */
  readonly partial: boolean;
  /** "2 changed since the last plan · 1 new · 3 as before"; undefined without an earlier plan. */
  readonly changes?: string | undefined;
}

/** The plan has nothing in it: the agent left the lines out. */
export const planIsEmpty = (plan: PlanSummary): boolean => plan.choices.length === 0 && plan.reach.length === 0 && plan.risks.length === 0;

/** The plan a card, the Output tab and the reader lead with; none for an old record, an empty plan, and an answer that says no change is needed. */
export function leadingPlan(said: Pick<Said, "plan" | "noChange"> | undefined): PlanSummary | undefined {
  return said?.plan === undefined || said.noChange === true || planIsEmpty(said.plan) ? undefined : said.plan;
}

/**
 * What a card says when the agent did not write the lines: `first_lines` when it wrote no headline
 * either, `headline` when it wrote the headline only. Undefined when the plan has something.
 */
export function planFallback(said: Pick<Said, "source" | "plan" | "noChange">): "first_lines" | "headline" | undefined {
  if (said.plan === undefined || said.noChange === true || !planIsEmpty(said.plan)) return undefined;
  return said.source === "headline" ? "headline" : "first_lines";
}

const key = (text: string | undefined): string => (text ?? "").replace(/^unsure\s*:\s*/i, "").trim().toLowerCase();

/** The plan's choices as rows, with marks against the earlier plan of the step. */
export function planMarks(current: readonly PlanChoice[], previous: readonly PlanChoice[] | undefined): ChoiceRow["mark"][] {
  if (previous === undefined || previous.length === 0) return current.map(() => undefined);
  return current.map((choice) => {
    // A choice without a first part cannot be matched.
    const was = key(choice.open) === "" ? undefined : previous.find((old) => key(old.open) === key(choice.open));
    if (was === undefined) return { kind: "new" as const };
    return key(was.picked) === key(choice.picked) ? undefined : { kind: "changed" as const, was: was.picked };
  });
}

/**
 * The plan as the screens draw it. `limits` cuts the choices and risks for the card; the Output tab
 * and the reader show all that were carried. A choice the agent is unsure about comes first.
 */
export function planView(plan: PlanSummary, previous: PlanSummary | undefined, limits?: { readonly choices: number; readonly risks: number }): PlanView {
  const marks = planMarks(plan.choices, previous?.choices);
  const rows = plan.choices.map((choice, id): ChoiceRow => ({ id, choice, mark: marks[id] }));
  // Stable: the agent's order inside each group.
  const ordered = [...rows.filter((row) => row.choice.unsure === true), ...rows.filter((row) => row.choice.unsure !== true)];
  const choices = limits === undefined ? ordered : ordered.slice(0, limits.choices);
  const risks = limits === undefined ? plan.risks : plan.risks.slice(0, limits.risks);
  const reach = REACH_ORDER.map((kind): ReachRow => {
    const line = plan.reach.find((candidate) => candidate.kind === kind);
    if (line === undefined) return { kind, state: "unsaid" };
    return { kind, state: line.none === true ? "none" : "value", value: line.value, note: line.note };
  });
  const changed = rows.filter((row) => row.mark?.kind === "changed").length;
  const fresh = rows.filter((row) => row.mark?.kind === "new").length;
  const same = rows.length - changed - fresh;
  const changes = previous === undefined || previous.choices.length === 0 || (changed === 0 && fresh === 0) ? undefined : [changed > 0 ? `${changed} changed since the last plan` : undefined, fresh > 0 ? `${fresh} new` : undefined, same > 0 ? `${same} as before` : undefined].filter(Boolean).join(" · ");
  const partial = plan.choices.length > 0 && (reach.some((row) => row.state === "unsaid") || plan.risks.length === 0);
  return { choices, moreChoices: plan.choices.length - choices.length + plan.moreChoices, partial, reach, risks, moreRisks: plan.risks.length - risks.length + plan.moreRisks, changes };
}

/** The earlier plan of the step to compare with: the latest attempt before the shown one that said choices. */
export function previousPlan(attempts: readonly { readonly attempt: number; readonly said?: Said | undefined }[] | undefined, attempt: number): PlanSummary | undefined {
  return attempts?.findLast((candidate) => candidate.attempt < attempt && (candidate.said?.plan?.choices.length ?? 0) > 0)?.said?.plan;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The most characters of the agent's label, and of its pick, that the answers note quotes. */
const ANSWER_QUOTE_LIMIT = 80;
/**
 * Cuts to `max` characters (whole code points), ending with … when cut. This file cannot import
 * core values, so it keeps its own cut; it counts code points, unlike core's cutText (UTF-16
 * units, cut between graphemes).
 */
const cut = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

/** What a choice is called in the note: its first part, or its answer when the agent wrote no first part. */
const labelOf = (choice: PlanChoice): string => choice.open ?? choice.picked;

export interface PlanNote {
  /** The exact text the agent gets; empty when nothing was said. */
  readonly text: string;
  /** Rows with words of their own. */
  readonly changes: number;
  /** Over the engine's limit: it cannot be sent. */
  readonly tooLong: boolean;
}

/**
 * The note of Request changes: the changed rows quoting their old answer, then the other rows to
 * keep, then the free note. The agent does not see its old plan, so every row says what was
 * decided. The Keep rows go first when the note grows past the limit: "Other choices: decide
 * again." stands in for them. With no changed row the free note is the whole note.
 */
export function planNote(choices: readonly PlanChoice[], edits: ReadonlyMap<number, string>, free: string): PlanNote {
  const changed = choices.flatMap((choice, id) => {
    const words = oneLine(edits.get(id) ?? "");
    return words === "" ? [] : [{ id, line: `- ${oneLine(labelOf(choice))}: you picked "${oneLine(choice.picked)}". Instead: ${words}` }];
  });
  const also = oneLine(free);
  if (changed.length === 0) return { text: also, changes: 0, tooLong: also.length > PLAN_NOTE_LIMIT };
  const head = ["Plan again with these changes. Keep the first part of every CHOICE line exactly as written below.", "Change:", ...changed.map((row) => row.line)];
  const tail = also === "" ? [] : [`Also: ${also}`];
  const kept = choices.flatMap((choice, id) => (changed.some((row) => row.id === id) ? [] : [`- ${oneLine(labelOf(choice))}: ${oneLine(choice.picked)}`]));
  const withKeep = [...head, ...(kept.length > 0 ? ["Keep:", ...kept] : []), ...tail].join("\n");
  const text = withKeep.length <= PLAN_NOTE_LIMIT || kept.length === 0 ? withKeep : [...head, ...tail, "Other choices: decide again."].join("\n");
  return { text, changes: changed.length, tooLong: text.length > PLAN_NOTE_LIMIT };
}

/**
 * The note "Build with these" sends with Approve: only the answers you changed, each with the pick it replaces.
 * The plan stays as written and is not planned again, so there is no Keep part. Empty when no answer changed.
 */
export function answersNote(choices: readonly PlanChoice[], edits: ReadonlyMap<number, string>, asked: readonly QuestionAnswer[] = []): PlanNote {
  const lines = choices.flatMap((choice, id) => {
    const words = oneLine(edits.get(id) ?? "");
    // The agent's words are quoted as JSON strings, so a quote or "My answer:" inside them stays inside the quotes and never passes for the engineer's answer.
    // Each is cut to ANSWER_QUOTE_LIMIT first, so a few answers with long agent text still fit one note.
    return words === "" ? [] : [`- ${JSON.stringify(cut(oneLine(labelOf(choice)), ANSWER_QUOTE_LIMIT))}: the plan picked ${JSON.stringify(cut(oneLine(choice.picked), ANSWER_QUOTE_LIMIT))}. My answer: ${words}`];
  });
  lines.push(...asked.map((one) => questionLine(one, "the plan")));
  if (lines.length === 0) return { text: "", changes: 0, tooLong: false };
  const text = ["My answers to the questions the plan left open. Build the plan with these answers:", ...lines].join("\n");
  return { text, changes: lines.length, tooLong: text.length > PLAN_NOTE_LIMIT };
}

/** An answer to a question the agent asked: its title and pick as the agent wrote them, and the engineer's words. */
export interface QuestionAnswer {
  readonly title: string;
  /** What the agent suggested; undefined when it suggested nothing. */
  readonly pick?: string | undefined;
  /** The answer as a note says it: the agent's options as JSON strings, the engineer's own words bare. */
  readonly answer: string;
  /** The engineer kept the agent's pick: the line says "keep your pick" and does not repeat it. */
  readonly keep?: true | undefined;
}

/** One line of an answers note, the agent's words quoted as JSON strings as in `answersNote`. `who` is what suggested the pick. */
const questionLine = (asked: QuestionAnswer, who: string): string => {
  const title = JSON.stringify(cut(oneLine(asked.title), ANSWER_QUOTE_LIMIT));
  if (asked.keep === true) return `- ${title}: keep your pick`;
  return `- ${title}: ${asked.pick === undefined ? "no pick was suggested" : `${who} suggested ${JSON.stringify(cut(oneLine(asked.pick), ANSWER_QUOTE_LIMIT))}`}. My answer: ${oneLine(asked.answer)}`;
};

/**
 * The note that carries answers to an agent's questions on their own: every answer given is a line, `head` says what to do with
 * them. Used for the reply to a question that stopped the step (every question, kept picks too) and for the changes a Builder's
 * doubts lead to (only the answers that differ from its pick).
 */
export function questionsNote(answers: readonly QuestionAnswer[], head: string): PlanNote {
  if (answers.length === 0) return { text: "", changes: 0, tooLong: false };
  const text = [head, ...answers.map((one) => questionLine(one, "you"))].join("\n");
  return { text, changes: answers.length, tooLong: text.length > PLAN_NOTE_LIMIT };
}

/**
 * Where a plan's risks go while its questions are answered: a risk linked to a choice the agent is unsure about sits on that
 * question's option (`inside`, by the choice's place); every other risk stays with the plan (`loose`), never dropped.
 */
export function splitRisks(plan: Pick<PlanSummary, "choices" | "risks" | "riskLinks">): { readonly loose: readonly string[]; readonly inside: ReadonlyMap<number, string> } {
  const inside = new Map<number, string>();
  const used = new Set<number>();
  for (const link of plan.riskLinks ?? []) {
    const risk = plan.risks[link.risk];
    if (risk !== undefined && plan.choices[link.choice]?.unsure === true && !inside.has(link.choice)) {
      inside.set(link.choice, risk);
      used.add(link.risk);
    }
  }
  return { loose: plan.risks.filter((_, at) => !used.has(at)), inside };
}
