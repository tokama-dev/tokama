// The changes you make to a plan before it is built: "Change…" on choices (which rows are open and what
// you typed), a free note, and the form that sends them as one note. The plan card keeps them in
// itself; the full view keeps them above its bar and its Output tab, so a choice changed in the
// document is sent from the bar. Everything the agent wrote is rendered as React text only.
import type { Decision, PlanSummary } from "@tokama/core";
import { createContext, type ReactNode, type RefObject, useContext, useEffect, useId, useRef, useState } from "react";
import { PLAN_NOTE_LIMIT, planNote } from "../../shared/plan-summary.js";
import { Button } from "../ui/Button.js";
import { inTextField, REQUEST_CHANGES_ID } from "./DecisionChoices.js";
import type { RowEdit } from "./PlanSummary.js";

const TEXT = {
  undoAll: "Undo all",
  also: (agent: string) => `Anything else for ${agent} (optional)`,
  alsoExample: "For example: keep the clock icon as it is",
  noteLabel: (agent: string) => `The note ${agent} gets`,
  noteExact: "exactly this text",
  count: (used: number) => `${used} of ${PLAN_NOTE_LIMIT}`,
  tooLong: (over: number) => `${over} characters too long: shorten a change`,
  send: (n: number) => (n === 0 ? "Send and plan again" : `Send ${n} ${n === 1 ? "change" : "changes"} and plan again`),
  hint: (agent: string) => `${agent} plans again with this note. You are asked “Build it this way?” again before anything is built.`,
} as const;

/** The places where changes are made and sent. Escape undoes them only from focus in one of these. */
const CHANGE_AREA = ".plan-card, .ex-decision, .plan-parts";

export interface PlanChanges {
  /** The form is open, or a row is being changed, or a free note is typed: the card shows the form in place of its buttons. */
  readonly changing: boolean;
  /** "Change the plan…": opens the form. */
  readonly openForm: () => void;
  readonly open: ReadonlySet<number>;
  readonly free: string;
  readonly setFree: (text: string) => void;
  readonly note: ReturnType<typeof planNote>;
  /** What the rows of the plan's choices need to be changed. */
  readonly edit: RowEdit;
  readonly undoAll: () => void;
}

/**
 * The changes to one plan. `scope` is the part of the page that owns them: Escape there undoes them (in a text field it only
 * keeps the drawer from closing on what you typed), and the filled button of the scope takes focus after Undo all.
 * `resetKey` is the question they belong to: a new question starts with none.
 */
export function usePlanChanges(plan: PlanSummary | undefined, busy: boolean, context: string | undefined, resetKey: string | undefined, scope: RefObject<HTMLElement | null>, answered?: ReadonlyMap<number, string>): PlanChanges {
  const [form, setForm] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [edits, setEdits] = useState<ReadonlyMap<number, string>>(new Map());
  const [free, setFree] = useState("");
  const refocus = useRef(false);
  // A typed free note counts: undoing the last row never hides it.
  const changing = form || open.size > 0 || free.trim() !== "";
  // What you answered in the wizard goes in the note too; a row you also changed by hand keeps its own words.
  const note = planNote(plan?.choices ?? [], answered === undefined || answered.size === 0 ? edits : new Map([...answered, ...edits]), free);
  const clear = () => {
    setForm(false);
    setOpen(new Set());
    setEdits(new Map());
    setFree("");
  };
  const undoAll = () => {
    refocus.current = true;
    clear();
  };
  const seen = useRef(resetKey);
  useEffect(() => {
    if (seen.current === resetKey) return;
    seen.current = resetKey;
    clear();
  }, [resetKey]);
  // The button that had focus is gone with the form: focus goes to the filled button, not to the page.
  useEffect(() => {
    if (changing || !refocus.current) return;
    refocus.current = false;
    (scope.current?.querySelector<HTMLElement>(".choices .btn-primary") ?? scope.current?.querySelector<HTMLElement>(".choices .btn"))?.focus();
  }, [changing, scope]);
  // Escape undoes the change before anything else handles it (the drawer, the full view), only in this scope:
  // another card on the page keeps what was typed in it.
  useEffect(() => {
    if (!changing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      // Where the changes are made and sent: a plan card, the full view's bar, the plan's parts.
      const area = target?.closest(CHANGE_AREA) ?? null;
      const mine = area !== null && scope.current?.contains(area) === true;
      // Focus in another card is that card's business.
      if (area !== null && !mine) return;
      // Focus anywhere else (a tab, a header button, plain text) must not close the view on typed changes, and must not drop them.
      event.preventDefault();
      if (mine && !inTextField(event.target)) undoAll();
    };
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, [changing, scope]);
  const edit: RowEdit = {
    open,
    edits,
    busy,
    context,
    onOpen: (id) => setOpen((rows) => new Set(rows).add(id)),
    onUndo: (id) => {
      setOpen((rows) => new Set([...rows].filter((row) => row !== id)));
      setEdits((words) => new Map([...words].filter(([row]) => row !== id)));
    },
    onText: (id, text) => setEdits((words) => new Map(words).set(id, text)),
  };
  return { changing, openForm: () => setForm(true), open, free, setFree, note, edit, undoAll };
}

/** The full view's changes, for its bar and its Output tab; absent where the plan card keeps its own. */
export const PlanChangesContext = createContext<PlanChanges | undefined>(undefined);

export const usePlanChangesContext = (): PlanChanges | undefined => useContext(PlanChangesContext);

export interface PlanChangeFormProps {
  readonly changes: PlanChanges;
  readonly agent: string;
  readonly decision: Decision;
  readonly busy: boolean;
  readonly run?: string | undefined;
  readonly context?: string | undefined;
  readonly onChoose: (choice: string, note?: string) => void;
}

/** The form that sends the changes as one note, in place of the plan's buttons: Approve is gone until you send or undo. */
export function PlanChangeForm({ changes, agent, decision, busy, run, context, onChoose }: PlanChangeFormProps): ReactNode {
  const alsoId = useId();
  const hintId = useId();
  const { note } = changes;
  const named = (label: string) => (context === undefined ? undefined : `${label}: ${context}`);
  const stop = decision.choices.find((choice) => choice.id === "stop");
  return (
    <form
      className="plan-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (note.text !== "" && !note.tooLong && !busy) onChoose(REQUEST_CHANGES_ID, note.text);
      }}
    >
      <label className="plan-also" htmlFor={alsoId}>
        {TEXT.also(agent)}
      </label>
      <input id={alsoId} className="decision-note-text" type="text" autoFocus={changes.open.size === 0} maxLength={PLAN_NOTE_LIMIT} placeholder={TEXT.alsoExample} aria-describedby={hintId} value={changes.free} onChange={(event) => changes.setFree(event.target.value)} />
      {note.text !== "" && (
        <div className="plan-note">
          <p className="plan-label">
            <span>{TEXT.noteLabel(agent)}</span>
            <span className="plan-note-line">{`${TEXT.noteExact} · ${TEXT.count(note.text.length)}`}</span>
          </p>
          {/* Focusable, so a long note can be scrolled with the keyboard. */}
          <pre className="plan-note-text mono" tabIndex={0} aria-label={TEXT.noteLabel(agent)}>
            {note.text}
          </pre>
          {note.tooLong && (
            <p className="plan-over" role="status">
              <span aria-hidden="true">! </span>
              {TEXT.tooLong(note.text.length - PLAN_NOTE_LIMIT)}
            </p>
          )}
        </div>
      )}
      <span id={hintId} className="decision-note-hint">
        {TEXT.hint(agent)}
        {run === undefined ? "" : ` ${run}.`}
      </span>
      <div className="choices">
        <Button variant="primary" type="submit" disabled={busy || note.text === "" || note.tooLong} aria-label={named(TEXT.send(note.changes))}>
          {TEXT.send(note.changes)}
        </Button>
        <Button variant="secondary" disabled={busy} aria-label={named(TEXT.undoAll)} onClick={changes.undoAll}>
          {TEXT.undoAll}
        </Button>
        {stop !== undefined && (
          <Button variant="danger" disabled={busy} aria-label={named(stop.label)} onClick={() => onChoose(stop.id)}>
            {stop.label}
          </Button>
        )}
      </div>
    </form>
  );
}
