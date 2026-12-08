// The card of an agent that asks a question before it goes on: the question, the answers it
// suggests, a reply box and two answers, Send and End without answering. A suggestion only fills
// the box; nothing runs until Send. There is no Approve: a question is not a result. Engine text
// (the question, the suggestions) is rendered as React text only.
import type { Decision, StepRecord } from "@tokama/core";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { AnswerButton } from "../ui/AnswerButton.js";
import { Button } from "../ui/Button.js";
import { StatusMark } from "../ui/status.js";
import { MAX_NOTE_CHARS } from "./DecisionChoices.js";
import { questionView, withSuggestion } from "./question-view.js";

/** The engine's choice ids for the reply, and for ending the item without one. */
const REPLY_ID = "reply";
const STOP_ID = "stop";

const TEXT = {
  suggested: (count: number) => `Suggested answers · ${count}`,
  hint: "Type in your own words. A suggestion only fills the box; nothing runs until you send.",
  readReply: (agent: string) => `Read ${agent}’s full reply →`,
} as const;

export interface QuestionCardProps {
  readonly decision: Decision;
  readonly step: StepRecord | undefined;
  readonly agent: string | undefined;
  readonly busy: boolean;
  /** Opens the agent's full reply (the reader on this step); undefined hides the link. */
  readonly onRead: (() => void) | undefined;
  readonly onChoose: (choiceId: string, note?: string) => void;
  /** On the Needs you page, where the row already says who asks and what: the suggestions, the reply box and the answers only. */
  readonly compact?: boolean;
  /** Send is the filled button; false draws it outlined, so one question among several holds the only filled button. Default true. */
  readonly primary?: boolean;
  /** What goes between the question and the reply box: for an attempt that changed nothing, the agent's own words. */
  readonly children?: ReactNode;
  /** "Answer 1 →" on a card that is not the place to answer: opens the full view, where the reply box takes focus. Without it there is no such button. */
  readonly onAnswer?: (() => void) | undefined;
  /** Names the item in the accessible name of "Answer 1 →", and keeps its pulse to the question's first arrival. */
  readonly context?: { readonly title: string; readonly pulseKey: string } | undefined;
}

export function QuestionCard({ decision, step, agent, busy, onRead, onChoose, compact = false, primary = true, children, onAnswer, context }: QuestionCardProps) {
  const view = questionView(decision, step, agent);
  const [reply, setReply] = useState("");
  // Typed by the engineer: a suggestion is then added to the text instead of replacing it.
  const [typed, setTyped] = useState(false);
  const boxId = useId();
  const hintId = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  // The card of the next question starts with an empty box.
  useEffect(() => {
    setReply("");
    setTyped(false);
  }, [decision.id]);
  if (view === undefined) return null;
  const who = agent ?? "the agent";
  const canReply = decision.choices.some((choice) => choice.id === REPLY_ID);
  const canEnd = decision.choices.some((choice) => choice.id === STOP_ID);
  const empty = reply.trim() === "";
  const send = () => {
    if (!empty && !busy) onChoose(REPLY_ID, reply.trim());
  };
  return (
    <div className="question-card">
      {!compact && (
        <p className="needs-you-question">
          <StatusMark status="needs_you" />
          {view.title}
        </p>
      )}
      {view.count !== undefined && (
        <p className="question-count" role="status">
          <strong>{view.count}</strong>
          <span className="muted"> · {view.countNote}</span>
        </p>
      )}
      {!compact && view.questions.length === 1 && <p className="question-text">{view.questions[0]}</p>}
      {!compact && view.questions.length > 1 && (
        <ol className="question-text">
          {view.questions.map((question, at) => (
            <li key={at}>{question}</li>
          ))}
        </ol>
      )}
      {view.moreQuestions !== undefined && <p className="muted">{view.moreQuestions}</p>}
      {children}
      {onAnswer !== undefined && (
        <div className="choices">
          <AnswerButton count={Math.max(1, view.questions.length)} {...(context !== undefined && { context: context.title, pulseKey: context.pulseKey })} onClick={onAnswer} />
        </div>
      )}
      {view.options.length > 0 && (
        <div className="question-options" role="group" aria-label={TEXT.suggested(view.options.length)}>
          <p className="rc-label">{TEXT.suggested(view.options.length)}</p>
          <ul>
            {view.options.map((option) => (
              <li key={option}>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setReply(withSuggestion(reply, typed, option));
                    box.current?.focus();
                  }}
                >
                  {option}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {canReply && (
        <form
          className="decision-note"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <label htmlFor={boxId}>{view.replyLabel}</label>
          <textarea
            id={boxId}
            ref={box}
            className="decision-note-text"
            rows={3}
            maxLength={MAX_NOTE_CHARS}
            value={reply}
            aria-describedby={hintId}
            onChange={(event) => {
              setReply(event.target.value);
              setTyped(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                send();
              }
            }}
          />
          <span id={hintId} className="decision-note-hint">
            {TEXT.hint}
          </span>
          <p className="question-then muted">{view.then}</p>
          <p className="question-then muted">{view.attempts}</p>
          <div className="choices">
            <Button variant={primary && onAnswer === undefined ? "primary" : "secondary"} type="submit" disabled={busy || empty} aria-label={view.send}>
              {view.send}
            </Button>
            {canEnd && (
              <Button variant="secondary" disabled={busy} onClick={() => onChoose(STOP_ID)}>
                {view.end}
              </Button>
            )}
            {onRead !== undefined && (
              <Button variant="link" onClick={onRead}>
                {TEXT.readReply(who)}
              </Button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
