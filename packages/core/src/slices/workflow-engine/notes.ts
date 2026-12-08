// The engineer's notes on an item, word for word: a Request changes note (Build anyway included)
// and the answer to an agent's question. Every step that may edit, every step that writes a plan and
// every reviewer is given them, and is asked for one NOTE line per note; this reads the notes and those lines back from the
// item's log, so the prompt, the record and the risk rating all see the same notes and answers.
// The notes share one budget, newest first. A note the budget leaves fewer than MIN_NOTE_CHARS characters of
// is left out whole (marked, no NOTE line asked), never cut to a few characters.
import { MAX_YOUR_ANSWERS_CHARS, MAX_YOUR_NOTE_CHARS, MAX_YOUR_NOTES, MAX_YOUR_NOTES_TOTAL_CHARS, MIN_NOTE_CHARS, NOTE_LEFT_OUT, REPLY_ID, REQUEST_CHANGES_ID, type AiCliId, type NoteAnswer, type NoteRecord, type StepId, type StoredDecision, type StoredItem, type WorkflowRecord, type WorkflowStepDef } from "../../kernel/schemas/index.js";
import { cutText } from "../../kernel/text/index.js";
import { itemTextSent } from "../prompting/index.js";

/** The engine's choice id for Approve. */
export const APPROVE_ID = "approve";

/**
 * Whether Approve may carry words: the approval of a plan, which changed no file (the item record's `hasDiff` is off) and does not end the item with its answer.
 * They are the engineer's answers to the plan's open questions, and go to the later steps as a note.
 */
export const approvesWithNote = (decision: Pick<StoredDecision, "kind" | "tree" | "change" | "proposes">): boolean =>
  decision.kind === "plan_approval" && decision.proposes === undefined && (decision.tree === undefined || decision.change?.files === 0);

/** A note as the engineer wrote it; `number` counts every note of the item from 1, oldest first. */
export interface GivenNote {
  readonly number: number;
  readonly text: string;
  readonly stepId: StepId;
  readonly source: NoteRecord["source"];
  /** The answers that went with Approve: kept whole where other notes are cut short. */
  readonly whole?: true;
}

/** Every note of the item, oldest first: the Request changes notes and the answers to an agent's question. A follow-up question about findings is no note. */
export function givenNotes(item: StoredItem): GivenNote[] {
  const found: GivenNote[] = [];
  for (const decision of item.decisions) {
    const { resolved, stepId } = decision;
    const text = resolved?.note;
    if (resolved === undefined || stepId === undefined || text === undefined || text.trim() === "") continue;
    const source =
      decision.kind === "plan_approval" && resolved.choice === REQUEST_CHANGES_ID
        ? "request_changes"
        : (decision.kind === "agent_question" && resolved.choice === REPLY_ID) || (resolved.choice === APPROVE_ID && approvesWithNote(decision))
          ? "answer"
          : undefined;
    if (source !== undefined) found.push({ number: found.length + 1, text, stepId, source, ...(resolved.choice === APPROVE_ID || (decision.kind === "agent_question" && resolved.choice === REPLY_ID) ? { whole: true as const } : {}) });
  }
  return found;
}

/** The kind of agent a step's notes answers come from: the one that wrote a plan, the one that wrote the work, or the one that reviewed it. */
type Role = "planner" | "author" | "reviewer";

interface Asked {
  readonly def: WorkflowStepDef;
  readonly answers: readonly NoteAnswer[];
  readonly endedAt: number;
}

/**
 * The latest ended attempt of each role that was asked for notes. An attempt that wrote a plan (it
 * changed nothing, so its words carry a plan) is the planner's, whatever the step's agent may do.
 * A review that ended before the work it reviewed was last written is no review of it.
 */
function askedAttempts(item: StoredItem, defs: ReadonlyMap<string, WorkflowStepDef>): Partial<Record<Role, Asked>> {
  const latest: Partial<Record<Role, Asked>> = {};
  for (const step of item.steps) {
    const def = defs.get(step.id);
    if (def === undefined) continue;
    for (const attempt of step.attempts) {
      if (attempt.endedAt === undefined || attempt.said?.notes === undefined) continue;
      const role: Role = def.doneWhen === "reviewer approves" ? "reviewer" : attempt.said.plan !== undefined ? "planner" : "author";
      const before = latest[role];
      if (before === undefined || attempt.endedAt >= before.endedAt) latest[role] = { def, answers: attempt.said.notes, endedAt: attempt.endedAt };
    }
  }
  if (latest.author !== undefined && latest.reviewer !== undefined && latest.reviewer.endedAt < latest.author.endedAt) delete latest.reviewer;
  return latest;
}

/**
 * The latest `MAX_YOUR_NOTES` notes with what the agents asked about them said, as the item record carries them. Empty when the item has no notes.
 * A longer note that the budget leaves fewer than `MIN_NOTE_CHARS` characters of is left out whole: it is marked and no agent is asked about it.
 */
export function noteRecords(item: StoredItem, workflow: WorkflowRecord | undefined): NoteRecord[] {
  const notes = givenNotes(item).slice(-MAX_YOUR_NOTES);
  if (notes.length === 0) return [];
  const defs = new Map(workflow?.steps.map((def) => [def.id as string, def]));
  const asked = askedAttempts(item, defs);
  const roles = (["planner", "author", "reviewer"] as const).flatMap((role) => (asked[role] === undefined ? [] : [{ role, ...asked[role] }]));
  // The newest notes come first in the budget, so a long run of notes never pushes out the latest answers.
  let left = MAX_YOUR_NOTES_TOTAL_CHARS;
  const texts = new Map<number, string>();
  for (const note of [...notes].reverse()) {
    const room = Math.min(note.whole === true ? MAX_YOUR_ANSWERS_CHARS : MAX_YOUR_NOTE_CHARS, left);
    if (room < MIN_NOTE_CHARS && note.text.length > room) continue;
    const text = cutText(note.text, room);
    left -= text.length;
    texts.set(note.number, text);
  }
  return notes.map((note) => {
    const text = texts.get(note.number);
    const base = { number: note.number, givenAt: cutText(defs.get(note.stepId)?.name ?? note.stepId, 200), source: note.source };
    if (text === undefined) return { ...base, text: NOTE_LEFT_OUT, leftOut: true as const, answers: [] };
    return {
      ...base,
      text,
      answers: roles.map(({ role, def, answers }) => {
        const answer = answers.find((candidate) => candidate.note === note.number);
        return { by: role, step: def.name, agentId: def.agentId, ...(answer !== undefined && { answer }) };
      }),
    };
  });
}

/**
 * Whether a step is given the notes and asked for NOTE lines: a reviewer, or a step whose agent may
 * edit or that writes a plan (`plans`) in a workflow that does not only read, and in both cases only
 * when the step's prompt carries the item text (the data rule of the item text decides, not a rule
 * of its own).
 */
export function stepGetsNotes(agent: { readonly cliId: AiCliId; readonly limits: { readonly edit: boolean } }, step: Pick<WorkflowStepDef, "doneWhen" | "data">, workflowReadsOnly: boolean, plans: boolean): boolean {
  if (!itemTextSent(agent.cliId, step.data)) return false;
  return step.doneWhen === "reviewer approves" || (!workflowReadsOnly && (agent.limits.edit || plans));
}

/** The line an agent wrote, as it is shown to the reviewer: the number, the word, the place and what shows it. */
export const noteLine = (answer: NoteAnswer): string => `NOTE: ${answer.note} | ${answer.kept ? "kept" : "not kept"} | ${answer.where ?? "no place named"} | ${answer.what}`;

/**
 * The text of the `your notes` block: each note word for word under its number and the step it was
 * given at. A reviewer also gets the line the author wrote for the note (that line only, never the
 * author's points), so a clash the author admitted reaches the review. An author whose step name is
 * in `skip` gives no line at all (the records hold the step name, not its id). Undefined without notes.
 */
export function notesBlock(records: readonly NoteRecord[], forReviewer: boolean, skip: ReadonlySet<string> = new Set()): string | undefined {
  if (records.length === 0) return undefined;
  return records
    .map((record) => {
      const found = forReviewer ? record.answers.find((slot) => slot.by === "author") : undefined;
      const author = found !== undefined && skip.has(found.step) ? undefined : found;
      const said = author === undefined ? [] : [author.answer === undefined ? `${author.step} wrote no NOTE line for this note.` : `${author.step} wrote: ${noteLine(author.answer)}`];
      return [`Note ${record.number} (given at ${record.givenAt}):`, record.text, ...said].join("\n");
    })
    .join("\n\n");
}

/** What the risk rule needs of the notes. */
export interface NoteFacts {
  /** An agent's line for one of the notes says it was not kept. */
  readonly notKept: boolean;
  /** A note has no valid answer from the second agent: no line, no place named, or no such place in the code. */
  readonly unchecked: boolean;
}

/** The notes' facts for the risk rule; undefined for an item without notes. The second agent is the reviewer when the workflow has one, else the author. A planner's lines are shown, never scored. */
export function noteFacts(records: readonly NoteRecord[], workflow: WorkflowRecord | undefined): NoteFacts | undefined {
  if (records.length === 0) return undefined;
  const second: Role = workflow?.steps.some((def) => def.doneWhen === "reviewer approves") === true ? "reviewer" : "author";
  const valid = (answer: NoteAnswer | undefined): boolean => answer?.where !== undefined && answer.place !== undefined && answer.place !== "not_found";
  return {
    notKept: records.some((record) => record.answers.some((slot) => slot.by !== "planner" && slot.answer?.kept === false)),
    unchecked: records.some((record) => record.leftOut !== true && !valid(record.answers.find((slot) => slot.by === second)?.answer)),
  };
}
