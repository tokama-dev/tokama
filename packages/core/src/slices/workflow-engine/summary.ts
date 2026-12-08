// What an agent's output says, read for the card of a step that stopped: the reviewer's verdict
// with the items of its "Must change" list, or the first lines as written. Agent output is free
// text, so the reading is tolerant: an unknown shape gives the first lines, never an error.
import {
  MAX_ASK_CHARS,
  MAX_ASK_OPTIONS,
  MAX_CHOICES,
  MAX_QUESTIONS,
  MAX_EVIDENCE,
  MAX_HEADLINE_CHARS,
  MAX_MUST_FIX,
  MAX_PLAN_PART_CHARS,
  MAX_POINT_CHARS,
  MAX_POINTS,
  MAX_RISKS,
  MAX_SINCE_CHARS,
  MAX_SUMMARY_ITEMS,
  MAX_SUMMARY_LINE_CHARS,
  type Asked,
  type EvidenceCheck,
  type EvidenceNote,
  type FindingsSaid,
  type NoteAnswer,
  type OutputSummary,
  type PlacedNote,
  type PlanChoice,
  type PlanReach,
  type PlanSummary,
  type Question,
  type QuestionType,
  type ReachKind,
  type ReviewSaid,
} from "../../kernel/schemas/index.js";
import { cutText as cutTextAt } from "../../kernel/text/index.js";
import { type BlockKind, EVIDENCE_MARKS, extraLabelOf, isBlockLine, labelOf, plain, type ExtraLabel } from "./headline.js";
import { parseVerdict, VERDICT_START } from "./verdict.js";

/** Every text of a summary is cut after a whole word, so a headline or a path never ends in half a word. */
const cutText = (text: string, max: number): string => cutTextAt(text, max, { words: true });

/** First lines shown for a step without a verdict format; a verdict step that broke it shows more. */
const PLAIN_LINES = 2;

const LIST_ITEM = /^ {0,3}(?:\d{1,3}[.)]|[-*+])\s+(.+)$/;
const MUST_HEADING = /^must[\s-]+(?:change|fix)/i;
// Any line that starts `VERDICT:` as the rule writes it, or names approve or changes in the terse forms the verdict reader takes.
const VERDICT_LINE = { test: (line: string): boolean => /^VERDICT:/.test(line) || VERDICT_START.test(line) };
// A file:line the agent named, in backticks or bare; the path has a dot or a slash in it.
const TICKED_REF = /`([^`\s]*[./][^`\s]*:\d+(?:[-–]\d+)?)`/;
const BARE_REF = /(?<![\w./-])([\w./-]*[\w-]\.[A-Za-z0-9]+:\d+(?:[-–]\d+)?)(?!\w)/;

/**
 * The summary of an output. `verdictFormat` says the step's workflow asks for a verdict (a
 * `reviewer approves` step). `tail` is the end of an output that `text` holds only the start of:
 * the verdict is read from it, the rest from `text`. Never throws: whatever goes wrong reads as
 * the first lines.
 */
export function summarizeOutput(text: string, verdictFormat: boolean, tail?: string): OutputSummary {
  try {
    return summarize(text, verdictFormat, tail);
  } catch {
    const lines = firstLines(text.split(/\r?\n/), MAX_SUMMARY_ITEMS);
    return lines.length === 0 ? { kind: "empty" } : { kind: "lines", format: verdictFormat ? "no_verdict" : "none", lines };
  }
}

function summarize(text: string, verdictFormat: boolean, tail: string | undefined): OutputSummary {
  const lines = text.split(/\r?\n/);
  if (lines.every((line) => line.trim() === "")) return { kind: "empty" };
  if (!verdictFormat) return { kind: "lines", format: "none", lines: firstLines(lines, PLAIN_LINES) };
  const verdict = parseVerdict(tail ?? text);
  if (verdict === undefined) return { kind: "lines", format: "no_verdict", lines: firstLines(lines, MAX_SUMMARY_ITEMS) };
  const items = mustFixItems(lines);
  return {
    kind: "verdict",
    verdict,
    mustFix: items.slice(0, MAX_SUMMARY_ITEMS),
    more: Math.max(0, items.length - MAX_SUMMARY_ITEMS),
    lines: items.length === 0 ? firstLines(lines, MAX_SUMMARY_ITEMS) : [],
  };
}

/**
 * The first non-empty lines as written, each cut to fit: without the headline block and verdict
 * lines, unless the output holds nothing else (`VERDICT: APPROVE` alone is no verdict, and still
 * says something).
 */
function firstLines(lines: readonly string[], count: number): string[] {
  const all = lines.map((line) => line.trim()).filter((line) => line !== "");
  const written = all.filter((line) => labelOf(line)?.block !== true);
  const words = written.filter((line) => !VERDICT_LINE.test(line));
  return (words.length > 0 ? words : written.length > 0 ? written : all).slice(0, count).map(cut);
}

/** The items of the first "Must change" (or "Must fix") section, up to the next heading. */
function mustFixItems(lines: readonly string[]): { ref?: string; text: string }[] {
  const start = lines.findIndex((line) => MUST_HEADING.test(headingText(line) ?? ""));
  if (start < 0) return [];
  const items: { ref?: string; text: string }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (headingText(line) !== undefined || VERDICT_LINE.test(line.trim()) || labelOf(line)?.block === true) break;
    const item = LIST_ITEM.exec(line);
    if (item === null) continue;
    const parsed = itemOf(item[1]!);
    if (parsed !== undefined) items.push(parsed);
  }
  return items;
}

/**
 * The words of a heading line: `## Must change`, a line that is all bold (`**Must change**`), a
 * short line of its own that ends with a colon (`Must change:`), or a short unindented line of
 * words that ends no sentence (`Should change`). Undefined for any other line.
 */
function headingText(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || LIST_ITEM.test(line)) return undefined;
  const hashes = /^#{1,6}\s+(.+)$/.exec(trimmed);
  if (hashes !== null) return clean(hashes[1]!);
  const bold = /^(\*\*|__)(.+?)\1:?$/.exec(trimmed);
  if (bold !== null) return clean(bold[2]!);
  if (/^[A-Za-z][^.!?]{0,60}:$/.test(trimmed)) return clean(trimmed);
  if (/^[A-Z][A-Za-z ()-]{0,39}$/.test(line)) return clean(trimmed);
  return undefined;
}

/**
 * One must-fix item: the file:line it names, and its lead. A bold lead (`**`a.ts:3`: what.**`) is
 * the lead; otherwise the text up to the first sentence break.
 */
function itemOf(raw: string): { ref?: string; text: string } | undefined {
  const bold = /^(\*\*|__)(.+?)\1/.exec(raw);
  let lead = bold === null ? raw : bold[2]!;
  const ref = TICKED_REF.exec(lead) ?? BARE_REF.exec(lead);
  if (ref !== null) lead = lead.replace(ref[0], " ");
  lead = clean(lead).replace(/^[\s:—–-]+/, "");
  if (bold === null) lead = lead.split(/(?<=\S)(?:[.;:!?]\s|\s[—–-]\s)/)[0]!;
  lead = lead.replace(/[.:;]+$/, "").trim();
  // A bold part that held only the file:line: the rest of the item is the text.
  if (lead === "") lead = clean(raw.replace(ref?.[0] ?? "", " ")).replace(/^[\s:—–-]+/, "");
  if (lead === "") return undefined;
  const where = ref?.[1];
  return { ...(where !== undefined && { ref: cutRef(where) }), text: cut(lead) };
}

// ---- the headline block ---------------------------------------------------------------------

/** How many non-empty lines at the end of a reply the headline block is looked for in. */
const BLOCK_WINDOW = 30;
/** What `parseHeadline` reads from a reply. `words` and `bodyBytes` count the reply without the block. */
export interface ParsedHeadline {
  readonly source: "headline" | "first_lines";
  readonly headline: string;
  readonly points: string[];
  readonly morePoints: number;
  readonly bodyBytes: number;
  readonly words: number;
  /** The agent wrote `READ: yes`. */
  readonly readFlag: boolean;
  /** The agent wrote `NO_CHANGE: yes` in its block, after the headline. */
  readonly noChange: boolean;
  /** The plan lines of the block; empty when there are none. */
  readonly plan: PlanSummary;
  /** The step was asked for the plan lines and plan labels stand in its last lines, yet none was read. */
  readonly planUnread: boolean;
  /** The MUST lines of the block; empty when there are none. */
  readonly review: ReviewSaid;
  /** The EVIDENCE and NEXT lines of the block; empty when there are none. */
  readonly findings: FindingsSaid;
  /** The NOTE lines of the block, read only for a step that was asked for them: the last line for each number, in order; empty when there are none. */
  readonly notes: NoteAnswer[];
  /** The SINCE line of the block, read only for a step that edits; absent when there is none. */
  readonly since?: string | undefined;
  /** The ASK lines of the block, one question each, read for every step but a reviewer's; absent when there is no ASK line. */
  readonly asks?: Asked | undefined;
}

/**
 * The headline of an agent's final reply: the last `HEADLINE:` line among the last 30 non-empty
 * lines, with the `POINT:` and `READ:` lines after it. Without one the first lines of the reply
 * stand in. Undefined when the reply says nothing. Never throws.
 */
export function parseHeadline(text: string, planAsked = false, asked?: BlockKind, notesAsked = false): ParsedHeadline | undefined {
  try {
    return parse(text, planAsked, asked, notesAsked);
  } catch {
    return undefined;
  }
}

/**
 * The reply without its headline block, for the engineer to read: the lines from the last `HEADLINE:`
 * line on that are block text (`HEADLINE:`, `POINT:`, and `READ:` or `NO_CHANGE:` with their answer)
 * are the card's headline and points, not part of the reply. A reply with no such headline comes back as it is,
 * and a reply that is only the block comes back as its headline and points. `planAsked` and `asked` are the
 * step's, as for `parseHeadline`, so the block is found where the card finds it.
 */
export function withoutHeadlineBlock(text: string, planAsked = false, asked?: BlockKind): string {
  const lines = text.split(/\r?\n/);
  const { head } = findHeadline(lines, extraLineIndices(lines, planAsked, asked));
  if (head === undefined || labelOf(lines[head]!)!.value === "") return text;
  const rest = lines.filter((line, index) => index < head || labelOf(line)?.block !== true).join("\n").trimEnd();
  if (rest.trim() !== "") return rest;
  // The reply is only the block: its headline and points are what the agent said, so they are what is served.
  // Whole values as written: the card cuts them, the reader does not.
  const points = lines.slice(head + 1).flatMap((line) => {
    const found = labelOf(line);
    return found?.label === "POINT" && found.value !== "" ? [`- ${found.value}`] : [];
  });
  return [labelOf(lines[head]!)!.value, ...points].join("\n\n");
}

/** The last `HEADLINE:` line among the last 30 non-empty lines that are not `skip`ped, with those lines. */
function findHeadline(lines: readonly string[], skip: readonly number[]): { readonly head: number | undefined; readonly window: number[] } {
  const window = lines.flatMap((line, index) => (line.trim() === "" || skip.includes(index) ? [] : [index])).slice(-BLOCK_WINDOW);
  return { head: window.findLast((index) => labelOf(lines[index]!)?.label === "HEADLINE"), window };
}

/**
 * The headline of a reply too long to read whole, from its last whole lines (`tail`) and the size
 * of the file. Only a block counts: without one the first lines would be a piece from the middle
 * of the reply, so there is none. The size of the body is the file's size less the block; its words follow at the tail's rate.
 */
export function parseHeadlineOfTail(tail: string, totalBytes: number, planAsked = false, asked?: BlockKind, notesAsked = false): ParsedHeadline | undefined {
  const parsed = parseHeadline(tail, planAsked, asked, notesAsked);
  if (parsed?.source !== "headline") return undefined;
  // Everything the tail does not hold is body, so the size is the file's less the block; the words follow at the tail's rate.
  const bodyBytes = Math.max(parsed.bodyBytes, totalBytes - (new TextEncoder().encode(tail).length - parsed.bodyBytes));
  return { ...parsed, bodyBytes, words: Math.round((parsed.words * bodyBytes) / Math.max(1, parsed.bodyBytes)) };
}

function parse(text: string, planAsked: boolean, asked: BlockKind, notesAsked: boolean): ParsedHeadline | undefined {
  const lines = text.split(/\r?\n/);
  // Only a step that was asked for the plan, review or findings lines reads them; for any other step they are text of the reply.
  const planLines = extraLineIndices(lines, planAsked, asked, notesAsked);
  const extras = planLines.map((index) => extraLabelOf(lines[index]!)!);
  const notes = parseNotes(extras);
  const plan = parsePlan(extras);
  const review = parseReview(extras);
  const findings = parseFindings(extras);
  const sinceLine = extras.findLast((found) => found.label === "SINCE" && found.value !== "");
  const since = sinceLine === undefined ? undefined : cutText(sinceLine.value, MAX_SINCE_CHARS);
  const asks = parseAsks(extras);
  const planUnread = planAsked && planLines.length === 0 && planLabelsUnread(lines);
  // The plan, review and findings lines do not count toward the window the headline is looked for in.
  const { head, window } = findHeadline(lines, planLines);
  const headline = head === undefined ? "" : labelOf(lines[head]!)!.value;
  const after = head === undefined || headline === "" ? [] : window.filter((index) => index > head).map((index) => labelOf(lines[index]!));
  // Whatever is block text from the headline on is not part of the reply, and neither are the plan lines.
  const body = lines.filter((line, index) => !planLines.includes(index) && ((head === undefined || index < head) || labelOf(line)?.block !== true));
  const bodyText = body.join("\n").trim();
  const result = { bodyBytes: new TextEncoder().encode(bodyText).length, words: bodyText === "" ? 0 : bodyText.split(/\s+/).length };
  if (headline !== "") {
    const points = after.flatMap((found) => (found?.label === "POINT" && found.value !== "" ? [unescapePipes(found.value)] : []));
    return {
      source: "headline",
      headline: cutText(headline, MAX_HEADLINE_CHARS),
      points: points.slice(0, MAX_POINTS).map((point) => cutText(point, MAX_POINT_CHARS)),
      morePoints: Math.max(0, points.length - MAX_POINTS),
      ...result,
      readFlag: after.some((found) => found?.label === "READ" && /^yes\b/i.test(found.value)),
      noChange: after.some((found) => found?.label === "NO_CHANGE" && found.block),
      ...(since !== undefined && { since }),
      ...(asks !== undefined && { asks }),
      notes,
      plan,
      planUnread,
      review,
      findings,
    };
  }
  const said = body.flatMap((line) => (VERDICT_LINE.test(line.trim()) || labelOf(line)?.block === true ? [] : [plain(line)])).filter((line) => line !== "");
  if (said.length === 0 && asks === undefined) return undefined;
  return {
    source: "first_lines",
    // A reply that is only a question has the question for its headline.
    headline: cutText(said[0] ?? asks!.questions[0]!.title, MAX_HEADLINE_CHARS),
    points: said.slice(1, 3).map((line) => cutText(line, MAX_POINT_CHARS)),
    morePoints: 0,
    ...result,
    readFlag: false,
    noChange: false,
    ...(asks !== undefined && { asks }),
    notes,
    plan,
    planUnread,
    review,
    findings,
  };
}

// ---- the plan lines -------------------------------------------------------------------------

/** How many non-empty lines at the end of a reply the plan lines are looked for in. */
const PLAN_WINDOW = 40;
/** Characters of a plan line that are read: three parts of 160 and their separators, with room to spare. */
const MAX_LINE_READ = 1_000;
const FENCE_LINE = /^\s*(?:`{3,}|~{3,})[\w+-]*\s*$/;
// Only the exact words of "there is none": anything longer is a value, because a card that says
// "none" for a secret or a service the plan needs is worse than one that shows its words.
const NONE_WORDS = /^(?:none|nothing|n\/a|-|–|—)[.!]?$/i;
// A reach line also says "no" and "no new <kind>".
const NONE_REACH = /^(?:no|none needed|no new (?:files?|dependenc(?:y|ies)|deps?|(?:outside )?services?|secrets?|keys?))[.!]?$/i;
const UNSURE = /^unsure\s*:\s*/i;
const REACH_KINDS: Readonly<Record<string, ReachKind>> = {
  file: "files",
  files: "files",
  dep: "deps",
  deps: "deps",
  dependencies: "deps",
  "new dependencies": "deps",
  service: "services",
  services: "services",
  "outside services": "services",
  secret: "secrets",
  secrets: "secrets",
  keys: "secrets",
};

/**
 * The plan, review and findings lines of the block: those after the last `HEADLINE:` line, up to
 * the end of the reply, where every line is a block or such a line (empty lines and code fences
 * are stepped over, and a reviewer's block steps over one `VERDICT:` line), and those directly
 * above it with no empty line between. A reply that goes on in prose after the block has none,
 * and one of these labels anywhere else in the reply is prose. A label counts only for the step
 * that was asked for it: plan labels for `planAsked`, `MUST:` for a reviewer step (`asked`),
 * `EVIDENCE:` and `NEXT:` for the findings step, `ASK:` for every step but a reviewer's.
 */
const ASK_LEFTOVER = /^\s*(?:[-*]\s*)?(?:option|why)\s*:/i;
function extraLineIndices(lines: readonly string[], planAsked: boolean, asked: BlockKind, notesAsked = false): number[] {
  const counts = (line: string): boolean => {
    const label = extraLabelOf(line)?.label;
    if (label === undefined) return false;
    if (label === "NOTE") return notesAsked;
    if (label === "ASK") return asked !== "review";
    return label === "MUST" ? asked === "review" : label === "EVIDENCE" || label === "NEXT" ? asked === "findings" : label === "SINCE" ? asked === "whole" : planAsked;
  };
  const head = lastHeadline(lines);
  if (head === undefined) return asked === "review" ? [] : trailingAsks(lines);
  const found: number[] = [];
  let seen = 0;
  let verdict = false;
  let underAsk = false;
  for (let index = head + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === "" || FENCE_LINE.test(line)) continue;
    if (++seen > PLAN_WINDOW) return [];
    if (counts(line)) {
      found.push(index);
      underAsk = extraLabelOf(line)?.label === "ASK";
    } else if (asked === "review" && !verdict && VERDICT_LINE.test(line.trim())) verdict = true;
    // The old way of writing a question (an `OPTION:` line, a `why:` line of its own) under an ASK line is stepped over, so the question is kept.
    else if (underAsk && ASK_LEFTOVER.test(line)) continue;
    else if (!isBlockLine(line)) return [];
  }
  const above: number[] = [];
  for (let index = head - 1; index >= 0 && above.length < PLAN_WINDOW; index--) {
    const line = lines[index]!;
    if (FENCE_LINE.test(line)) continue;
    if (counts(line)) above.push(index);
    // A reviewer that wrote its headline below the verdict line: the verdict line does not end the lines above it.
    else if (asked === "review" && !verdict && VERDICT_LINE.test(line.trim())) verdict = true;
    else if (line.trim() === "" || !isBlockLine(line)) break;
  }
  return [...above.reverse(), ...found];
}

/** The last `HEADLINE:` line among the last 80 non-empty lines. */
/**
 * The ASK lines that end a reply with no `HEADLINE:` line: an agent that cannot go on
 * says so in a few lines, often without the block around them. Only lines that run to the end of
 * the reply count (empty lines and code fences are stepped over), so a label in prose is not read.
 */
function trailingAsks(lines: readonly string[]): number[] {
  const found: number[] = [];
  for (let index = lines.length - 1; index >= 0 && found.length < PLAN_WINDOW; index--) {
    const line = lines[index]!;
    if (line.trim() === "" || FENCE_LINE.test(line)) continue;
    const label = extraLabelOf(line)?.label;
    if (label !== "ASK") break;
    found.push(index);
  }
  return found.reverse();
}

function lastHeadline(lines: readonly string[]): number | undefined {
  let seen = 0;
  for (let index = lines.length - 1; index >= 0 && seen < 2 * PLAN_WINDOW; index--) {
    if (lines[index]!.trim() === "") continue;
    seen++;
    if (labelOf(lines[index]!)?.label === "HEADLINE") return index;
  }
  return undefined;
}

/** Plan labels sit in the last lines of the reply, yet none was read: the agent wrote them in a shape the reader does not know. */
function planLabelsUnread(lines: readonly string[]): boolean {
  return lines.filter((line) => line.trim() !== "").slice(-PLAN_WINDOW).some((line) => ["CHOICE", "REACH", "RISK"].includes(extraLabelOf(line)?.label ?? ""));
}

// A `|` that a backslash escapes is no separator: agents write ` \| ` out of Markdown habit.
const PIPE_SEPARATOR = /\s*(?<!\\)\|\s*/;

/** ` \| ` back to ` | `, only with white space on both sides (`grep 'a\|b'` keeps its backslash). */
const unescapePipes = (text: string): string => text.replace(/(?<=\s)\\\|(?=\s)/g, "|");

/** `unescapePipes` for a line as written: what sits between backticks is code and stays as it is. */
const unescapePipesOutsideCode = (raw: string): string =>
  raw
    .split("`")
    .map((piece, at) => (at % 2 === 0 ? unescapePipes(piece) : piece))
    .join("`");

/** The parts of a line, split on `|`: at most three, the rest joined into the last. */
function partsOf(value: string): string[] {
  // A line of a hostile reply can be as long as the reply: only what three parts can hold is read, so the trim below stays quick.
  const parts = value.slice(0, MAX_LINE_READ).replace(/^\s*\|+\s*|\s*\|+\s*$/g, "").split(PIPE_SEPARATOR).map(unescapePipes);
  return parts.length <= 3 ? parts : [parts[0]!, parts[1]!, parts.slice(2).join(" | ")];
}

const part = (text: string | undefined): string | undefined => (text === undefined || text === "" ? undefined : cutText(text, MAX_PLAN_PART_CHARS));

function choiceOf(value: string): PlanChoice | undefined {
  const parts = partsOf(value);
  const [open, picked, means] = parts.length === 1 ? [undefined, parts[0], undefined] : parts;
  // "Unsure: " leads the open part or the picked part.
  const unsure = [open, picked].some((p) => p !== undefined && UNSURE.test(p));
  const answer = part(picked?.replace(UNSURE, "").trim());
  if (answer === undefined) return undefined;
  const asked = part(open?.replace(UNSURE, "").trim());
  const meant = part(means);
  return { ...(asked !== undefined && { open: asked }), picked: answer, ...(meant !== undefined && { means: meant }), ...(unsure && { unsure: true as const }) };
}

const RISK_LINK = /^(?:choice\s*)?#?(\d{1,2})$/i;

/**
 * A RISK line: `<what the engineer accepts>` or `<what the engineer accepts> | <number of the CHOICE line it belongs to>`
 * (counting the readable CHOICE lines from 1, `choice` here from 0). A last part that is not such a number is part of the sentence.
 */
function riskOf(value: string): { text: string; whole: string; choice?: number } | undefined {
  const parts = value.slice(0, MAX_LINE_READ).split(PIPE_SEPARATOR).map(unescapePipes);
  const link = parts.length > 1 ? RISK_LINK.exec(parts.at(-1)!.trim())?.[1] : undefined;
  const text = part(link === undefined ? value : parts.slice(0, -1).join(" | "));
  if (text === undefined) return undefined;
  // `whole` is the text with its last part kept: the risk when the number points to no choice the plan carries.
  const whole = part(parts.join(" | ")) ?? text;
  return link !== undefined && Number(link) >= 1 ? { text, whole, choice: Number(link) - 1 } : { text, whole };
}

function reachOf(value: string): PlanReach | undefined {
  const [kind, said, note] = partsOf(value);
  const kindWord = (kind ?? "").toLowerCase();
  const known = Object.hasOwn(REACH_KINDS, kindWord) ? REACH_KINDS[kindWord] : undefined;
  const written = part(said);
  if (known === undefined || written === undefined) return undefined;
  const noted = part(note);
  return { kind: known, ...(NONE_WORDS.test(written) || NONE_REACH.test(written) ? { none: true as const } : { value: written }), ...(noted !== undefined && { note: noted }) };
}

/** The plan lines read in order: each reach kind once (the first wins), 7 choices and 3 risks, the rest counted. */
function parsePlan(found: readonly { label: ExtraLabel; value: string }[]): PlanSummary {
  const choices = found.flatMap((line) => (line.label === "CHOICE" ? [choiceOf(line.value)] : [])).filter((choice) => choice !== undefined);
  const written = found.flatMap((line) => {
    const read = line.label === "RISK" ? riskOf(line.value) : undefined;
    return read === undefined || NONE_WORDS.test(read.text) ? [] : [read];
  });
  // A link counts only when both the risk and the choice it names are carried; any other risk stays the plan's own, with its last part kept.
  const linked = (risk: (typeof written)[number], at: number) => risk.choice !== undefined && at < MAX_RISKS && risk.choice < Math.min(choices.length, MAX_CHOICES);
  const risks = written.map((risk, at) => (linked(risk, at) ? risk.text : risk.whole));
  const riskLinks = written.flatMap((risk, at) => (linked(risk, at) ? [{ risk: at, choice: risk.choice! }] : []));
  const reach: PlanReach[] = [];
  for (const line of found) {
    const read = line.label === "REACH" ? reachOf(line.value) : undefined;
    if (read !== undefined && !reach.some((r) => r.kind === read.kind)) reach.push(read);
  }
  return {
    choices: choices.slice(0, MAX_CHOICES),
    moreChoices: Math.max(0, choices.length - MAX_CHOICES),
    reach,
    risks: risks.slice(0, MAX_RISKS),
    moreRisks: Math.max(0, risks.length - MAX_RISKS),
    ...(riskLinks.length > 0 && { riskLinks }),
  };
}

// A NEXT line that says there is nothing to do: the exact words of `NONE_WORDS`, and "none needed" or "no further action".
const NO_NEXT = /^(?:none needed|no (?:further )?action(?: needed)?)[.!]?$/i;

/**
 * `<where> | <what>`: at most two parts (the rest joined into the what), read with `partsOf` so a
 * hostile line stays cheap; a line without `|` is the what alone. Undefined for an empty line, and
 * for a what that says "none", with or without a where ("MUST: none | none").
 */
function placedOf(value: string): PlacedNote | undefined {
  const parts = partsOf(value);
  const what = part(parts.length > 1 ? parts.slice(1).join(" | ") : parts[0]);
  if (what === undefined || NONE_WORDS.test(what)) return undefined;
  const where = parts.length > 1 ? part(parts[0]) : undefined;
  return { ...(where !== undefined && { where }), what };
}

// How an agent may wrap a start: the legend shows each in quotation marks, so a copy of it carries them.
const START_WRAPS: ReadonlyArray<readonly [string, string]> = [["", ""], ['"', '"'], ["'", "'"], ["<", ">"], ["“", "”"], ["‘", "’"]];

// One matcher per mark: its start words (optionally wrapped, bold marks around them allowed, any
// letter case, a space before the colon allowed) at the start of the line. `checked:` cannot match
// `checked again:`: the colon follows the words directly.
const EVIDENCE_CHECKS: ReadonlyArray<readonly [RegExp, EvidenceCheck]> = EVIDENCE_MARKS.map((mark) => {
  const words = mark.start.slice(0, -1).replace(/ /g, "\\s+");
  const wrapped = START_WRAPS.map(([open, close]) => `${open}${words}\\s*:${close}`).join("|");
  return [new RegExp(`^(?:\\*\\*|__)?(?:${wrapped})(?:\\*\\*|__)?\\s*`, "i"), mark.check];
});

/** The position of the last `|` that has white space on both sides and is not inside backticks, or -1. */
function lastPipeAt(text: string): number {
  let inCode = false;
  let found = -1;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "`") inCode = !inCode;
    else if (!inCode && text[at] === "|" && /\s/.test(text[at - 1] ?? "") && /\s/.test(text[at + 1] ?? "")) found = at;
  }
  return found;
}

/**
 * An EVIDENCE line: its mark (see `EVIDENCE_MARKS`) becomes its `check`. The rest splits at its
 * last ` | ` outside backticks, so a `where` that is a command (`node --test 2>&1 | tail -25 | one
 * failure`) keeps its own pipe and a `string | undefined` in backticks stays in the `what`. `raw`
 * is the line as written, with its backticks; `value` is the same line made plain. A line with no
 * such separator reads as `placedOf` does.
 */
function evidenceOf(value: string, raw: string): EvidenceNote | undefined {
  // A hostile line is cut first; pipes at its start and end are no separator, as in `partsOf`.
  const line = raw.slice(0, MAX_LINE_READ).replace(/^\s*\|+\s*|\s*\|+\s*$/g, "");
  const at = lastPipeAt(line);
  const left = (at === -1 ? value : plain(unescapePipesOutsideCode(line.slice(0, at)))).trimStart();
  const found = EVIDENCE_CHECKS.find(([start]) => start.test(left));
  const where = found === undefined ? left : left.replace(found[0], "");
  let note: PlacedNote | undefined;
  if (at === -1) note = placedOf(where);
  else {
    const what = part(plain(unescapePipesOutsideCode(line.slice(at + 1))));
    const placed = part(where.trim());
    note = what === undefined || NONE_WORDS.test(what) ? undefined : { ...(placed !== undefined && { where: placed }), what };
  }
  return note === undefined || found === undefined ? note : { ...note, check: found[1] };
}

/** The MUST lines in order: 5 carried, the rest counted. */
function parseReview(found: readonly { label: ExtraLabel; value: string }[]): ReviewSaid {
  const notes = found.flatMap((line) => (line.label === "MUST" ? [placedOf(line.value)] : [])).filter((note) => note !== undefined);
  return { mustFix: notes.slice(0, MAX_MUST_FIX), moreMustFix: Math.max(0, notes.length - MAX_MUST_FIX) };
}

const NOTE_NUMBER = /^(?:note\s*)?#?(\d{1,3})\.?$/i;
const NOTE_KEPT = /^(?:[✓✔✕✗✘○]\s*)?(not\s+kept|kept)\.?$/i;
/** The most NOTE lines read from one reply. */
const MAX_NOTE_LINES = 20;

/**
 * One `NOTE:` line: `<number> | kept or not kept | <where> | <what>`. A line without a place
 * (`<number> | kept | <what>`, or an empty where) has no `where`. Undefined for a line whose number
 * or word is not one, or that says nothing shows it: such a line answers no note.
 */
function noteOf(value: string): NoteAnswer | undefined {
  const parts = value.slice(0, MAX_LINE_READ).split(PIPE_SEPARATOR).map(unescapePipes);
  const number = NOTE_NUMBER.exec(parts[0]!.trim())?.[1];
  const word = NOTE_KEPT.exec((parts[1] ?? "").trim())?.[1];
  if (number === undefined || word === undefined || parts.length < 3) return undefined;
  const placed = parts.length >= 4;
  const where = placed ? part(parts[2]) : undefined;
  const what = part(parts.slice(placed ? 3 : 2).join(" | "));
  if (what === undefined || Number(number) < 1) return undefined;
  return { note: Number(number), kept: !/^not/i.test(word), ...(where !== undefined && { where }), what };
}

/** The NOTE lines in order, the last line for each number winning; at most 20 lines are read. */
function parseNotes(found: readonly { label: ExtraLabel; value: string }[]): NoteAnswer[] {
  const read = found.flatMap((line) => (line.label === "NOTE" ? [noteOf(line.value)] : [])).filter((note) => note !== undefined).slice(0, MAX_NOTE_LINES);
  return read.filter((note, at) => !read.some((later, after) => after > at && later.note === note.note));
}

/** The most ASK lines read from one reply; the first `MAX_QUESTIONS` are carried and the rest counted. */
const MAX_ASK_LINES = 20;
/** An ASK line holds a title, a type, up to six options and a why, so it is read further than other lines. */
const MAX_ASK_LINE_READ = 2_000;
const QUESTION_TYPES: Readonly<Record<string, QuestionType>> = { pick: "pick", multi: "multi", text: "text" };
const WHY_PART = /^why\s*:\s*/i;
const PICK_MARK = /\s*\*$/;

/** A question Tokama could not read: free text, the line as the title. */
const unreadQuestion = (value: string): Question | undefined => {
  const title = cutText(unescapePipes(value.slice(0, MAX_ASK_LINE_READ)).replace(/^[\s|]+|[\s|]+$/g, ""), MAX_ASK_CHARS);
  return title === "" ? undefined : { title, type: "text", options: [], picks: [], unread: true };
};

/**
 * One ASK line: `<title> | pick|multi|text | <option>* | <option> | … | why: <text>`. `*` after an
 * option marks the agent's pick (`pick`: the first mark counts; `multi`: every mark; `text`: its one
 * option is the suggested answer). A line with no title or no known type, a `pick` or `multi` with no
 * option or more than `MAX_ASK_OPTIONS`, or a `text` with more than one option is not read: it becomes
 * a free-text question with the line as its title. Undefined for an empty line or one that says "none".
 */
function questionOf(value: string): Question | undefined {
  if (value === "" || NONE_WORDS.test(value)) return undefined;
  const parts = value.slice(0, MAX_ASK_LINE_READ).replace(/^\s*\|+\s*|\s*\|+\s*$/g, "").split(PIPE_SEPARATOR).map(unescapePipes);
  const typeWord = (parts[1] ?? "").trim().toLowerCase();
  // `hasOwn`: a word like "constructor" is no key of the table.
  const type = Object.hasOwn(QUESTION_TYPES, typeWord) ? QUESTION_TYPES[typeWord] : undefined;
  const title = parts[0]?.trim() ?? "";
  if (type === undefined || title === "") return unreadQuestion(value);
  const rest = parts.slice(2);
  const whyText = rest.length > 0 && WHY_PART.test(rest.at(-1)!) ? rest.pop()!.replace(WHY_PART, "").trim() : "";
  const written = rest.map((option) => option.trim()).filter((option) => option !== "");
  const options = written.map((option) => option.replace(PICK_MARK, "").trim());
  const marked = written.flatMap((option, at) => (PICK_MARK.test(option) && options[at] !== "" ? [at] : []));
  const kept = options.flatMap((option, at) => (option === "" ? [] : [{ option, marked: marked.includes(at) }]));
  if (type === "text" ? kept.length > 1 : kept.length === 0 || kept.length > MAX_ASK_OPTIONS) return unreadQuestion(value);
  const picks = kept.flatMap((entry, at) => (entry.marked ? [at] : []));
  return {
    title: cutText(title, MAX_ASK_CHARS),
    type,
    options: kept.map((entry) => cutText(entry.option, MAX_ASK_CHARS)),
    // The one option of a text question is its suggested answer; a pick question has one pick at most.
    picks: type === "text" ? (kept.length === 1 ? [0] : []) : type === "pick" ? picks.slice(0, 1) : picks,
    ...(whyText !== "" && { why: cutText(whyText, MAX_ASK_CHARS) }),
  };
}

/** A question as the ASK line the agent wrote it: what a new session is given of its own earlier question. */
export function askLineOf(question: Question): string {
  const escaped = (text: string): string => text.replaceAll(" | ", " \\| ");
  if (question.unread === true) return `ASK: ${escaped(question.title)}`;
  const options = question.options.map((option, at) => `${escaped(option)}${question.picks.includes(at) ? "*" : ""}`);
  return `ASK: ${[escaped(question.title), question.type, ...options, ...(question.why === undefined ? [] : [`why: ${escaped(question.why)}`])].join(" | ")}`;
}

/** The ASK lines in order: `MAX_QUESTIONS` carried, the rest counted. Undefined without a line that says something. */
function parseAsks(found: readonly { label: ExtraLabel; value: string }[]): Asked | undefined {
  const questions = found.flatMap((line) => (line.label === "ASK" ? [questionOf(line.value)] : [])).slice(0, MAX_ASK_LINES).filter((question) => question !== undefined);
  if (questions.length === 0) return undefined;
  return { questions: questions.slice(0, MAX_QUESTIONS), moreQuestions: Math.max(0, questions.length - MAX_QUESTIONS) };
}

/** The EVIDENCE lines in order (5 carried, the rest counted) and the first NEXT line that says something; NEXT is not split on `|`. */
function parseFindings(found: readonly { label: ExtraLabel; value: string; raw: string }[]): FindingsSaid {
  const notes = found.flatMap((line) => (line.label === "EVIDENCE" ? [evidenceOf(line.value, line.raw)] : [])).filter((note) => note !== undefined);
  const next = found.flatMap((line) => (line.label === "NEXT" && !NONE_WORDS.test(line.value) && !NO_NEXT.test(line.value) ? [part(line.value)] : [])).find((text) => text !== undefined);
  const checks = { checked: 0, again: 0, earlier: 0, not: 0 };
  for (const note of notes) if (note.check !== undefined) checks[note.check]++;
  const marked = Object.values(checks).some((count) => count > 0);
  return { evidence: notes.slice(0, MAX_EVIDENCE), moreEvidence: Math.max(0, notes.length - MAX_EVIDENCE), ...(marked && { checks }), ...(next !== undefined && { next }) };
}

/** Markdown emphasis and code marks out, spaces folded. */
const clean = (text: string): string =>
  text
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .replace(/:$/, "")
    .trim();

const cut = (text: string): string => cutText(text, MAX_SUMMARY_LINE_CHARS);
const cutRef = (ref: string): string => cutText(ref, 200);
