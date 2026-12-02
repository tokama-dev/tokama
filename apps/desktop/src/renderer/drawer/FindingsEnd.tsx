// The end of a findings item, on the waiting card and on the result card: the next step in a box
// under the cause, the follow-ups the engineer asked with their answers, the evidence (what a
// follow-up added is marked "new"), and the reply box that asks a follow-up. The words are the
// agent's and the engineer's own and are rendered as React text only.
import type { ItemRecord } from "@tokama/core";
import { useEffect, useId, useRef, useState } from "react";
import { type ItemRead, spreadOf } from "../../shared/item-reads.js";
import { checksWithAdded, evidenceChecksLine, type FindingsView, mergeEvidence } from "../../shared/said-summary.js";
import { Button } from "../ui/Button.js";
import { Inline } from "../ui/Markdown.js";
import { MAX_NOTE_CHARS } from "./DecisionChoices.js";
import { NoteRows } from "./SaidNotes.js";

const TEXT = {
  next: "Next step",
  noNext: "No next step given.",
  followUps: (count: number) => `Follow-ups · ${count}`,
  asked: "You asked",
  answered: (agent: string, session: "same" | "new") => `${agent} answered · ${session === "same" ? "same session" : "new session"}`,
  working: (agent: string) => `${agent} is answering…`,
  evidence: "Evidence",
  newTag: "new",
  newEvidence: "From your follow-ups",
  more: (count: number) => `+${count} more in the write-up`,
  fromRepos: (found: number, read: number, atLeast: boolean) => `from ${atLeast ? "at least " : ""}${found} of the ${read} repos read`,
  quiet: (repo: string) => `${repo}: read, no evidence from it.`,
  label: (agent: string) => `Your follow-up to ${agent}`,
  hint: "Type in your own words. Nothing runs until you send.",
  sameSession: (step: string) => `${step} answers, in the same session · read-only`,
  newSession: (step: string, agent: string) => `${step} answers in a new session. ${agent} gets the findings and your question.`,
  send: (agent: string) => `Send to ${agent}`,
  cancel: "Cancel",
} as const;

const mac = (): boolean => typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

/** The next step in a box, large, right under the cause; grey words when the agent gave none. */
export function NextStepBox({ next }: { readonly next: string | undefined }) {
  return (
    <div className="fe-next">
      <p className="fe-next-label">
        <span aria-hidden="true">→ </span>
        {TEXT.next}
      </p>
      {next === undefined ? (
        <p className="fe-next-text" data-none>
          {TEXT.noNext}
        </p>
      ) : (
        <p className="fe-next-text">
          <Inline text={next} />
        </p>
      )}
    </div>
  );
}

/** "Follow-ups · N": each question with its answer's headline; an answer that adds evidence says "new". */
export function FollowUpsBlock({ followUps, agent }: { readonly followUps: NonNullable<ItemRecord["followUps"]>; readonly agent: string }) {
  if (followUps.length === 0) return null;
  return (
    <section className="fe-part" aria-label={TEXT.followUps(followUps.length)}>
      <h4 className="fe-label">{TEXT.followUps(followUps.length)}</h4>
      <ul className="fe-qa">
        {followUps.map((followUp, index) => (
          <li key={index}>
            <p className="fe-who">{TEXT.asked}</p>
            <p className="fe-words">{followUp.question}</p>
            <p className="fe-who">
              {followUp.answer === undefined ? TEXT.working(agent) : TEXT.answered(agent, followUp.session)}
              {followUp.newEvidence.length > 0 && <span className="fe-new">{TEXT.newTag}</span>}
            </p>
            {followUp.answer !== undefined && (
              <p className="fe-words">
                <Inline text={followUp.answer} />
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The evidence of the findings, then what the follow-ups added, marked "new". */
export function EvidenceBlock({ view, followUps, reads }: { readonly view: FindingsView; readonly followUps: NonNullable<ItemRecord["followUps"]>; readonly reads?: readonly ItemRead[] | undefined }) {
  const labelId = useId();
  const { added, replaced } = mergeEvidence(view.evidence, followUps.flatMap((followUp) => followUp.newEvidence));
  if (view.evidence.length === 0 && added.length === 0) return null;
  const checks = evidenceChecksLine(checksWithAdded(view.checks, added, view.evidence.filter((_, index) => replaced.has(index))));
  const spread = reads === undefined ? undefined : spreadOf(view.evidence.map((row) => row.where), reads, view.more);
  const kept = view.evidence.filter((_, index) => !replaced.has(index));
  return (
    <section className="fe-part" aria-labelledby={labelId}>
      <h4 className="fe-label sn-label" id={labelId}>
        <span>{`${TEXT.evidence} · ${view.count + added.length - replaced.size}`}</span>
        {checks !== undefined && <span className="sn-label-note sn-checks">{checks}</span>}
        {spread !== undefined && <span className="sn-label-note sn-label-end">{TEXT.fromRepos(spread.found, reads?.length ?? 0, view.more > 0)}</span>}
      </h4>
      <NoteRows rows={kept} placed={spread?.placed.filter((_, index) => !replaced.has(index))} />
      {spread?.quiet.map((name) => (
        <p key={name} className="sn-more">
          {TEXT.quiet(name)}
        </p>
      ))}
      {view.more > 0 && <p className="sn-more">{TEXT.more(view.more)}</p>}
      {added.length > 0 && (
        <>
          <p className="fe-who">
            {TEXT.newEvidence}
            <span className="fe-new">{TEXT.newTag}</span>
          </p>
          <NoteRows rows={added} />
        </>
      )}
    </section>
  );
}

/** The next step, the follow-ups and the evidence of a findings item, in the order the cards show them. */
export function FindingsBody({ item, view, agent, reads }: { readonly item: Pick<ItemRecord, "followUps">; readonly view: FindingsView | undefined; readonly agent: string; readonly reads?: readonly ItemRead[] | undefined }) {
  const followUps = item.followUps ?? [];
  return (
    <>
      <NextStepBox next={view?.next} />
      <FollowUpsBlock followUps={followUps} agent={agent} />
      {view !== undefined && <EvidenceBlock view={view} followUps={followUps} reads={reads} />}
    </>
  );
}

export interface FollowUpFormProps {
  readonly step: string;
  readonly agent: string;
  /** Whether the follow-up goes into the findings' session, or a new one that is given the findings and the question. */
  readonly session: "same" | "new";
  readonly busy: boolean;
  readonly onSend: (question: string) => void;
  readonly onCancel: () => void;
}

/** The reply box of "Ask a follow-up…": nothing runs until Send; Cancel brings the buttons back. */
export function FollowUpForm({ step, agent, session, busy, onSend, onCancel }: FollowUpFormProps) {
  const [question, setQuestion] = useState("");
  const boxId = useId();
  const hintId = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => box.current?.focus(), []);
  const empty = question.trim() === "";
  const send = () => {
    if (!empty && !busy) onSend(question.trim());
  };
  return (
    <form
      className="decision-note fe-reply"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <label htmlFor={boxId}>{TEXT.label(agent)}</label>
      <textarea
        id={boxId}
        ref={box}
        className="decision-note-text"
        rows={3}
        maxLength={MAX_NOTE_CHARS}
        value={question}
        aria-describedby={hintId}
        onChange={(event) => setQuestion(event.target.value)}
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
      <p className="question-then muted">{session === "same" ? TEXT.sameSession(step) : TEXT.newSession(step, agent)}</p>
      <div className="choices">
        <Button variant="primary" type="submit" disabled={busy || empty} aria-label={TEXT.send(agent)}>
          {TEXT.send(agent)}
          <span className="mono fe-keys" aria-hidden="true">
            {mac() ? "⌘↵" : "Ctrl+↵"}
          </span>
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          {TEXT.cancel}
        </Button>
      </div>
    </form>
  );
}
