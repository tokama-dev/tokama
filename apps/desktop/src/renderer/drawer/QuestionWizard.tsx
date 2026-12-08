// The question wizard: the questions of a waiting decision one screen at a time, then one screen that sums the
// answers up and starts what comes next. It replaces the decision bar and the tabs of the full view while it is
// open. Keyboard first: 1 to n picks, Enter is Next, Esc is Later (in a field, numbers are text and Esc leaves
// the field). Everything an agent wrote (the title, the pick, the why, the options) is rendered as React text only.
import type { ItemRecord, PlanSummary } from "@tokama/core";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { answersNote, PLAN_NOTE_LIMIT, planNote, splitRisks } from "../../shared/plan-summary.js";
import { Button } from "../ui/Button.js";
import { inTextField } from "./DecisionChoices.js";
import { FlagsLine } from "./FlagsBlock.js";
import { RisksBox } from "./PlanSummary.js";
import { type Answer, ANSWER_LIMIT, answerText, askedAnswers, changedChoices, defaultAnswer, doubtsNote, isAnswered, isChange, replyNote, type Wizard, type WizardQuestion } from "./wizard.js";

const TEXT = {
  region: "Questions",
  count: (at: number, of: number) => `Question ${at} of ${of}`,
  unsure: (agent: string) => `${agent} is unsure`,
  asks: (agent: string) => `${agent} asks`,
  later: "Later",
  pick: (agent: string) => `${agent}'s pick`,
  riskReplaced: (agent: string) => `Written for ${agent}'s pick, which you changed:`,
  flags: "Flags",
  doubtsHint: "Later brings back the bar with the diff and the checks.",
  why: "Why it matters",
  something: "Something else:",
  somethingName: "Something else",
  yourAnswer: "Type your answer",
  back: "Back",
  skip: (agent: string) => `Skip · keep ${agent}'s pick`,
  next: "Next",
  review: "Review answers",
  pickKeys: "pick",
  next2: "next",
  later2: "later",
  newLine: "new line",
  yourAnswers: (count: number) => `Your answers · ${count}`,
  yourAnswerOne: "Your answer",
  tally: (changed: number, kept: number, agent: string) => [changed > 0 ? `${changed} changed` : undefined, kept > 0 ? `${kept} kept as ${agent} picked` : undefined].filter(Boolean).join(" · "),
  changedTag: "changed",
  change: "Change",
  changeName: (title: string) => `Change: ${title}`,
  sendBack: (agent: string) => `Send back to ${agent}`,
  tooLong: (over: number) => `${over} characters too long: shorten an answer`,
  buildHint: (who: string | undefined, count: number) => `${who ?? "The next step"} gets the plan and ${count === 0 ? "your picks" : `these ${count} ${count === 1 ? "answer" : "answers"}`}. Nothing is planned again.`,
  sendHint: (agent: string) => `${agent} goes on with your answer.`,
  sendBackHint: (agent: string) => `${agent} plans again with the answers you changed. You are asked “Build it this way?” again.`,
  noAnswer: "no answer yet",
  skipDecides: (agent: string) => `Skip · ${agent} decides`,
  keepPlaceholder: (pick: string) => `Type your answer, or skip to keep ${pick}`,
  pickSeveral: "Pick several",
  pickOne: "Pick one",
  switchKeys: "switch a line on or off",
  skipped: (agent: string) => `${agent} decides`,
  commit: "Commit as it is",
  sendChanges: (count: number, agent: string) => `Send ${count} ${count === 1 ? "change" : "changes"} to ${agent}`,
  commitHint: (agent: string) => `Keeps ${agent}'s picks: the button commits. With a changed answer it sends the change to ${agent}, and the work runs again.`,
  sendChangesHint: (agent: string) => `${agent} runs again with the answers you changed.`,
} as const;

/** What the wizard's last button starts: a plan's Build, the reply to a question that stopped the step, or a Builder's doubts about its change. */
export type WizardMode = "plan" | "reply" | "doubts";

export interface QuestionWizardProps {
  readonly wizard: Wizard;
  readonly questions: readonly WizardQuestion[];
  /** The agent that asks: its name leads the pick and the "unsure" line. */
  readonly agent: string;
  /** What "Build with these" starts: the next step's name and who runs it; undefined when no step follows. */
  readonly then: { readonly step: string; readonly agent: string } | undefined;
  /** The plan being decided, for the choices and the risks of the last screen; undefined when the decision has none. */
  readonly plan: PlanSummary | undefined;
  readonly mode: WizardMode;
  /** The change a Builder's doubts are about: its flags are shown beside "Commit as it is". */
  readonly change?: ItemRecord["change"] | undefined;
  readonly busy: boolean;
  /** "N more questions were left out" of a plan or commit approval; the last screen shows it. */
  readonly leftOut?: string | undefined;
  /** Approve: with the changed answers as a note, or none. */
  readonly onBuild: (note: string | undefined) => void;
  /** Request changes with the answers: the agent plans again. */
  readonly onSendBack: (note: string) => void;
  /** The agent's question: the reply. */
  readonly onReply: (text: string) => void;
}

/** Pick several: the line at `place` switched on or off, the words of "Something else" kept. */
const toggled = (shown: Answer | undefined, place: number): Answer => {
  const base = shown?.kind === "multi" ? shown : { kind: "multi" as const, indexes: [] as readonly number[] };
  const indexes = base.indexes.includes(place) ? base.indexes.filter((index) => index !== place) : [...base.indexes, place];
  return { kind: "multi", indexes, ...(base.other !== undefined && { other: base.other }) };
};

/** The answer once "Something else" is chosen: pick several keeps the lines on, and its words start empty. */
const elseAnswer = (question: WizardQuestion, shown: Answer | undefined): Answer =>
  question.type === "multi" ? { kind: "multi", indexes: shown?.kind === "multi" ? shown.indexes : [], other: shown?.kind === "multi" ? (shown.other ?? "") : "" } : { kind: "other", text: shown?.kind === "other" ? shown.text : "" };

/** The words in "Something else", or undefined when it is not chosen. */
const elseWords = (shown: Answer | undefined): string | undefined => (shown?.kind === "other" ? shown.text : shown?.kind === "multi" ? shown.other : undefined);

/** Whether the option at `place` is on in the answer. */
const isOn = (shown: Answer | undefined, place: number): boolean => (shown?.kind === "option" ? shown.index === place : shown?.kind === "multi" && shown.indexes.includes(place));

export function QuestionWizard({ wizard, questions, agent, then, plan, mode, change, busy, leftOut, onBuild, onSendBack, onReply }: QuestionWizardProps) {
  const root = useRef<HTMLElement>(null);
  const total = questions.length;
  const at = Math.min(wizard.at, total);
  const question = questions[at];
  const textScreen = question !== undefined && question.type === "text";
  // The screen's own place for the keys: its options, its Next and the end of the wizard.
  const answerOf = (q: WizardQuestion) => wizard.answers.get(q.key) ?? defaultAnswer(q);
  const edits = changedChoices(questions, wizard.answers);
  const asked = askedAnswers(questions, wizard.answers, false);
  // The note the last button sends: a plan's changed answers (Approve), a Builder's changed answers (Request changes), or every answer (the reply).
  const buildNote = mode === "plan" ? answersNote(plan?.choices ?? [], edits, asked) : mode === "doubts" ? doubtsNote(questions, wizard.answers) : replyNote(questions, wizard.answers);
  const sendBackNote = mode === "plan" ? planNote(plan?.choices ?? [], edits, asked.map((one) => `${one.title}: ${one.answer}`).join("; ")) : undefined;

  const go = (to: number) => (wizard.fromEnd ? wizard.setAt(total) : wizard.setAt(to));
  const record = (q: WizardQuestion, answer: Answer | undefined) => wizard.answer(q.key, answer);
  const leave = (q: WizardQuestion, forward: boolean, answer: Answer | undefined) => {
    record(q, answer);
    if (forward) go(Math.min(at + 1, total));
  };
  const canNext = question !== undefined && isAnswered(question, answerOf(question));

  const next = () => {
    if (question === undefined) return;
    if (!canNext) return;
    leave(question, true, answerOf(question));
  };
  // Skip keeps the agent's pick; a question with no pick is left to the agent.
  const skip = () => {
    if (question === undefined) return;
    leave(question, true, defaultAnswer(question) ?? { kind: "skip" });
  };
  const back = () => wizard.setAt(Math.max(at - 1, 0));
  const build = () => {
    // The same guard as the disabled button: Enter never goes past a question with no answer.
    const unanswered = questions.some((q) => !isAnswered(q, answerOf(q)));
    if (busy || unanswered || buildNote.tooLong) return;
    if (mode === "reply") onReply(buildNote.text);
    // A Builder's doubts: with no changed answer the button commits; with one it sends the change.
    else if (mode === "doubts") {
      if (buildNote.changes === 0) onBuild(undefined);
      else onSendBack(buildNote.text);
    } else onBuild(buildNote.text === "" ? undefined : buildNote.text);
  };
  const sendBack = () => {
    if (busy || sendBackNote === undefined || sendBackNote.text === "" || sendBackNote.tooLong) return;
    onSendBack(sendBackNote.text);
  };

  // The latest handlers for the key listener, which is set once per screen.
  const latest = useRef({ next, build, back, at, total, question, wizard, textScreen, answerOf });
  latest.current = { next, build, back, at, total, question, wizard, textScreen, answerOf };

  // Focus rests on the screen itself; a screen with only a text box puts the cursor in it.
  useEffect(() => {
    if (textScreen) root.current?.querySelector<HTMLElement>("textarea")?.focus();
    else root.current?.focus();
  }, [at, textScreen]);

  // Keys, before the page's own (Escape closes the full view, a change form undoes): the wizard owns them while it is open.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      // Only keys of the wizard itself (or of a page with nothing focused). A field or button elsewhere keeps its keys, and a
      // modal dialog (its own Enter and Escape) or an open tooltip (its Escape) goes first.
      const target = event.target instanceof Node ? event.target : null;
      const own = target === null || target === document || target === document.body || target === document.documentElement || root.current?.contains(target) === true;
      if (!own || document.querySelector("dialog[open]") !== null || (event.key === "Escape" && document.querySelector('[role="tooltip"]') !== null)) return;
      const now = latest.current;
      const typing = inTextField(event.target);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        // In a field Escape only leaves the field: the next one is Later.
        if (typing) root.current?.focus();
        else now.wizard.later();
        return;
      }
      if (event.key === "Enter") {
        const element = event.target instanceof Element ? event.target : null;
        // A button (Back, Skip, Change...) keeps its own Enter; an option or the screen itself means Next.
        if (element?.closest("button, a") !== null && element?.closest(".wz-option") === null) return;
        if (typing && event.shiftKey && element?.closest("textarea") !== null) return;
        event.preventDefault();
        event.stopPropagation();
        if (now.at >= now.total) now.build();
        else now.next();
        return;
      }
      if (typing || now.question === undefined || now.textScreen || !/^[1-9]$/.test(event.key)) return;
      const place = Number(event.key) - 1;
      const q = now.question;
      if (place > q.options.length) return;
      event.preventDefault();
      event.stopPropagation();
      const shown = now.answerOf(q);
      if (place === q.options.length) {
        now.wizard.answer(q.key, elseAnswer(q, shown));
        root.current?.querySelector<HTMLInputElement>(".wz-else input")?.focus();
      } else now.wizard.answer(q.key, q.type === "multi" ? toggled(shown, place) : { kind: "option", index: place });
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  return (
    <section className="wizard" aria-label={TEXT.region} tabIndex={-1} ref={root}>
      {question !== undefined ? (
        <QuestionScreen
          key={question.key}
          wizard={wizard}
          question={question}
          at={at}
          total={total}
          agent={agent}
          answer={answerOf(question)}
          canNext={canNext}
          last={at === total - 1 || wizard.fromEnd}
          onNext={next}
          onSkip={skip}
          onBack={back}
          onAnswer={(answer) => record(question, answer)}
        />
      ) : (
        <ReviewScreen
          wizard={wizard}
          questions={questions}
          agent={agent}
          then={then}
          plan={plan}
          mode={mode}
          change={change}
          busy={busy}
          leftOut={leftOut}
          buildNote={buildNote}
          sendBackNote={sendBackNote}
          onBuild={build}
          onSendBack={sendBack}
          onBack={back}
        />
      )}
    </section>
  );
}

interface QuestionScreenProps {
  readonly wizard: Wizard;
  readonly question: WizardQuestion;
  readonly at: number;
  readonly total: number;
  readonly agent: string;
  readonly answer: Answer | undefined;
  readonly canNext: boolean;
  readonly last: boolean;
  readonly onNext: () => void;
  readonly onSkip: () => void;
  readonly onBack: () => void;
  readonly onAnswer: (answer: Answer) => void;
}

function QuestionScreen({ wizard, question, at, total, agent, answer, canNext, last, onNext, onSkip, onBack, onAnswer }: QuestionScreenProps) {
  const titleId = useId();
  const words = elseWords(answer);
  const other = words !== undefined;
  const multi = question.type === "multi";
  const text = question.type === "text";
  // Exactly two options of a pick are drawn as two buttons (yes or no).
  const two = question.type === "pick" && question.options.length === 2;
  const lastKey = question.options.length + 1;
  const typeElse = (value: string): Answer => (multi ? { kind: "multi", indexes: answer?.kind === "multi" ? answer.indexes : [], other: value } : { kind: "other", text: value });
  return (
    <>
      <header className="wz-head">
        <p className="wz-count">{TEXT.count(at + 1, total)}</p>
        <p className="wz-source">{question.source === "unsure" ? TEXT.unsure(agent) : TEXT.asks(agent)}</p>
        <Button variant="quiet" size="sm" className="wz-later" onClick={wizard.later}>
          {TEXT.later}
          <kbd className="wz-key">Esc</kbd>
        </Button>
      </header>
      <h2 className="wz-title" id={titleId}>
        {question.title}
      </h2>
      {question.pick !== undefined && (
        <Fact label={TEXT.pick(agent)}>
          <strong>{question.pick}</strong>
        </Fact>
      )}
      {question.why !== undefined && <Fact label={TEXT.why}>{question.why}</Fact>}
      {text ? (
        <label className="wz-text">
          <span className="wz-label">{TEXT.yourAnswer}</span>
          <textarea
            className="decision-note-text"
            rows={3}
            maxLength={ANSWER_LIMIT * 4}
            placeholder={question.pick === undefined ? undefined : TEXT.keepPlaceholder(question.pick)}
            value={answer?.kind === "other" ? answer.text : ""}
            onChange={(event) => onAnswer({ kind: "other", text: event.target.value })}
          />
        </label>
      ) : (
        <div className={multi ? "wz-options wz-multi" : "wz-options"} role={multi ? "group" : "radiogroup"} aria-labelledby={titleId}>
          <div className={two ? "wz-two" : "wz-options"}>
            {question.options.map((option, index) => {
              const checked = isOn(answer, index);
              return (
                <Button
                  key={index}
                  variant="plain"
                  role={multi ? "checkbox" : "radio"}
                  aria-checked={checked}
                  className="wz-option"
                  data-checked={checked || undefined}
                  onClick={() => onAnswer(multi ? toggled(answer, index) : { kind: "option", index })}
                >
                  <kbd className="wz-key">{index + 1}</kbd>
                  <span className="wz-mark" aria-hidden="true" />
                  <span className="wz-option-text">{option}</span>
                  {question.picks.includes(index) && <span className="wz-tag">{TEXT.pick(agent)}</span>}
                  {question.risk !== undefined && index === 0 && (
                    <span className="wz-risk">
                      <span className="plan-bang" aria-hidden="true">
                        !
                      </span>
                      <span>{question.risk}</span>
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
          <div className="wz-option wz-else" data-checked={other || undefined}>
            <Button
              variant="plain"
              role={multi ? "checkbox" : "radio"}
              aria-checked={other}
              className="wz-else-radio"
              onClick={(event) => {
                onAnswer(elseAnswer(question, answer));
                event.currentTarget.parentElement?.querySelector("input")?.focus();
              }}
            >
              <kbd className="wz-key">{lastKey}</kbd>
              <span className="wz-mark" aria-hidden="true" />
              <span className="wz-else-label">{TEXT.something}</span>
            </Button>
            <input type="text" className="wz-else-input" aria-label={TEXT.somethingName} maxLength={ANSWER_LIMIT} value={words ?? ""} onChange={(event) => onAnswer(typeElse(event.target.value))} />
          </div>
        </div>
      )}
      <footer className="wz-foot">
        <div className="wz-buttons">
          {at > 0 && !wizard.fromEnd && (
            <Button variant="secondary" onClick={onBack}>
              {TEXT.back}
            </Button>
          )}
          <Button variant="secondary" onClick={onSkip}>
            {question.pick === undefined ? TEXT.skipDecides(agent) : TEXT.skip(agent)}
          </Button>          <Button variant="primary" disabled={!canNext} onClick={onNext}>
            {last ? TEXT.review : TEXT.next}
            <kbd className="wz-key" aria-hidden="true">
              ↵
            </kbd>
          </Button>
        </div>
        <p className="wz-keys">
          {!text && (
            <span>
              <kbd className="wz-key">1</kbd>
              {" to "}
              <kbd className="wz-key">{lastKey}</kbd> {multi ? TEXT.switchKeys : TEXT.pickKeys}
            </span>
          )}
          <span>
            <kbd className="wz-key">↵</kbd> {TEXT.next2}
          </span>
          <span>
            <kbd className="wz-key">Esc</kbd> {TEXT.later2}
          </span>
          {text && (
            <span>
              <kbd className="wz-key">Shift ↵</kbd> {TEXT.newLine}
            </span>
          )}
        </p>
      </footer>
    </>
  );
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="wz-fact">
      <span className="wz-label">{label}</span>
      <p>{children}</p>
    </div>
  );
}

interface ReviewScreenProps {
  readonly wizard: Wizard;
  readonly questions: readonly WizardQuestion[];
  readonly agent: string;
  readonly then: QuestionWizardProps["then"];
  readonly plan: PlanSummary | undefined;
  readonly busy: boolean;
  readonly leftOut: string | undefined;
  readonly mode: WizardMode;
  readonly change?: ItemRecord["change"] | undefined;
  readonly buildNote: ReturnType<typeof answersNote>;
  readonly sendBackNote: ReturnType<typeof planNote> | undefined;
  readonly onBuild: () => void;
  readonly onSendBack: () => void;
  readonly onBack: () => void;
}

function ReviewScreen({ wizard, questions, agent, then, plan, mode, change, busy, leftOut, buildNote, sendBackNote, onBuild, onSendBack, onBack }: ReviewScreenProps) {
  const changed = questions.filter((q) => isChange(q, wizard.answers.get(q.key))).length;
  const asking = mode === "reply";
  const planning = mode === "plan";
  const shown = (q: WizardQuestion) => wizard.answers.get(q.key) ?? defaultAnswer(q);
  const unanswered = questions.some((q) => !isAnswered(q, shown(q)));
  const label = asking ? `Send to ${agent}` : mode === "doubts" ? (buildNote.changes === 0 ? TEXT.commit : TEXT.sendChanges(buildNote.changes, agent)) : then?.step === "Build" ? "Build with these" : "Go on with these";
  const over = buildNote.tooLong ? buildNote.text.length - PLAN_NOTE_LIMIT : 0;
  // What you accept: the plan's own risks and every risk written for a pick. Tokama cannot know that a typed answer removes a risk, so none is dropped.
  const risks = plan === undefined ? [] : [...questions.flatMap((q) => (q.risk !== undefined ? [q.risk] : [])), ...splitRisks(plan).loose];
  return (
    <>
      <header className="wz-head">
        <p className="wz-count">{asking && questions.length === 1 ? TEXT.yourAnswerOne : TEXT.yourAnswers(questions.length)}</p>
        {!asking && <p className="wz-source">{TEXT.tally(changed, questions.length - changed, agent)}</p>}
        <Button variant="quiet" size="sm" className="wz-later" onClick={wizard.later}>
          {TEXT.later}
          <kbd className="wz-key">Esc</kbd>
        </Button>
      </header>
      <ol className="wz-answers">
        {questions.map((q, index) => {
          const given = shown(q);
          const text = answerText(q, given);
          return (
            <li key={q.key} className="wz-answer">
              <span className="wz-n">{index + 1}</span>
              <div className="wz-answer-body">
                <p className="wz-answer-title">{q.title}</p>
                <p className="wz-answer-text">
                  <strong>{text ?? (given?.kind === "skip" ? TEXT.skipped(agent) : TEXT.noAnswer)}</strong>{" "}
                  {q.pick !== undefined && text !== undefined && <span className="wz-tag">{isChange(q, given) ? TEXT.changedTag : TEXT.pick(agent)}</span>}
                </p>
                {q.risk !== undefined && (
                  <p className="wz-risk">
                    <span className="plan-bang" aria-hidden="true">
                      !
                    </span>
                    <span>{isChange(q, given) ? `${TEXT.riskReplaced(agent)} ${q.risk}` : q.risk}</span>
                  </p>
                )}
              </div>
              <Button variant="link" aria-label={TEXT.changeName(q.title)} onClick={() => wizard.show(index, true)}>
                {TEXT.change}
              </Button>
            </li>
          );
        })}
      </ol>
      {leftOut !== undefined && <p className="muted">{leftOut}</p>}
      {mode === "doubts" ? (
        // A commit: no box that says "no risk listed". The flags of the change are here, and Later brings back the bar with the diff and the checks.
        <>
          <FlagsLine change={change} label={TEXT.flags} />
          <p className="wz-hint">{TEXT.doubtsHint}</p>
        </>
      ) : (
        plan !== undefined && <RisksBox view={{ risks, moreRisks: plan.moreRisks }} agent={agent} />
      )}
      {over > 0 && (
        <p className="plan-over" role="status">
          <span aria-hidden="true">! </span>
          {TEXT.tooLong(over)}
        </p>
      )}
      <footer className="wz-foot">
        <div className="wz-buttons">
          <Button variant="primary" disabled={busy || over > 0 || unanswered} onClick={onBuild}>
            {label}
            <kbd className="wz-key" aria-hidden="true">
              ↵
            </kbd>
          </Button>
          <Button variant="secondary" onClick={onBack}>
            {TEXT.back}
          </Button>
          {planning && (
            <Button variant="link" className="wz-send-back" disabled={busy || (sendBackNote?.text ?? "") === "" || (sendBackNote?.tooLong ?? false)} onClick={onSendBack}>
              {TEXT.sendBack(agent)}
            </Button>
          )}
        </div>
        <p className="wz-hint">{asking ? TEXT.sendHint(agent) : mode === "doubts" ? (buildNote.changes === 0 ? TEXT.commitHint(agent) : TEXT.sendChangesHint(agent)) : TEXT.buildHint(then?.agent, changed)}</p>
        {planning && (sendBackNote?.text ?? "") !== "" && <p className="wz-hint">{TEXT.sendBackHint(agent)}</p>}
      </footer>
    </>
  );
}
