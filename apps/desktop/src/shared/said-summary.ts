// What a reviewer's must-fix lines and the evidence of an answer or investigation say, as the
// cards, the Output tab and the reader show them: the words of each part, from what the engine
// stored (`said.review`, `said.findings`). Pure functions; agent text passes through untouched and
// is drawn as text by the screens. Type imports only: the renderer and its tests both use this file.
import type { EvidenceCheck, EvidenceNote, FindingsSaid, PlacedNote, ReviewSaid, Said } from "@tokama/core";

/** The verdict of a review attempt: its result is the engine's reading of the `VERDICT:` line. */
export type Verdict = "approve" | "changes";

export const verdictOf = (result: string | undefined): Verdict | undefined => (result === "passed" ? "approve" : result === "failed" ? "changes" : undefined);

export interface ReviewView {
  readonly verdict: Verdict;
  /** "Changes needed · 2 must-fix", "Approved · nothing to fix", "Changes needed". The screen draws the mark and the words. */
  readonly head: string;
  /** The status of the mark: ✕ for changes (also for an approve with must-fix lines: the stricter reading wins), ✓ for a clean approve. */
  readonly tone: "changes" | "approved";
  readonly rows: readonly PlacedNote[];
  /** Must-fix lines the engine only counted. */
  readonly more: number;
  /** The verdict line said approve and the agent still listed must-fix lines: the loop went on. */
  readonly approvedWithMust: boolean;
  /** Changes were asked for and no line says what: the notes are what there is, and they start open. */
  readonly notesOpen: boolean;
  /** The first place named, for the closed line. Only with rows. */
  readonly firstWhere: string | undefined;
}

/** How many points the agent wrote under its headline; the lines after the first line of a reply with no headline are not points. */
export const pointCount = (said: Pick<Said, "source" | "points" | "morePoints"> | undefined): number => (said === undefined || said.source !== "headline" ? 0 : said.points.length + said.morePoints);

/**
 * The review as the screens draw it. Undefined for a record from before the lines existed, and for
 * an attempt with no verdict: those keep today's drawing, from the output's own summary. An
 * approval that carries points says how many; "nothing to fix" only when it carries none.
 */
export function reviewView(review: ReviewSaid | undefined, verdict: Verdict | undefined, points = 0): ReviewView | undefined {
  if (review === undefined || verdict === undefined) return undefined;
  const count = review.mustFix.length + review.moreMustFix;
  const must = count > 0;
  const approved = points > 0 ? `Approved · ${points} ${points === 1 ? "point" : "points"}` : "Approved · nothing to fix";
  return {
    verdict,
    head: must ? `Changes needed · ${count} must-fix` : verdict === "approve" ? approved : "Changes needed",
    tone: must || verdict === "changes" ? "changes" : "approved",
    rows: review.mustFix,
    more: review.moreMustFix,
    approvedWithMust: verdict === "approve" && must,
    notesOpen: verdict === "changes" && !must,
    firstWhere: review.mustFix.find((row) => row.where !== undefined)?.where,
  };
}

/** "The verdict line said approve, so Finish went on." */
export const approvedWithMustLine = (next: string): string => `The verdict line said approve, so ${next} went on.`;

/** The words of each way an evidence line was gathered. */
export const EVIDENCE_CHECK_WORDS: Record<EvidenceCheck, string> = { checked: "checked", again: "checked again", earlier: "from earlier notes", not: "not checked" };

/** "2 checked · 3 checked again · 1 from earlier notes · 1 not checked": the kinds that occur, in that order, over all the lines the engine read; undefined when no line has a mark. */
export function evidenceChecksLine(checks: FindingsSaid["checks"]): string | undefined {
  if (checks === undefined) return undefined;
  const kinds = (Object.keys(EVIDENCE_CHECK_WORDS) as EvidenceCheck[]).flatMap((kind) => (checks[kind] === 0 ? [] : [`${checks[kind]} ${EVIDENCE_CHECK_WORDS[kind]}`]));
  return kinds.length === 0 ? undefined : kinds.join(" · ");
}

/**
 * What the follow-ups added, with a line that has the same place and words as an earlier one
 * counted once: the later line (a re-run) wins, so the line is drawn once with its new mark.
 * `replaced` holds the indexes of the findings lines a follow-up line took over.
 */
export function mergeEvidence(evidence: readonly EvidenceNote[], added: readonly EvidenceNote[]): { readonly added: readonly EvidenceNote[]; readonly replaced: ReadonlySet<number> } {
  const key = (note: EvidenceNote): string => JSON.stringify([note.where, note.what]);
  const latest = new Map(added.map((note) => [key(note), note]));
  const replaced = new Set(evidence.flatMap((note, index) => (latest.has(key(note)) ? [index] : [])));
  return { added: [...latest.values()], replaced };
}

/** The counts of the findings plus the marks of the lines a follow-up added, so the kinds add up to the label's number; `replaced` are the findings lines a follow-up line took over: their marks go. Undefined when no line has a mark. */
export function checksWithAdded(checks: FindingsSaid["checks"], added: readonly EvidenceNote[], replaced: readonly EvidenceNote[] = []): FindingsSaid["checks"] {
  const sum = { checked: 0, again: 0, earlier: 0, not: 0, ...checks };
  for (const note of added) if (note.check !== undefined) sum[note.check] += 1;
  for (const note of replaced) if (note.check !== undefined) sum[note.check] -= 1;
  return sum.checked + sum.again + sum.earlier + sum.not === 0 ? undefined : sum;
}

export interface FindingsView {
  readonly evidence: readonly EvidenceNote[];
  /** Evidence lines the engine only counted. */
  readonly more: number;
  /** The next step the agent recommended; undefined when it gave none (the card says so). */
  readonly next: string | undefined;
  /** The count in the label: "EVIDENCE · 3". */
  readonly count: number;
  /** How many of all the lines, shown or only counted, started with each marker; undefined when none did. */
  readonly checks: FindingsSaid["checks"];
}

/**
 * The evidence and next step of an answer or investigation. Undefined for a record from before
 * the lines existed and for a reply that wrote neither: those keep today's card.
 */
export function findingsView(findings: FindingsSaid | undefined): FindingsView | undefined {
  if (findings === undefined || (findings.evidence.length === 0 && findings.next === undefined)) return undefined;
  return { evidence: findings.evidence, more: findings.moreEvidence, next: findings.next, count: findings.evidence.length + findings.moreEvidence, checks: findings.checks };
}

/** The findings a card leads with, from what the step said. */
export const leadingFindings = (said: Pick<Said, "findings"> | undefined): FindingsView | undefined => findingsView(said?.findings);

/** The most text New work takes. */
export const FOLLOW_UP_LIMIT = 4000;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The text "Start work from this…" puts in New work: the question, the answer, the evidence and
 * the next step. Over the limit the evidence rows go first, from the last, then the next step
 * (the line the work starts from stays longest), then the end of the text is cut (never between
 * the two halves of an emoji).
 */
export function followUp(question: string, headline: string, points: readonly string[], findings: FindingsView | undefined, asked: readonly { readonly question: string; readonly answer?: string | undefined; readonly newEvidence?: readonly EvidenceNote[] | undefined }[] = []): string {
  const answered = asked.flatMap((entry) => [`- You asked: ${oneLine(entry.question)}`, ...(entry.answer === undefined ? [] : [`  The answer: ${oneLine(entry.answer)}`])]);
  const head = [question.trim(), "", `The answer: ${headline}`, ...points.map((point) => `- ${point}`), ...(answered.length > 0 ? ["", "Follow-ups:", ...answered] : [])];
  const evidence = findings?.evidence ?? [];
  const merged = mergeEvidence(evidence, asked.flatMap((entry) => entry.newEvidence ?? []));
  const rows = [...evidence.filter((_, index) => !merged.replaced.has(index)), ...merged.added].map((row) => `- ${row.check === undefined ? "" : `${EVIDENCE_CHECK_WORDS[row.check]}: `}${row.where === undefined ? "" : `${oneLine(row.where)}: `}${oneLine(row.what)}`);
  const next = findings?.next === undefined ? undefined : `Next step: ${oneLine(findings.next)}`;
  const build = (evidence: readonly string[], withNext: boolean): string => [...head, ...(evidence.length > 0 ? ["", "Evidence:", ...evidence] : []), ...(withNext && next !== undefined ? ["", next] : [])].join("\n");
  let text = build(rows, true);
  for (let shown = rows.length; text.length > FOLLOW_UP_LIMIT && shown > 0; shown--) text = build(rows.slice(0, shown - 1), true);
  if (text.length > FOLLOW_UP_LIMIT) text = build([], false);
  if (text.length <= FOLLOW_UP_LIMIT) return text;
  // The limit counts UTF-16 units; a cut between the two halves of an emoji drops the first half.
  const cut = text.slice(0, FOLLOW_UP_LIMIT);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
