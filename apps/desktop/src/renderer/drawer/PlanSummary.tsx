// What a plan says about itself, drawn as facts: the choices the agent made without being asked, what
// the change reaches and the risks you accept by approving. `PlanParts` is the read-only drawing
// (the card, the Output tab and the reader share it); `PlanCard` is the question card for a plan: the
// parts, "Change…" on each choice, and the form that sends the changes as one note. Everything the
// agent wrote is rendered as React text only.
import type { Decision, PlanSummary, Said } from "@tokama/core";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { CARD_CHOICES, CARD_RISKS, type ChoiceRow, PLAN_NOTE_LIMIT, planNote, type PlanView, planView, type ReachRow } from "../../shared/plan-summary.js";
import { AnswerButton } from "../ui/AnswerButton.js";
import { Button } from "../ui/Button.js";
import { ChevronIcon } from "../ui/icons.js";
import { Pill } from "../ui/Pill.js";
import { unsureCount } from "./answer-view.js";
import { DecisionChoices, inTextField, REQUEST_CHANGES_ID } from "./DecisionChoices.js";

const TEXT = {
  choices: "Choices made for you",
  choicesNote: (agent: string) => `${agent} decided these. You did not ask for them.`,
  reach: "Reach",
  reachNote: (agent: string) => `what the change will touch · ${agent} says · not measured yet`,
  risks: "Risks you accept",
  risksNote: "by approving",
  accept: "By approving you accept",
  noneListed: (agent: string) => `no risk listed by ${agent}`,
  notListed: (agent: string) => `none listed by ${agent}`,
  listed: (agent: string, count: number) => `${agent} listed ${count}. The plan may hold more.`,
  more: (count: number) => `+${count} more in the full plan`,
  proposes: (agent: string) => `${agent} proposes`,
  fullPlan: (minutes: number) => `full plan · about ${minutes} min`,
  readFull: "Full plan →",
  fullPlanName: "Full plan",
  change: "Change…",
  changeRow: (label: string) => `Change: ${label}`,
  undoRow: (label: string) => `Undo the change: ${label}`,
  undo: "Undo",
  undoAll: "Undo all",
  was: (answer: string) => `was: ${answer}`,
  unsure: "Unsure",
  changed: "changed",
  new: "new",
  notSaid: "– not said",
  none: "none",
  insteadOf: (open: string) => `What should “${open}” be instead?`,
  instead: "What should it be instead?",
  also: (agent: string) => `Anything else for ${agent} (optional)`,
  alsoExample: "For example: keep the clock icon as it is",
  noteLabel: (agent: string) => `The note ${agent} gets`,
  noteExact: "exactly this text",
  count: (used: number) => `${used} of ${PLAN_NOTE_LIMIT}`,
  tooLong: (over: number) => `${over} characters too long: shorten a change`,
  send: (n: number) => (n === 0 ? "Send and plan again" : `Send ${n} ${n === 1 ? "change" : "changes"} and plan again`),
  noSummary: (agent: string) => `No summary from ${agent}. Read the plan before you approve.`,
  noLines: (agent: string) => `Choices, reach and risks: not listed by ${agent}. Read the plan before you approve.`,
  hint: (agent: string) => `${agent} plans again with this note. You are asked “Build it this way?” again before anything is built.`,
} as const;

/** Drawn by Tokama after an outside service, never taken from the agent's text. */
const OUTSIDE = " ↗"; // status-guard: not a status
const REACH_LABELS: Readonly<Record<ReachRow["kind"], string>> = { files: "Files", deps: "New dependencies", services: "Outside services", secrets: "Secrets" };
/** File names and hosts are drawn in the mono font. */
const MONO = new Set<ReachRow["kind"]>(["files", "services"]);

/** What "Change…" needs to draw an open row: the words typed so far, and how to open, close and type. */
export interface RowEdit {
  readonly open: ReadonlySet<number>;
  readonly edits: ReadonlyMap<number, string>;
  readonly busy: boolean;
  /** The item's name, where several cards share a page: it ends each button's accessible name. */
  readonly context?: string | undefined;
  readonly onOpen: (id: number) => void;
  readonly onUndo: (id: number) => void;
  readonly onText: (id: number, text: string) => void;
}

export interface PlanPartsProps {
  readonly view: PlanView;
  readonly agent: string;
  /** Without it the rows are read-only. */
  readonly edit?: RowEdit | undefined;
  /** The risks are boxed beside Approve instead: this card does not list them again. */
  readonly hideRisks?: boolean | undefined;
}

/** "By approving you accept · 2": the risks of the plan in a frame, with "!" and the words, beside Approve. Text only. */
export function RisksBox({ view, agent }: { readonly view: Pick<PlanView, "risks" | "moreRisks">; readonly agent: string | undefined }) {
  const count = view.risks.length + view.moreRisks;
  return (
    <section className="risks-box" aria-label={TEXT.accept}>
      <p className="risks-box-title">{count === 0 ? `${TEXT.accept} · ${TEXT.noneListed(agent ?? "the agent")}` : `${TEXT.accept} · ${count}`}</p>
      {view.risks.length > 0 && (
        <ul className="plan-risk-list">
          {view.risks.map((risk, index) => (
            <li key={index}>
              <span className="plan-bang" aria-hidden="true">
                !
              </span>
              <span>{risk}</span>
            </li>
          ))}
        </ul>
      )}
      {view.moreRisks > 0 && <p className="plan-more">{TEXT.more(view.moreRisks)}</p>}
    </section>
  );
}

export function PlanParts({ view, agent, edit, hideRisks = false }: PlanPartsProps) {
  const choicesId = useId();
  const reachId = useId();
  const risksId = useId();
  return (
    <div className="plan-parts">
      <section className="plan-part plan-choices" aria-labelledby={choicesId}>
        <h4 className="plan-label" id={choicesId}>
          <span>{TEXT.choices}</span>
          {view.choices.length + view.moreChoices > 0 && <span className="plan-count">{`· ${view.choices.length + view.moreChoices}`}</span>}
          <span className="plan-note-line">{view.choices.length === 0 ? TEXT.notListed(agent) : (view.changes ?? TEXT.choicesNote(agent))}</span>
        </h4>
        {view.choices.length > 0 && (
          <ul className="plan-rows">
            {view.choices.map((row) => (
              <ChoiceItem key={row.id} row={row} edit={edit} />
            ))}
          </ul>
        )}
        {view.moreChoices > 0 && <p className="plan-more">{TEXT.more(view.moreChoices)}</p>}
        {view.partial && <p className="plan-more">{TEXT.listed(agent, view.choices.length + view.moreChoices)}</p>}
      </section>
      <section className="plan-part plan-reach" aria-labelledby={reachId}>
        <h4 className="plan-label" id={reachId}>
          <span>{TEXT.reach}</span>
          <span className="plan-note-line">{TEXT.reachNote(agent)}</span>
        </h4>
        <dl className="plan-facts">
          {view.reach.map((row) => (
            <div className="plan-fact" key={row.kind}>
              <dt>{REACH_LABELS[row.kind]}</dt>
              <dd data-state={row.state}>
                <ReachValue row={row} />
              </dd>
            </div>
          ))}
        </dl>
      </section>
      {!hideRisks && (
      <section className="plan-part plan-risks" aria-labelledby={risksId}>
        <h4 className="plan-label" id={risksId}>
          <span>{TEXT.risks}</span>
          {view.risks.length + view.moreRisks > 0 ? <span className="plan-count">{`· ${view.risks.length + view.moreRisks}`}</span> : null}
          <span className="plan-note-line">{view.risks.length === 0 ? TEXT.notListed(agent) : TEXT.risksNote}</span>
        </h4>
        {view.risks.length > 0 && (
          <ul className="plan-risk-list">
            {view.risks.map((risk, index) => (
              <li key={index}>
                <span className="plan-bang" aria-hidden="true">
                  !
                </span>
                <span>{risk}</span>
              </li>
            ))}
          </ul>
        )}
        {view.moreRisks > 0 && <p className="plan-more">{TEXT.more(view.moreRisks)}</p>}
      </section>
      )}
    </div>
  );
}

function ReachValue({ row }: { readonly row: ReachRow }) {
  if (row.state === "unsaid") return <span className="plan-muted">{TEXT.notSaid}</span>;
  return (
    <>
      {row.state === "none" ? <span>{TEXT.none}</span> : <span className={MONO.has(row.kind) ? "mono plan-value" : "plan-value"}>{row.value}</span>}
      {row.kind === "services" && row.state === "value" && <span aria-hidden="true">{OUTSIDE}</span>}
      {row.note !== undefined && <span className="plan-muted">{` · ${row.note}`}</span>}
    </>
  );
}

function ChoiceItem({ row, edit }: { readonly row: ChoiceRow; readonly edit: RowEdit | undefined }) {
  const { choice, mark } = row;
  const label = choice.open ?? choice.picked;
  const opened = edit?.open.has(row.id) === true;
  const field = useId();
  return (
    <li className="plan-row" data-open={opened || undefined}>
      <span className="plan-q">{choice.open ?? ""}</span>
      <span className="plan-a">
        {opened ? (
          <>
            <span className="plan-muted plan-was">{TEXT.was(choice.picked)}</span>
            <textarea
              id={field}
              className="decision-note-text plan-edit"
              rows={2}
              maxLength={PLAN_NOTE_LIMIT}
              autoFocus
              aria-label={choice.open === undefined ? TEXT.instead : TEXT.insteadOf(choice.open)}
              value={edit!.edits.get(row.id) ?? ""}
              onChange={(event) => edit!.onText(row.id, event.target.value)}
            />
          </>
        ) : (
          <>
            {choice.unsure === true && <span className="plan-unsure">{TEXT.unsure}</span>}
            <strong className="plan-picked">{choice.picked}</strong>
            {choice.means !== undefined && <span className="plan-muted">{` · ${choice.means}`}</span>}
            {mark?.kind === "changed" && <span className="plan-muted">{` · ${TEXT.was(mark.was)}`}</span>}
            {mark !== undefined && <Pill className="plan-mark">{mark.kind === "changed" ? TEXT.changed : TEXT.new}</Pill>}
          </>
        )}
      </span>
      {/* A choice with no first part has nothing to match the next plan by: it cannot be changed here. */}
      {edit !== undefined && choice.open !== undefined && (
        <Button variant="link" className="plan-change" disabled={edit.busy} aria-label={`${opened ? TEXT.undoRow(label) : TEXT.changeRow(label)}${edit.context === undefined ? "" : ` · ${edit.context}`}`} onClick={() => (opened ? edit.onUndo(row.id) : edit.onOpen(row.id))}>
          {opened ? TEXT.undo : TEXT.change}
        </Button>
      )}
    </li>
  );
}

export interface FullPlanProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  /** Headings of the text; 0 says nothing about parts. */
  readonly parts: number;
  readonly size: string | undefined;
  readonly minutes: number | undefined;
  readonly children: ReactNode;
}

/** The plan's text under its summary: one line that opens it. */
export function FullPlan({ open, onToggle, parts, size, minutes, children }: FullPlanProps) {
  const bodyId = useId();
  const facts = [parts > 0 ? `${parts} ${parts === 1 ? "part" : "parts"}` : undefined, size, minutes === undefined ? undefined : `about ${minutes} min`].filter((fact) => fact !== undefined);
  return (
    <section className="plan-fold" data-open={open || undefined} aria-label={TEXT.fullPlanName}>
      <Button variant="plain" className="plan-fold-line" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="sec-chev" aria-hidden="true">
          <ChevronIcon />
        </span>
        <span className="plan-fold-name">{TEXT.fullPlanName}</span>
        <span className="plan-fold-facts mono">{facts.join(" · ")}</span>
      </Button>
      <div id={bodyId} className="plan-fold-body" hidden={!open}>
        {open && children}
      </div>
    </section>
  );
}

/** The one grey line of a plan whose agent wrote none of the lines: today's card stays, and says what is missing. */
export function PlanFallback({ kind, agent }: { readonly kind: "first_lines" | "headline"; readonly agent: string | undefined }) {
  const who = agent ?? "the agent";
  return <p className="plan-fallback">{kind === "headline" ? TEXT.noLines(who) : TEXT.noSummary(who)}</p>;
}

/** The agent's headline of a plan, never cut, with the plan's read time. */
export function PlanHeadline({ said, agent }: { readonly said: Said; readonly agent: string }) {
  return (
    <div className="plan-head">
      <p className="plan-said">
        <span className="said-who">{TEXT.proposes(agent)}</span>
        {said.readMinutes !== undefined && <Pill round>{TEXT.fullPlan(said.readMinutes)}</Pill>}
      </p>
      <p className="plan-headline">{said.headline}</p>
    </div>
  );
}

export interface PlanCardProps {
  readonly said: Said;
  readonly plan: PlanSummary;
  /** The step's earlier plan, to mark what changed. */
  readonly previous: PlanSummary | undefined;
  readonly agent: string | undefined;
  readonly decision: Decision;
  readonly busy: boolean;
  /** Names the item in each button's accessible name, where several items share a page. */
  readonly context?: string;
  readonly run?: string | undefined;
  readonly primary?: boolean;
  /** "Answer N →" for the plan's Unsure choices: opens the full view with the questions. Without it the card has no such button. */
  readonly onAnswer?: (() => void) | undefined;
  /** "Full plan →": the plan's document; without it there is no link. */
  readonly onRead: (() => void) | undefined;
  /** The "Full plan →" button, for the page that returns focus to it when the reader it opened closes. */
  readonly fullRef?: Ref<HTMLButtonElement> | undefined;
  readonly onChoose: (choice: string, note?: string) => void;
  /** Between the parts and the buttons. */
  readonly children?: ReactNode;
}

/**
 * The question card of a plan: the parts, then the buttons. "Change…" on a choice (or "Change the
 * plan…") opens the change form in place of the buttons: Approve is gone until you send or undo, so
 * a change is never lost by approving. The card is keyed by its question, so what you typed goes
 * with the question it was typed for.
 */
export function PlanCard({ said, plan, previous, agent, decision, busy, context, run, primary, onAnswer, onRead, fullRef, onChoose, children }: PlanCardProps) {
  const who = agent ?? "The agent";
  const view = planView(plan, previous, { choices: CARD_CHOICES, risks: CARD_RISKS });
  // With open questions "Answer N →" is the filled button and Approve keeps the agent's picks, outlined.
  const questions = onAnswer === undefined ? 0 : unsureCount(plan);
  const [form, setForm] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [edits, setEdits] = useState<ReadonlyMap<number, string>>(new Map());
  const [free, setFree] = useState("");
  const alsoId = useId();
  const hintId = useId();
  // A typed free note counts: undoing the last row never hides it.
  const changing = form || open.size > 0 || free.trim() !== "";
  const note = planNote(plan.choices, edits, free);
  const named = (label: string) => (context === undefined ? undefined : `${label}: ${context}`);
  const root = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const undoAll = () => {
    refocus.current = true;
    setForm(false);
    setOpen(new Set());
    setEdits(new Map());
    setFree("");
  };
  // The button that had focus is gone with the form: focus goes to the card's filled button (Approve, or Answer N), not to the page.
  useEffect(() => {
    if (changing || !refocus.current) return;
    refocus.current = false;
    (root.current?.querySelector<HTMLElement>(".choices .btn-primary") ?? root.current?.querySelector<HTMLElement>(".choices .btn"))?.focus();
  }, [changing]);

  // Escape undoes the change before anything else handles it (the drawer, the full view), only in this card:
  // another card on the page keeps what was typed in it. In a field of this card it only keeps the drawer from
  // closing on what you typed; Undo all is the way out.
  useEffect(() => {
    if (!changing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const card = event.target instanceof Element ? event.target.closest(".plan-card") : null;
      // Focus in another card is that card's business. Focus in no card (plain text, the drawer itself) must not close the drawer on typed changes.
      if (card !== null && card !== root.current) return;
      event.preventDefault();
      if (card !== null && !inTextField(event.target)) undoAll();
    };
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, [changing]);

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
  const stop = decision.choices.find((choice) => choice.id === "stop");
  const link =
    onRead === undefined ? undefined : (
      <Button variant="link" className="plan-full" {...(fullRef !== undefined && { ref: fullRef })} aria-label={named("Full plan")} onClick={onRead}>
        {TEXT.readFull}
      </Button>
    );
  return (
    <div className="plan-card" ref={root}>
      <PlanHeadline said={said} agent={who} />
      <PlanParts view={view} agent={who} edit={edit} hideRisks />
      {children}
      {changing ? (
        <form
          className="plan-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (note.text !== "" && !note.tooLong && !busy) onChoose(REQUEST_CHANGES_ID, note.text);
          }}
        >
          <label className="plan-also" htmlFor={alsoId}>
            {TEXT.also(who)}
          </label>
          <input id={alsoId} className="decision-note-text" type="text" autoFocus={open.size === 0} maxLength={PLAN_NOTE_LIMIT} placeholder={TEXT.alsoExample} aria-describedby={hintId} value={free} onChange={(event) => setFree(event.target.value)} />
          {note.text !== "" && (
            <div className="plan-note">
              <p className="plan-label">
                <span>{TEXT.noteLabel(who)}</span>
                <span className="plan-note-line">{`${TEXT.noteExact} · ${TEXT.count(note.text.length)}`}</span>
              </p>
              {/* Focusable, so a long note can be scrolled with the keyboard. */}
              <pre className="plan-note-text mono" tabIndex={0} aria-label={TEXT.noteLabel(who)}>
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
            {TEXT.hint(who)}
            {run === undefined ? "" : ` ${run}.`}
          </span>
          <div className="choices">
            <Button variant="primary" type="submit" disabled={busy || note.text === "" || note.tooLong} aria-label={named(TEXT.send(note.changes))}>
              {TEXT.send(note.changes)}
            </Button>
            <Button variant="secondary" disabled={busy} aria-label={named(TEXT.undoAll)} onClick={undoAll}>
              {TEXT.undoAll}
            </Button>
            {stop !== undefined && (
              <Button variant="danger" disabled={busy} aria-label={named(stop.label)} onClick={() => onChoose(stop.id)}>
                {stop.label}
              </Button>
            )}
          </div>
        </form>
      ) : (
        <DecisionChoices decision={decision} busy={busy} agent={agent} run={run} {...(context !== undefined && { context })} primary={(primary ?? true) && questions === 0} lead={onAnswer === undefined || questions === 0 ? undefined : <AnswerButton count={questions} {...(context !== undefined && { context })} onClick={onAnswer} />} risks={<RisksBox view={view} agent={agent} />} extra={link} onRequestChanges={() => setForm(true)} onChoose={onChoose} />
      )}
    </div>
  );
}
