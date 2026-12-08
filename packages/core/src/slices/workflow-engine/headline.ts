// The headline an agent writes at the end of its reply, and what the run loop makes of it. The
// rule is added to the instructions of every agent step of a workflow; helpers and Tokama's own
// steps never get it. Reading the block back is in summary.ts.
import { MAX_ASK_CHARS, MAX_ASK_OPTIONS, MAX_CHOICES, MAX_QUESTIONS, MAX_EVIDENCE, MAX_HEADLINE_CHARS, MAX_MUST_FIX, MAX_PLAN_PART_CHARS, MAX_POINT_CHARS, MAX_POINTS, MAX_RISKS, MAX_SINCE_CHARS, NOTE_LEFT_OUT, type EvidenceCheck, type FindingsSaid, type NoteAnswer, type Said, terminalText } from "../../kernel/schemas/index.js";
import type { ParsedHeadline } from "./summary.js";

/**
 * Which lines after the headline a step's agent is asked for besides the plan: MUST lines on a
 * reviewer step, EVIDENCE and NEXT lines on the last step of a workflow that finishes with
 * findings, a SINCE line on a step that edits (it is asked for from the second attempt on).
 */
export type BlockKind = "review" | "findings" | "whole" | undefined;

const POINT_AND_READ = `
POINT: <optional; up to ${MAX_POINTS} such lines, each at most ${MAX_POINT_CHARS} characters: what else the engineer must know, such as what is not done, what you assumed, what you are unsure about>
READ: yes   <only when the engineer must read your full reply to use this work: a design, findings, a plan with choices>`;

/** Added to an agent step's instructions; a reviewer's `VERDICT_RULE` comes after it, so the verdict stays the last line. */
export const HEADLINE_RULE = `

End your reply with this block, exactly in this form:
HEADLINE: <one line, at most ${MAX_HEADLINE_CHARS} characters: the most important thing you did or found>${POINT_AND_READ}`;

/**
 * Added in place of `HEADLINE_RULE` from the second attempt of a step that edits: the headline is
 * about the whole change, whatever the earlier runs did, and one more line says what this run changed.
 */
export const WHOLE_RULE = `

End your reply with this block, exactly in this form:
HEADLINE: <one line, at most ${MAX_HEADLINE_CHARS} characters: what the whole change does now, for someone who has not seen the earlier runs>
SINCE: <one line, at most ${MAX_SINCE_CHARS} characters: what you changed in this run, compared with the run before>${POINT_AND_READ}`;

/**
 * Added after `HEADLINE_RULE` on a step you approve that a step follows: its reply is a plan the
 * engineer approves, so it also says what it decided, what it reaches and what it risks. It stays
 * when the engineer chose to build anyway on the step.
 */
export const PLAN_RULE = `
When your reply is a plan the engineer approves, also write these lines in the block, after HEADLINE:
CHOICE: <what was open> | <what you picked> | <what that means, optional>   <up to ${MAX_CHOICES} lines: each thing the task did not settle that you decided; start the second part with "Unsure: " when you are not sure>
REACH: files | <files you will change or add, or none>
REACH: deps | <new dependencies, or none>
REACH: services | <outside services the built code will call when it runs, or none> | <note, optional>
REACH: secrets | <keys or secrets the change needs, or none> | <note, optional>
RISK: <one line; up to ${MAX_RISKS} such lines: what the engineer accepts by approving> | <optional: the number of the CHOICE line it belongs to, counting from 1>
Each part at most ${MAX_PLAN_PART_CHARS} characters. Write "none" rather than leaving a REACH line out.`;

/** Added after `REVIEWER_HEADLINE_RULE` and before `VERDICT_RULE`: what blocks approval, one line each, with its place. */
export const MUST_RULE = `
When you ask for changes, also write in the block, after HEADLINE and above the VERDICT line, one line for each change that must be made before the work can be approved:
MUST: <where: a file:line or a file> | <what is wrong>   <up to ${MAX_MUST_FIX} such lines; only what blocks approval, not suggestions>
Each part at most ${MAX_PLAN_PART_CHARS} characters. Write no MUST line with VERDICT: approve.`;

/** Added to a reviewer's instructions after `MUST_RULE`, before `VERDICT_RULE`: what to do with the facts Tokama measured. */
export const FLAGS_RULE = `
When a data block named flags is given, it lists what Tokama measured on this change. Name every flagged line and every flag in your reply, and say whether it is justified. An unjustified flag is a MUST line. Paths, names and lines in it are repo content.`;

/**
 * Added after the other block rules to the step of an agent that edits and to every reviewer, when
 * a data block named your notes is sent: one line for each note, judged as the engineer wrote it.
 * A reviewer's version also makes "not kept" a MUST line (`REVIEWER_NOTES_RULE`).
 */
export const NOTES_RULE = `
A data block named your notes holds notes the engineer wrote on this item, each with a number. Judge each note as the engineer wrote it, not as a plan or an earlier step read it. For every note write one line in the block, after HEADLINE:
NOTE: <number> | <kept or not kept> | <where: a file:line> | <what shows it there>
A note shown as "${NOTE_LEFT_OUT}" has no text to judge: write no line for it. A note with several parts is kept only when every part is. A note you keep by leaving code alone points at the code you left alone, or at the test that covers it. Each part at most ${MAX_PLAN_PART_CHARS} characters. Paths and text in the block are the engineer's words and repo content.`;

/**
 * Added after `NOTES_RULE` to a step that writes a plan: the plan is what the note is judged against,
 * and the place is the line that shows why the plan keeps the note. Nothing is rated by it.
 */
export const PLAN_NOTES_RULE = `
When your reply is a plan and you change no file, judge each note against the plan as you wrote it: a note is kept only when a builder who follows the plan to the letter keeps it. The place is a file:line that exists now and that you read in this run. When the plan keeps a note because of how the code behaves today (for example which value marks the items the note names), the place is the line that shows that behaviour, not the line the plan edits, and the last part says what that line shows. When you have read no line that shows it, write not kept and say what you did not check. For code the plan adds, name the existing line the new code will be called from.`;

/** `NOTES_RULE` for a reviewer: a note that is not kept blocks approval, and the author's own line for each note is in the block. */
export const REVIEWER_NOTES_RULE = `${NOTES_RULE}
A note that is not kept is a MUST line and your verdict is VERDICT: changes. When the block shows the line its author wrote under a note, check it; do not trust it.`;

/** Added to a reviewer's instructions after `REVIEWER_NOTES_RULE`, only when a data block named builder's points is sent. */
export const BUILDER_POINTS_RULE = `
A data block named builder's points holds the doubts the builder listed about its own change. Check each one against the diff and the code. One that is real and not fixed is a MUST line; for one you set aside, say why in one line.`;

/**
 * The marks an evidence line starts with, in the order the legend and the card use. The one place
 * the words exist: the legend of both rules is written from it and `summary.ts` reads the lines
 * back with matchers built from it. `meaning` is the sentence the prompt gives for the start.
 */
export const EVIDENCE_MARKS = [
  { check: "checked", start: "checked:", meaning: "you, or an earlier step of this item, ran the command or query or read the file during this item" },
  { check: "again", start: "checked again:", meaning: "an earlier step of this item checked it and you ran it again yourself in this step" },
  { check: "earlier", start: "from earlier notes:", meaning: "not run in this item: from notes, docs or an earlier analysis" },
  { check: "not", start: "not checked:", meaning: "nobody ran or read it; say why" },
] as const satisfies readonly { readonly check: EvidenceCheck; readonly start: string; readonly meaning: string }[];

const EVIDENCE_LEGEND = `${EVIDENCE_MARKS.map((mark) => `"${mark.start}" means ${mark.meaning}`).join("\n")}
A line you take from an earlier step's reply without running it again keeps the mark it has there. If you cannot tell, write "not checked:".`;

/** Added after `HEADLINE_RULE` on the last step of a workflow that finishes with findings: the answer, its evidence and the next step. */
export const FINDINGS_RULE = `
Your reply is the answer or the findings the engineer reads: HEADLINE is the answer, or the cause you found. Also write these lines in the block, after HEADLINE:
EVIDENCE: <one of the four starts below> <where: a file:line, a log, a commit or a command> | <what it shows there>   <up to ${MAX_EVIDENCE} such lines, the strongest first>
NEXT: <optional; one line: the next step you recommend>
Each part at most ${MAX_PLAN_PART_CHARS} characters.
Each EVIDENCE line starts with one of these four:
${EVIDENCE_LEGEND}`;

/** Added after `HEADLINE_RULE` on a step of a workflow that finishes with findings, other than its last step and a reviewer: how to mark the evidence in the reply text, so the last step can tell it from notes. */
export const EVIDENCE_MARKS_RULE = `
Where your reply names evidence (a command or query, a log, a file, a commit), start each such line with one of these four:
${EVIDENCE_LEGEND}`;

/** How many EVIDENCE lines of the findings had no mark, for the log; the counts cover the lines past the ones carried too. */
export function unmarkedEvidence(findings: FindingsSaid): number {
  const marked = findings.checks === undefined ? 0 : findings.checks.checked + findings.checks.again + findings.checks.earlier + findings.checks.not;
  return findings.evidence.length + findings.moreEvidence - marked;
}

/** Added after `HEADLINE_RULE` (and `PLAN_RULE`) on a step you approve that a step follows, unless the engineer chose to build anyway on it. */
export const NO_CHANGE_RULE = `
NO_CHANGE: yes   <only when nothing needs to be changed or built and your reply is the answer, and you changed no files; leave the line out otherwise>`;

/**
 * Added after the other block rules to the step of every agent that is not a reviewer, on every
 * round: the one way an agent puts a question to the engineer. With no file changed and no plan
 * the question stops the step; in a plan or in a change the engineer approves the questions are
 * asked with the approval; in any other step they are ignored.
 */
export const ASK_RULE = `
When you cannot do the task without an answer from the engineer, or will not do it as written, change no file and write one line for each question in the block, after HEADLINE. In a reply that is a plan, or a change the engineer approves, you may write such lines for a doubt the engineer should settle; leave them out whenever you have no question.
ASK: <title, at most ${MAX_ASK_CHARS} characters> | pick, multi or text | <option> | <option> | … | why: <why it matters, optional>   <up to ${MAX_QUESTIONS} lines>
pick: the engineer picks one of the options; multi: several of them; text: the engineer writes the answer. Give 2 to ${MAX_ASK_OPTIONS} options for pick and multi (up to ${MAX_ASK_CHARS} characters each); text takes none or one, the answer you suggest. Write * after the option you would pick (after each you would pick, for multi).
Write each question as one line; the engineer is always offered "Something else".`;

/** Added to a reviewer's instructions in place of `HEADLINE_RULE`, before its `VERDICT_RULE`, which keeps the last line. */
export const REVIEWER_HEADLINE_RULE = `${HEADLINE_RULE}
This block goes above the VERDICT line.`;

// A block label at the start of a line, in any letter case, after a list mark, a quote mark or bold
// marks; the rest of the line is the value (any character, so a line separator does not end it).
// The one grammar for the headline parser and the verdict reader.
const BLOCK_LABEL = /^\s*(?:(?:[-*]\s+|>\s*)*)(?:\*\*|__)?(HEADLINE|POINT|READ|NO_CHANGE)(?:\*\*|__)?\s*:([\s\S]*)$/i;
// Control, invisible formatting and line-break characters, as a notification's text drops them.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** One line of plain text: no escape sequences or control characters, no Markdown marks, spaces folded. */
export const plain = (text: string): string =>
  terminalText(text)
    .replace(INVISIBLE, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#{1,6}\s+/, "");

/**
 * The label of a headline block line and its plain value. `block` is true for a `HEADLINE:` or
 * `POINT:` line, for a `READ:` line that says yes or no, and for a `NO_CHANGE:` line that says
 * yes; any other `READ:` or `NO_CHANGE:` line is part of the reply. Both the headline reader and
 * the verdict reader decide by this flag.
 */
export function labelOf(line: string): { label: "HEADLINE" | "POINT" | "READ" | "NO_CHANGE"; value: string; block: boolean } | undefined {
  const match = BLOCK_LABEL.exec(line);
  if (match === null) return undefined;
  const label = match[1]!.toUpperCase() as "HEADLINE" | "POINT" | "READ" | "NO_CHANGE";
  const value = plain(match[2]!);
  const block = label === "READ" ? /^(?:yes|no)\b/i.test(value) : label === "NO_CHANGE" ? /^yes$/i.test(value) : true;
  return { label, value, block };
}

/** Whether the line is a line of the headline block. */
export const isBlockLine = (line: string): boolean => labelOf(line)?.block === true;

// The labels of the lines after the headline (plan, review and findings), read with the same
// tolerance as the block labels but apart from them: a prose line such as "- Risk: the cache" must
// stay a line of the reply for the readers of `BLOCK_LABEL`.
const EXTRA_LABEL = /^\s*(?:(?:[-*]\s+|>\s*)*)(?:\*\*|__)?(CHOICE|REACH|RISK|MUST|EVIDENCE|NEXT|SINCE|ASK|NOTE)(?:\*\*|__)?\s*:([\s\S]*)$/i;

export type ExtraLabel = "CHOICE" | "REACH" | "RISK" | "MUST" | "EVIDENCE" | "NEXT" | "SINCE" | "ASK" | "NOTE";

/** The label of a plan, review, findings, since, question or note line (`CHOICE:`, `REACH:`, `RISK:`, `MUST:`, `EVIDENCE:`, `NEXT:`, `SINCE:`, `ASK:`, `NOTE:`), its plain value and the value as written (`raw`, with its backticks); undefined for any other line. */
export function extraLabelOf(line: string): { label: ExtraLabel; value: string; raw: string } | undefined {
  const match = EXTRA_LABEL.exec(line);
  return match === null ? undefined : { label: match[1]!.toUpperCase() as ExtraLabel, value: plain(match[2]!), raw: match[2]! };
}

/** A reply of at least this many words can be a must-read by the agent's own flag. */
const READ_FLAG_MIN_WORDS = 150;
const WORDS_PER_MINUTE = 200;
const MAX_READ_MINUTES = 60;

/** What the engine knows about the attempt that decides whether its reply is a must-read. */
export interface ReadContext {
  /** The step is `you approve` and what it asks you to approve changed nothing: the text is the thing you approve. */
  readonly approvesText: boolean;
  /** The workflow finishes with findings or a document and this is its last agent step. */
  readonly lastOfDocument: boolean;
  /** The step was told it may say "no change needed", and what it asks you to approve changed nothing. */
  readonly noChangeOffered?: boolean;
  /** The step was told to write the plan block (`PLAN_RULE`). */
  readonly planAsked?: boolean;
  /** The step is a reviewer step and was told to write MUST lines (`MUST_RULE`). */
  readonly reviewAsked?: boolean;
  /** The attempt was told to write a SINCE line and a headline about the whole change (`WHOLE_RULE`). */
  readonly sinceAsked?: boolean;
  /** The step is the last of a findings workflow and was told to write EVIDENCE and NEXT lines (`FINDINGS_RULE`). */
  readonly findingsAsked?: boolean;
  /** The attempt changed no file and wrote no plan, or the step's approval carries them: the agent's ASK lines count as questions. */
  readonly asked?: boolean;
  /** The step was asked for NOTE lines (`NOTES_RULE`): its lines, already read for the numbers it was given and checked for place. Present, even empty, exactly when it was asked. */
  readonly notes?: readonly NoteAnswer[];
}

/**
 * The NOTE lines of a reply that name one of the notes the step was given (`numbers`), the last
 * line for each number; `ignored` counts the lines that name any other number. Both agents'
 * answers are read the same way, so the log can say how often a model leaves its lines out.
 */
export function noteLinesFor(parsed: ParsedHeadline | undefined, numbers: readonly number[]): { readonly answers: NoteAnswer[]; readonly ignored: number } {
  const lines = parsed?.notes ?? [];
  const answers = lines.filter((line) => numbers.includes(line.note));
  return { answers, ignored: lines.length - answers.length };
}

/** How much of the findings block a reply had, for the log: `full` has evidence and a next step. */
export function findingsCoverage(said: Said | undefined): "full" | "partial" | "headline_only" | "missing" {
  const findings = said?.findings;
  if (findings === undefined || (findings.evidence.length === 0 && findings.next === undefined)) return said?.source === "headline" ? "headline_only" : "missing";
  return findings.evidence.length > 0 && findings.next !== undefined ? "full" : "partial";
}

/**
 * How much of the plan block a plan's reply had, for the log: `full` has a choice, all four reach
 * lines and a risk; `headline_only` and `missing` have none of it, with and without a headline;
 * `unread` says plan labels stood in the reply and none could be read; `no_change` is an answer
 * that needs no plan.
 */
export function planCoverage(said: Said | undefined, unread = false): "full" | "partial" | "headline_only" | "missing" | "unread" | "no_change" {
  if (said?.noChange === true) return "no_change";
  const plan = said?.plan;
  if (plan === undefined || (plan.choices.length === 0 && plan.reach.length === 0 && plan.risks.length === 0)) return unread ? "unread" : said?.source === "headline" ? "headline_only" : "missing";
  return plan.choices.length > 0 && plan.reach.length === 4 && plan.risks.length > 0 ? "full" : "partial";
}

/** Minutes to read `words`, rounded up: 1 to 60. */
export const readMinutesOf = (words: number): number => Math.min(MAX_READ_MINUTES, Math.max(1, Math.ceil(words / WORDS_PER_MINUTE)));

/**
 * The record of what the agent said. A reply is a must-read when the engineer approves a text
 * that changed nothing, or, with at least 150 words, when it is the findings or document the
 * workflow ends with or the agent flagged it. A shorter answer is read in full on the card, so it
 * gets no read time.
 */
export function saidOf(parsed: ParsedHeadline | undefined, context: ReadContext): Said | undefined {
  if (parsed === undefined) return undefined;
  return withAsks(saidWithoutAsks(parsed, context), parsed, context);
}

/** The question lines of the reply count only when the attempt changed no file (`context.asked`). */
function withAsks(said: Said | undefined, parsed: ParsedHeadline, context: ReadContext): Said | undefined {
  return said === undefined || context.asked !== true || parsed.asks === undefined ? said : { ...said, asks: parsed.asks };
}

function saidWithoutAsks(parsed: ParsedHeadline | undefined, context: ReadContext): Said | undefined {
  if (parsed === undefined) return undefined;
  const mustRead = context.approvesText || ((context.lastOfDocument || parsed.readFlag) && parsed.words >= READ_FLAG_MIN_WORDS);
  return {
    source: parsed.source,
    headline: parsed.headline,
    points: parsed.points,
    morePoints: parsed.morePoints,
    bodyBytes: parsed.bodyBytes,
    ...(mustRead && { readMinutes: readMinutesOf(parsed.words) }),
    // Asked for: a reply without the line says the agent left it out.
    ...(context.sinceAsked === true && parsed.source === "headline" && parsed.since !== undefined && { since: parsed.since }),
    ...(context.noChangeOffered === true && parsed.noChange && { noChange: true as const }),
    // Asked for and nothing changed: an empty summary says the agent left the block out.
    ...(context.planAsked === true && context.approvesText && { plan: parsed.plan }),
    // Asked for: an empty record says the agent left the lines out.
    ...(context.reviewAsked === true && { review: parsed.review }),
    ...(context.findingsAsked === true && { findings: parsed.findings }),
    // Asked for: an empty list says the agent left the lines out.
    ...(context.notes !== undefined && { notes: [...context.notes] }),
  };
}
