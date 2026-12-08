// A decision's choice buttons, the same in the drawer and on the Needs you page: the first choice
// is the primary one, and every button is disabled while an answer is on its way. Request changes
// opens a note in place of the buttons: what the step's next run should change. The note is
// optional; Escape closes an empty one, except while you type in it. In a note with text, Escape
// leaves the field and keeps the text; the next Escape goes to the drawer. A change approval shows its two answers
// only, so the drawer's own Stop stays; a card that shows Stop hides the drawer's.
import type { Decision } from "@tokama/core";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Button } from "../ui/Button.js";

/** The engine's choice id for Request changes, the one choice that takes a note. */
export const REQUEST_CHANGES_ID = "request_changes";
/** The longest note the engine accepts. */
export const MAX_NOTE_CHARS = 2000;
/** Focus is in a field you type in, where Escape belongs to the field. */
export const inTextField = (target: EventTarget | null): boolean => target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']") !== null;

/** The engine's choice id for Approve. */
const APPROVE_ID = "approve";
/** The engine's choice id for Stop. */
const STOP_ID = "stop";
/** The engine's choice id for End: no action needed, shown as a quiet link after the buttons. */
const NO_ACTION_ID = "no_action_needed";

/** The choices a decision's card shows: a change approval shows its two answers only. */
const shownChoices = (decision: Decision) => (decision.hasDiff === true && decision.kind === "plan_approval" ? decision.choices.filter((choice) => choice.id === APPROVE_ID || choice.id === REQUEST_CHANGES_ID) : decision.choices);

/** The card of this decision has a Stop button, so the drawer's own Stop would be a second one. */
export const cardOffersStop = (decision: Decision): boolean => shownChoices(decision).some((choice) => choice.id === STOP_ID);

const TEXT = {
  note: "What should change?",
  hint: (agent: string | undefined, run: string | undefined, diff: boolean) =>
    `Goes into ${agent === undefined ? "the step" : `${agent}'s`} next run${diff ? " with the current diff" : ""}.${run === undefined ? "" : ` ${run}.`}`,
  send: (agent: string | undefined) => (agent === undefined ? "Send and run again" : `Send to ${agent}`),
  cancel: "Cancel",
  // Build anyway, on a question that proposes finishing with the answer: the note says what to build, and is required.
  buildNote: "What should be built?",
  buildHint: (agent: string | undefined) => `${agent === undefined ? "The step" : agent} plans again with your note. You are asked "Build it this way?" before anything is built.`,
  buildSend: "Send and plan",
} as const;

export interface DecisionChoicesProps {
  readonly decision: Decision;
  readonly busy: boolean;
  readonly onChoose: (choiceId: string, note?: string) => void;
  /** Names the item in each button's accessible name, where several items' buttons share a page. */
  readonly context?: string;
  /** The agent the note goes to, by name. */
  readonly agent?: string | undefined;
  /** "Run 2 of 3": the run Request changes starts. */
  readonly run?: string | undefined;
  /** Shown at the end of the buttons' row, e.g. "Review the diff". */
  readonly extra?: ReactNode;
  /** The choice drawn as a danger button, e.g. Stop. */
  readonly danger?: string;
  /** The first button is filled; false draws it outlined, so one question among several holds the only filled button. Default true. */
  readonly primary?: boolean;
  /** Before the buttons: "Answer N →", the filled button of a decision with open questions. */
  readonly lead?: ReactNode;
  /** The risks box: drawn beside Approve, which then ends the row. */
  readonly risks?: ReactNode;
  /** Request changes calls this instead of opening the card's own note: the plan card has a form of its own. */
  readonly onRequestChanges?: (() => void) | undefined;
  /** Approve waits: the answers kept for it are too long to send (the line beside the buttons says so). */
  readonly approveBlocked?: boolean | undefined;
}

export function DecisionChoices({ decision, busy, onChoose, context, agent, run, extra, danger, primary = true, lead, risks, onRequestChanges, approveBlocked = false }: DecisionChoicesProps) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();
  const hintId = useId();
  const named = (label: string) => (context === undefined ? undefined : `${label}: ${context}`);
  const choices = shownChoices(decision);
  // The question proposes finishing with the agent's answer: Finish is its filled button, and Build anyway needs a note.
  const proposes = decision.proposes === "no_change";

  // Escape closes an empty note before anything else handles it (the drawer, the full view). A note
  // with text is never dropped by a key: the first Escape leaves the field, the next one reaches the drawer.
  const hasText = note.trim() !== "";
  useEffect(() => {
    if (!noting || hasText) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || inTextField(event.target)) return;
      event.preventDefault();
      setNoting(false);
    };
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, [noting, hasText]);

  if (noting) {
    return (
      <form
        className="decision-note"
        onSubmit={(event) => {
          event.preventDefault();
          if (proposes && note.trim() === "") return;
          onChoose(REQUEST_CHANGES_ID, note.trim() === "" ? undefined : note.trim());
        }}
      >
        <label htmlFor={noteId}>{proposes ? TEXT.buildNote : TEXT.note}</label>
        <textarea
          id={noteId}
          className="decision-note-text"
          rows={3}
          maxLength={MAX_NOTE_CHARS}
          value={note}
          autoFocus
          required={proposes}
          aria-describedby={hintId}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !hasText) return;
            event.preventDefault();
            // Focus moves to the note's Send button (Cancel when Send is disabled), so keyboard users keep their place.
            event.currentTarget.form?.querySelector<HTMLButtonElement>(".btn:not(:disabled)")?.focus();
          }}
        />
        <span id={hintId} className="decision-note-hint">
          {proposes ? TEXT.buildHint(agent) : TEXT.hint(agent, run, decision.hasDiff === true)}
        </span>
        <div className="choices">
          <Button variant="primary" type="submit" disabled={busy || (proposes && note.trim() === "")} aria-label={named(proposes ? TEXT.buildSend : TEXT.send(agent))}>
            {proposes ? TEXT.buildSend : TEXT.send(agent)}
          </Button>
          <Button variant="secondary" onClick={() => setNoting(false)}>
            {TEXT.cancel}
          </Button>
        </div>
      </form>
    );
  }
  const buttons = choices.filter((choice) => proposes || choice.id !== NO_ACTION_ID);
  const quiet = proposes ? undefined : choices.find((choice) => choice.id === NO_ACTION_ID);
  const drawn = buttons.map((choice, position) => (
    <Button
      key={choice.id}
      variant={position === 0 && primary ? "primary" : choice.id === danger || (proposes && choice.id === STOP_ID) ? "danger" : "secondary"}
      disabled={busy || (approveBlocked && choice.id === APPROVE_ID)}
      aria-label={named(choice.label)}
      onClick={() => {
        if (choice.id !== REQUEST_CHANGES_ID) onChoose(choice.id);
        else if (onRequestChanges !== undefined) onRequestChanges();
        else setNoting(true);
      }}
    >
      {choice.label}
    </Button>
  ));
  // With a risks box, Approve leaves its place and ends the row, next to the box.
  const approveAt = risks === undefined ? -1 : buttons.findIndex((choice) => choice.id === APPROVE_ID);
  return (
    <div className="choices">
      {lead}
      {drawn.filter((_, position) => position !== approveAt)}
      {risks !== undefined && (
        <div className="choices-approve">
          {risks}
          {approveAt >= 0 && drawn[approveAt]}
        </div>
      )}
      {quiet !== undefined && (
        <Button variant="link" disabled={busy} aria-label={named(quiet.label)} onClick={() => onChoose(quiet.id)}>
          {quiet.label}
        </Button>
      )}
      {extra}
    </div>
  );
}
