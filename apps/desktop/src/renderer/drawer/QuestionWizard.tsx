// The question wizard: the questions of a waiting decision one screen at a time, then one screen that sums the
// answers up and starts what comes next. It replaces the decision bar and the tabs of the full view while it is
// open. Keyboard first: 1 to n picks, Enter is Next, Esc is Later (in a field, numbers are text and Esc leaves
// the field). Everything an agent wrote (the title, the pick, the why, the options) is rendered as React text only.
import type { PlanSummary } from "@tokama/core";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { answersNote, PLAN_NOTE_LIMIT, planNote, planView } from "../../shared/plan-summary.js";
import { Button } from "../ui/Button.js";
import { inTextField } from "./DecisionChoices.js";
import { RisksBox } from "./PlanSummary.js";
import { type Answer, ANSWER_LIMIT, answerText, changedChoices, defaultAnswer, isChange, type Wizard, type WizardQuestion } from "./wizard.js";

const TEXT = {
  region: "Questions",
  count: (at: number, of: number) => `Question ${at} of ${of}`,
  unsure: (agent: string) => `${agent} is unsure`,
  asks: (agent: string) => `${agent} asks`,
  later: "Later",
  pick: (agent: string) => `${agent}'s pick`,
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
} as const;

export interface QuestionWizardProps {
  readonly wizard: Wizard;
  readonly questions: readonly WizardQuestion[];
  /** The agent that asks: its name leads the pick and the "unsure" line. */
  readonly agent: string;
  /** What "Build with these" starts: the next step's name and who runs it; undefined when no step follows. */
  readonly then: { readonly step: string; readonly agent: string } | undefined;
  /** The plan being decided, for the choices and the risks of the last screen; undefined for an agent's question. */
  readonly plan: PlanSummary | undefined;
  readonly busy: boolean;
  /** Approve: with the changed answers as a note, or none. */
  readonly onBuild: (note: string | undefined) => void;
  /** Request changes with the answers: the agent plans again. */
  readonly onSendBack: (note: string) => void;
  /** The agent's question: the reply. */
  readonly onReply: (text: string) => void;
}

export function QuestionWizard({ wizard, questions, agent, then, plan, busy, onBuild, onSendBack, onReply }: QuestionWizardProps) {
  const root = useRef<HTMLElement>(null);
  const total = questions.length;
  const at = Math.min(wizard.at, total);
  const question = questions[at];
  const textScreen = question !== undefined && question.options.length === 0;
  // The screen's own place for the keys: its options, its Next and the end of the wizard.
  const answerOf = (q: WizardQuestion) => wizard.answers.get(q.key) ?? defaultAnswer(q);
  const edits = changedChoices(questions, wizard.answers);
  const buildNote = plan === undefined ? undefined : answersNote(plan.choices, edits);
  const sendBackNote = plan === undefined ? undefined : planNote(plan.choices, edits, "");

  const go = (to: number) => (wizard.fromEnd ? wizard.setAt(total) : wizard.setAt(to));
  const record = (q: WizardQuestion, answer: Answer | undefined) => wizard.answer(q.key, answer);
  const leave = (q: WizardQuestion, forward: boolean, answer: Answer | undefined) => {
    record(q, answer);
    if (forward) go(Math.min(at + 1, total));
  };
  const canNext = question !== undefined && answerText(question, answerOf(question)) !== undefined;

  const next = () => {
    if (question === undefined) return;
    if (!canNext) return;
    leave(question, true, answerOf(question));
  };
  const skip = () => {
    if (question?.pick === undefined) return;
    leave(question, true, { kind: "option", index: 0 });
  };
  const back = () => wizard.setAt(Math.max(at - 1, 0));
  const build = () => {
    // The same guard as the disabled button: Enter never goes past a question with no answer.
    const unanswered = questions.some((q) => answerText(q, answerOf(q)) === undefined);
    if (busy || unanswered || (buildNote?.tooLong ?? false)) return;
    if (plan === undefined) {
      const only = questions[0];
      const text = only === undefined ? undefined : answerText(only, wizard.answers.get(only.key));
      if (text !== undefined) onReply(text);
      return;
    }
    onBuild(buildNote === undefined || buildNote.text === "" ? undefined : buildNote.text);
  };
  const sendBack = () => {
    if (busy || sendBackNote === undefined || sendBackNote.changes === 0 || sendBackNote.tooLong) return;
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
      if (place === q.options.length) {
        const was = now.wizard.answers.get(q.key);
        now.wizard.answer(q.key, { kind: "other", text: was?.kind === "other" ? was.text : "" });
        root.current?.querySelector<HTMLInputElement>(".wz-else input")?.focus();
      } else now.wizard.answer(q.key, { kind: "option", index: place });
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
          busy={busy}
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
  const other = answer?.kind === "other";
  const lastKey = question.options.length + 1;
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
      {question.options.length === 0 ? (
        <label className="wz-text">
          <span className="wz-label">{TEXT.yourAnswer}</span>
          <textarea
            className="decision-note-text"
            rows={3}
            maxLength={ANSWER_LIMIT * 4}
            value={answer?.kind === "other" ? answer.text : ""}
            onChange={(event) => onAnswer({ kind: "other", text: event.target.value })}
          />
        </label>
      ) : (
        <div className="wz-options" role="radiogroup" aria-labelledby={titleId}>
          {question.options.map((option, index) => {
            const checked = answer?.kind === "option" && answer.index === index;
            return (
              <Button key={index} variant="plain" role="radio" aria-checked={checked} className="wz-option" data-checked={checked || undefined} onClick={() => onAnswer({ kind: "option", index })}>
                <kbd className="wz-key">{index + 1}</kbd>
                <span className="wz-mark" aria-hidden="true" />
                <span className="wz-option-text">{option}</span>
                {question.pick !== undefined && index === 0 && <span className="wz-tag">{TEXT.pick(agent)}</span>}
              </Button>
            );
          })}
          <div className="wz-option wz-else" data-checked={other || undefined}>
            <Button
              variant="plain"
              role="radio"
              aria-checked={other}
              className="wz-else-radio"
              onClick={(event) => {
                onAnswer({ kind: "other", text: answer?.kind === "other" ? answer.text : "" });
                event.currentTarget.parentElement?.querySelector("input")?.focus();
              }}
            >
              <kbd className="wz-key">{lastKey}</kbd>
              <span className="wz-mark" aria-hidden="true" />
              <span className="wz-else-label">{TEXT.something}</span>
            </Button>
            <input
              type="text"
              className="wz-else-input"
              aria-label={TEXT.somethingName}
              maxLength={ANSWER_LIMIT}
              value={answer?.kind === "other" ? answer.text : ""}
              onChange={(event) => onAnswer({ kind: "other", text: event.target.value })}
            />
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
          {question.pick !== undefined && (
            <Button variant="secondary" onClick={onSkip}>
              {TEXT.skip(agent)}
            </Button>
          )}
          <Button variant="primary" disabled={!canNext} onClick={onNext}>
            {last ? TEXT.review : TEXT.next}
            <kbd className="wz-key" aria-hidden="true">
              ↵
            </kbd>
          </Button>
        </div>
        <p className="wz-keys">
          {question.options.length > 0 && (
            <span>
              <kbd className="wz-key">1</kbd>
              {" to "}
              <kbd className="wz-key">{lastKey}</kbd> {TEXT.pickKeys}
            </span>
          )}
          <span>
            <kbd className="wz-key">↵</kbd> {TEXT.next2}
          </span>
          <span>
            <kbd className="wz-key">Esc</kbd> {TEXT.later2}
          </span>
          {question.options.length === 0 && (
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
  readonly buildNote: ReturnType<typeof answersNote> | undefined;
  readonly sendBackNote: ReturnType<typeof planNote> | undefined;
  readonly onBuild: () => void;
  readonly onSendBack: () => void;
  readonly onBack: () => void;
}

function ReviewScreen({ wizard, questions, agent, then, plan, busy, buildNote, sendBackNote, onBuild, onSendBack, onBack }: ReviewScreenProps) {
  const changed = questions.filter((q) => isChange(q, wizard.answers.get(q.key))).length;
  const asking = plan === undefined;
  const unanswered = questions.some((q) => answerText(q, wizard.answers.get(q.key) ?? defaultAnswer(q)) === undefined);
  const label = asking ? `Send to ${agent}` : then?.step === "Build" ? "Build with these" : "Go on with these";
  const over = (buildNote?.tooLong ?? false) ? (buildNote?.text.length ?? 0) - PLAN_NOTE_LIMIT : 0;
  return (
    <>
      <header className="wz-head">
        <p className="wz-count">{asking ? TEXT.yourAnswerOne : TEXT.yourAnswers(questions.length)}</p>
        {!asking && <p className="wz-source">{TEXT.tally(changed, questions.length - changed, agent)}</p>}
        <Button variant="quiet" size="sm" className="wz-later" onClick={wizard.later}>
          {TEXT.later}
          <kbd className="wz-key">Esc</kbd>
        </Button>
      </header>
      <ol className="wz-answers">
        {questions.map((q, index) => {
          const given = wizard.answers.get(q.key) ?? defaultAnswer(q);
          const text = answerText(q, given);
          return (
            <li key={q.key} className="wz-answer">
              <span className="wz-n">{index + 1}</span>
              <div className="wz-answer-body">
                <p className="wz-answer-title">{q.title}</p>
                <p className="wz-answer-text">
                  <strong>{text ?? TEXT.noAnswer}</strong>{" "}
                  {q.pick !== undefined && text !== undefined && <span className="wz-tag">{isChange(q, given) ? TEXT.changedTag : TEXT.pick(agent)}</span>}
                </p>
              </div>
              <Button variant="link" aria-label={TEXT.changeName(q.title)} onClick={() => wizard.show(index, true)}>
                {TEXT.change}
              </Button>
            </li>
          );
        })}
      </ol>
      {plan !== undefined && <RisksBox view={planView(plan, undefined)} agent={agent} />}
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
          {!asking && (
            <Button variant="link" className="wz-send-back" disabled={busy || (sendBackNote?.changes ?? 0) === 0 || (sendBackNote?.tooLong ?? false)} onClick={onSendBack}>
              {TEXT.sendBack(agent)}
            </Button>
          )}
        </div>
        <p className="wz-hint">{asking ? TEXT.sendHint(agent) : TEXT.buildHint(then?.agent, changed)}</p>
        {!asking && (sendBackNote?.changes ?? 0) > 0 && <p className="wz-hint">{TEXT.sendBackHint(agent)}</p>}
      </footer>
    </>
  );
}
