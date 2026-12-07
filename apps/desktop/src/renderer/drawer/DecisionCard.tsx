// The drawer's decision card and what follows an answer. Engine text (the question, its reason,
// the cloud summary, agent output, the note) is rendered as React text only.
import type { Decision, FlagKind, ItemRecord, Setup, StepRecord } from "@tokama/core";
import { useState } from "react";
import { saidOf } from "../../shared/item-said.js";
import { leadingFindings } from "../../shared/said-summary.js";
import { Button } from "../ui/Button.js";
import { StatusMark } from "../ui/status.js";
import { planFallback, planIsEmpty, planView, previousPlan } from "../../shared/plan-summary.js";
import { AnswerButton } from "../ui/AnswerButton.js";
import { openQuestions, questionKey, waitingPlan } from "./answer-view.js";
import { DecisionChoices } from "./DecisionChoices.js";
import { nextRunLine, runLine, stepAgent } from "./describe.js";
import { FindingsBody, FollowUpForm } from "./FindingsEnd.js";
import { FlagsBlock, FlagsLine } from "./FlagsBlock.js";
import { measuredRows } from "./measured-view.js";
import { NoChangeFacts } from "./NoChangeFacts.js";
import { NotesBlock } from "./NotesBlock.js";
import { Row } from "./ResultCard.js";
import { notesView } from "./result-view.js";
import { PlanCard, PlanFallback, RisksBox } from "./PlanSummary.js";
import { NothingChangedWords } from "./NothingChangedWords.js";
import { PlanChangeForm, usePlanChangesContext } from "./plan-changes.js";
import { QuestionCard } from "./QuestionCard.js";
import { SaidLine } from "./SaidBlock.js";
import { SetupFailedFacts } from "./SetupFailedFacts.js";
import { type OutputState, StepPreview } from "./StepOutput.js";

const TEXT = {
  needsYou: "Needs you",
  measured: "Tokama measured",
  flags: "Flags",
  noQuestion: "This item waits for you, but the engine sent no question yet.",
  reviewAnswers: "Review answers",
  answersGo: (count: number) => `${count} ${count === 1 ? "answer" : "answers"} you changed ${count === 1 ? "goes" : "go"} with Approve.`,
  willBeSent: "Will be sent",
  notSentYet: "Nothing has been sent yet",
  makingChanges: (agent: string, run: string | undefined) => `${agent} is making your changes${run === undefined ? "" : ` · ${run}`}`,
  yourNote: (note: string) => `Your note: "${note}"`,
  answered: (agent: string, run: string | undefined) => `${agent} got your answer and goes on${run === undefined ? "" : ` · ${run}`}`,
  yourAnswer: (note: string) => `Your answer: "${note}"`,
  followUpRuns: (agent: string, run: string | undefined) => `${agent} answers your follow-up${run === undefined ? "" : ` · ${run}`}`,
  yourQuestion: (note: string) => `Your question: "${note}"`,
  wrote: (step: string, agent: string | undefined) => `${step} · what ${agent ?? "the agent"} wrote`,
  attempt: (attempt: number) => `attempt ${attempt}`,
  seeDiff: "See the changed files in the Diff tab",
  theAgent: "The agent",
  theStep: "The step",
  readReport: "Read the full report →",
  plannerNotKept: "Planner: your note not kept",
  plannerSilent: "Planner did not answer your note",
} as const;

interface NeedsYouProps {
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  readonly decision: Decision | undefined;
  readonly busy: boolean;
  /** What the step's agent wrote, for a step you approve; the full view shows it on the Output tab instead. */
  readonly output: OutputState | undefined;
  /** The full view: the decision as a bar pinned at the top, its buttons beside the question. */
  readonly full: boolean;
  /** The step changed files: the card links to the Diff tab. */
  readonly changedFiles: boolean;
  /** Show full plan: the reader on this step's document; undefined hides the link. */
  readonly onRead: ((stepIndex: number) => void) | undefined;
  readonly onShowDiff: () => void;
  /** A failed setup's "See the whole output": the Checks tab. Undefined hides the link. */
  readonly onShowChecks?: (() => void) | undefined;
  /** A failed setup's "Edit the setup command…": Edit repo on the item's repo. Undefined hides the link. */
  readonly onEditSetup?: (() => void) | undefined;
  /** "check commands" of the measured checks: the Checks tab. */
  readonly onShowChecksTab: () => void;
  /** "Add checks in Settings › Repos": Edit repo on the item's repo. Undefined hides the link. */
  readonly onAddChecks?: (() => void) | undefined;
  /** A flag: the Diff tab cut to its files and lines. */
  /** A flag: the Diff tab cut to it; `toggle` is set where the picked flag shows as pressed, so picking it again ends the cut. */
  readonly onShowFlag: (flag: FlagKind, toggle?: boolean) => void;
  /** The flag the Diff tab is cut to. */
  readonly selectedFlag?: FlagKind | undefined;
  readonly onChoose: (decision: Decision, choice: string, note?: string) => void;
  /** The full view's "Answer N →": brings the questions into view. Undefined hides the button. */
  readonly onAnswer?: (() => void) | undefined;
  /** How many of the open questions the wizard has an answer for: "Answer N →" counts the rest. */
  readonly answered?: number | undefined;
  /** The answers you changed in the wizard: Approve sends them as its note. */
  readonly approving?: { readonly text: string; readonly changes: number } | undefined;
  /** Opens the wizard's last screen, where the answers can be read again. */
  readonly onReview?: (() => void) | undefined;
}

export function NeedsYou({ item, setup, decision, busy, output, full, changedFiles, onRead, onShowDiff, onShowChecks, onEditSetup, onShowChecksTab, onAddChecks, onShowFlag, selectedFlag, onChoose, onAnswer, answered = 0, approving, onReview }: NeedsYouProps) {
  const step = decision === undefined ? undefined : item.steps[decision.stepIndex];
  const agent = step?.agentId === undefined ? undefined : stepAgent(step, setup?.agents ?? []).name;
  // What the agent says of the work you are asked to approve: the latest attempt's headline, never an earlier attempt's.
  const latest = decision?.kind === "plan_approval" ? step?.attempts?.at(-1) : undefined;
  const said = latest?.said;
  // A plan that wrote its choices, reach and risks leads with them; one that wrote none keeps today's card and says so.
  const asking = decision?.proposes === "no_change" ? undefined : said;
  // The full view pins a bar of the question and its buttons: the summary is on its Output tab and in the reader.
  const plan = !full && asking?.plan !== undefined && !planIsEmpty(asking.plan) ? asking.plan : undefined;
  const fallback = asking === undefined ? undefined : planFallback(asking);
  const notes = notesView(item, setup);
  // A plan approval shows the plan's own lines; the commit approval (a change to review) shows those of the agents that edited and reviewed.
  const planNotesOf = decision?.kind === "plan_approval" && decision.hasDiff !== true ? notesView(item, setup, "plan", step?.name) : undefined;
  const planNotes = full ? undefined : planNotesOf;
  // The full view keeps its bar small: one line when the planner said a note was not kept or wrote no answer, never the block.
  const planLines = planNotesOf?.flatMap((one) => one.lines) ?? [];
  // The full view's bar: a plan that wrote its lines leads on the Output tab with its headline, so the bar neither repeats the
  // headline nor lists the risks: they sit in a box beside Approve.
  const barPlan = full ? waitingPlan(item) : undefined;
  const questions = full && barPlan !== undefined && onAnswer !== undefined ? Math.max(openQuestions(item) - answered, 0) : 0;
  // Approve goes with the answers you changed in the wizard, and says so.
  const approveWith = barPlan !== undefined && approving !== undefined && approving.changes > 0 ? approving : undefined;
  // The choices changed in the document (the Output tab) are sent from this bar.
  const changes = usePlanChangesContext();
  const planWarning = !full ? undefined : planLines.some((line) => line.word === "not kept") ? ({ status: "warning", text: TEXT.plannerNotKept } as const) : planLines.some((line) => line.word === "did not answer") ? ({ status: "pending", text: TEXT.plannerSilent } as const) : undefined;
  return (
    <section className={full ? "needs-you ex-decision" : "needs-you"} aria-label={TEXT.needsYou}>
      {decision?.kind === "findings_ready" ? (
        <FindingsDecision key={decision.id} item={item} decision={decision} step={step} agent={agent} busy={busy} onRead={onRead && (() => onRead(decision.stepIndex))} onChoose={(choice, note) => onChoose(decision, choice, note)} />
      ) : decision?.kind === "agent_question" && decision.asks !== undefined ? (
        <QuestionCard key={decision.id} decision={decision} step={step} agent={agent} busy={busy} onRead={onRead && (() => onRead(decision.stepIndex))} onChoose={(choice, note) => onChoose(decision, choice, note)} />
      ) : decision?.kind === "nothing_changed" ? (
        <QuestionCard key={decision.id} decision={decision} step={step} agent={agent} busy={busy} onRead={onRead && (() => onRead(decision.stepIndex))} onChoose={(choice, note) => onChoose(decision, choice, note)}>
          <NothingChangedWords attempt={step?.attempts?.findLast((attempt) => attempt.result === "no_change")} agent={agent} />
        </QuestionCard>
      ) : decision ? (
        <>
          <p className="needs-you-question">
            <StatusMark status="needs_you" />
            {decision.question}
          </p>
          {decision.setupFailed !== undefined && <SetupFailedFacts failed={decision.setupFailed} onSeeOutput={onShowChecks} onEdit={onEditSetup} />}
          {decision.why !== undefined && <p className="needs-you-why">{decision.why}</p>}
          {planWarning !== undefined && (
            <p className="needs-you-why">
              <StatusMark status={planWarning.status} /> {planWarning.text}
            </p>
          )}
          {decision.summaryText !== undefined && (
            <div className="cloud-summary">
              <p className="cloud-summary-label">
                <span>{TEXT.willBeSent}</span>
                <span className="muted">{TEXT.notSentYet}</span>
              </p>
              {/* Focusable, so a long summary can be scrolled with the keyboard. */}
              <pre className="cloud-summary-text mono" tabIndex={0} aria-label={TEXT.willBeSent}>
                {decision.summaryText}
              </pre>
            </div>
          )}
          {plan !== undefined && said !== undefined && latest !== undefined ? (
            <PlanCard
              key={decision.id}
              {...(changes !== undefined && { changes })}
              said={said}
              plan={plan}
              previous={previousPlan(step?.attempts, latest.attempt)}
              agent={agent}
              decision={decision}
              busy={busy}
              afterNote={latest.why === "your_note"}
              run={nextRunLine(step)}
              onRead={onRead && (() => onRead(decision.stepIndex))}
              onChoose={(choice, note) => onChoose(decision, choice, note)}
            >
              {planNotes !== undefined && <NotesBlock notes={planNotes} />}
            </PlanCard>
          ) : (
            <>
              {decision.hasDiff === true && decision.kind === "plan_approval" && decision.proposes !== "no_change" && !full ? (
                <div className="measure">
                  {said !== undefined && (
                    <div className="measure-side">
                      <SaidLine said={said} agent={agent} />
                    </div>
                  )}
                  <div className="measure-side">
                    <h3 className="rc-label">{TEXT.measured}</h3>
                    <dl className="rc-facts" aria-label={TEXT.measured}>
                      {measuredRows(item, decision, setup).map((row) => (
                        <Row key={row.key} row={row} onShowChecks={onShowChecksTab} onAddChecks={onAddChecks} />
                      ))}
                    </dl>
                  </div>
                </div>
              ) : (
                said !== undefined && barPlan === undefined && <SaidLine said={said} agent={agent} />
              )}
              {notes !== undefined && decision.hasDiff === true && decision.kind === "plan_approval" && decision.proposes !== "no_change" && <NotesBlock notes={notes} />}
              {planNotes !== undefined && <NotesBlock notes={planNotes} />}
              {fallback !== undefined && <PlanFallback kind={fallback} agent={agent} />}
                  {output !== undefined && step !== undefined && (
                <div className="step-output">
                  <p className="step-output-label">
                    <span>{TEXT.wrote(step.name, agent)}</span>
                    {output.kind === "loaded" && <span className="muted mono">{TEXT.attempt(output.output.attempt)}</span>}
                    {changedFiles && (
                      <Button variant="link" onClick={onShowDiff}>
                        {TEXT.seeDiff}
                      </Button>
                    )}
                  </p>
                  <StepPreview state={output} label={TEXT.wrote(step.name, agent)} isPlan={step.name.toLowerCase() === "plan"} onShowFull={onRead && (() => onRead(decision.stepIndex))} />
                </div>
              )}
              <NoChangeFacts item={item} decision={decision} />
              {decision.hasDiff === true &&
                decision.kind === "plan_approval" &&
                decision.proposes !== "no_change" &&
                (full ? <FlagsLine change={item.change} label={TEXT.flags} onSelect={onShowFlag} /> : <FlagsBlock change={item.change} selected={selectedFlag} onSelect={(kind) => onShowFlag(kind, true)} />)}
              {barPlan !== undefined && changes?.changing === true ? (
                <PlanChangeForm key={decision.id} changes={changes} agent={agent ?? "The agent"} decision={decision} busy={busy} run={nextRunLine(step)} context={item.title} onChoose={(choice, note) => onChoose(decision, choice, note)} />
              ) : (
                <DecisionChoices
                  key={decision.id}
                  decision={decision}
                  busy={busy}
                  agent={agent}
                  run={nextRunLine(step)}
                  primary={questions === 0}
                  lead={questions > 0 && onAnswer !== undefined ? <AnswerButton count={questions} pulseKey={questionKey(item)} onClick={onAnswer} /> : undefined}
                  risks={barPlan === undefined ? undefined : <RisksBox view={planView(barPlan, undefined)} agent={agent} />}
                  {...(barPlan !== undefined && changes !== undefined && { onRequestChanges: changes.openForm })}
                  onChoose={(choice, note) => onChoose(decision, choice, choice === "approve" && note === undefined ? approveWith?.text : note)}
                />
              )}
              {approveWith !== undefined && !changes?.changing && (
                <p className="needs-you-why" role="status">
                  {TEXT.answersGo(approveWith.changes)}
                  {onReview !== undefined && (
                    <>
                      {" "}
                      <Button variant="link" onClick={onReview}>
                        {TEXT.reviewAnswers}
                      </Button>
                    </>
                  )}
                </p>
              )}
            </>
          )}
        </>
      ) : (
        <p className="needs-you-question">
          <StatusMark status="needs_you" />
          {TEXT.noQuestion}
        </p>
      )}
    </section>
  );
}

/**
 * "Done with these findings?": the cause, the next step in a box under it, the follow-ups so far
 * and the evidence. Done is the filled button; Ask a follow-up… opens the reply box in place of the
 * buttons; Stop is never done.
 */
export function FindingsDecision({
  item,
  decision,
  step,
  agent,
  busy,
  onRead,
  onChoose,
  compact = false,
  primary = true,
}: {
  readonly item: ItemRecord;
  readonly decision: Decision;
  readonly step: StepRecord | undefined;
  readonly agent: string | undefined;
  readonly busy: boolean;
  readonly onRead: (() => void) | undefined;
  readonly onChoose: (choice: string, note?: string) => void;
  /** On the Needs you page, where the row already asks the question. */
  readonly compact?: boolean;
  /** Done is the filled button; false draws it outlined, so one question among several holds the only filled button. */
  readonly primary?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const found = saidOf(item);
  const who = agent ?? TEXT.theAgent;
  const asked = decision.choices.find((choice) => choice.id === "reply");
  return (
    <div className="findings-decision">
      {!compact && (
        <p className="needs-you-question">
          <StatusMark status="needs_you" />
          {decision.question}
        </p>
      )}
      {found !== undefined && <SaidLine said={found.said} agent={agent} />}
      <FindingsBody item={item} view={leadingFindings(found?.said)} agent={who} reads={item.reads} />
      {asking && asked !== undefined ? (
        <FollowUpForm step={step?.name ?? TEXT.theStep} agent={who} session={decision.session ?? "new"} busy={busy} onSend={(question) => onChoose("reply", question)} onCancel={() => setAsking(false)} />
      ) : (
        <div className="choices">
          {decision.choices.map((choice) => (
            <Button
              key={choice.id}
              variant={choice.id === "findings_done" ? (primary ? "primary" : "secondary") : choice.id === "stop" ? "danger" : "secondary"}
              disabled={busy}
              onClick={() => (choice.id === "reply" ? setAsking(true) : onChoose(choice.id))}
            >
              {choice.label}
            </Button>
          ))}
          {onRead !== undefined && (
            <Button variant="link" onClick={onRead}>
              {TEXT.readReport}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** What happened after a decision: the step running again with the note of Request changes. */
export function After({ item, setup }: { readonly item: ItemRecord; readonly setup: Setup | undefined }) {
  const step = item.steps.find((candidate) => candidate.state === "running" && (candidate.changesNote !== undefined || candidate.replyNote !== undefined));
  const note = step?.changesNote ?? step?.replyNote;
  if (step === undefined || note === undefined) return null;
  const agent = stepAgent(step, setup?.agents ?? []).name;
  const followUp = step.changesNote === undefined && step.attempts?.at(-1)?.reply?.followUp === true;
  const line = followUp ? TEXT.followUpRuns(agent, runLine(step)) : step.changesNote === undefined ? TEXT.answered(agent, runLine(step)) : TEXT.makingChanges(agent, runLine(step));
  return (
    <section className="after" data-tone="live" aria-label={line}>
      <StatusMark status="running" />
      <div className="after-body">
        <p className="after-head">{line}</p>
        <p className="after-text">{followUp ? TEXT.yourQuestion(note) : step.changesNote === undefined ? TEXT.yourAnswer(note) : TEXT.yourNote(note)}</p>
      </div>
    </section>
  );
}
