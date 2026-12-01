// The drawer's decision card and what follows an answer. Engine text (the question, its reason,
// the cloud summary, agent output, the note) is rendered as React text only.
import type { Decision, FlagKind, ItemRecord, Setup } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { StatusMark } from "../ui/status.js";
import { planFallback, planIsEmpty, previousPlan } from "../../shared/plan-summary.js";
import { DecisionChoices } from "./DecisionChoices.js";
import { nextRunLine, runLine, stepAgent } from "./describe.js";
import { FlagsBlock, FlagsLine } from "./FlagsBlock.js";
import { measuredRows } from "./measured-view.js";
import { NoChangeFacts } from "./NoChangeFacts.js";
import { Row } from "./ResultCard.js";
import { PlanCard, PlanFallback } from "./PlanSummary.js";
import { NothingChangedWords } from "./NothingChangedWords.js";
import { QuestionCard } from "./QuestionCard.js";
import { SaidLine } from "./SaidBlock.js";
import { SetupFailedFacts } from "./SetupFailedFacts.js";
import { type OutputState, StepPreview } from "./StepOutput.js";

const TEXT = {
  needsYou: "Needs you",
  measured: "Tokama measured",
  flags: "Flags",
  noQuestion: "This item waits for you, but the engine sent no question yet.",
  willBeSent: "Will be sent",
  notSentYet: "Nothing has been sent yet",
  makingChanges: (agent: string, run: string | undefined) => `${agent} is making your changes${run === undefined ? "" : ` · ${run}`}`,
  yourNote: (note: string) => `Your note: "${note}"`,
  answered: (agent: string, run: string | undefined) => `${agent} got your answer and goes on${run === undefined ? "" : ` · ${run}`}`,
  yourAnswer: (note: string) => `Your answer: "${note}"`,
  wrote: (step: string, agent: string | undefined) => `${step} · what ${agent ?? "the agent"} wrote`,
  attempt: (attempt: number) => `attempt ${attempt}`,
  seeDiff: "See the changed files in the Diff tab",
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
}

export function NeedsYou({ item, setup, decision, busy, output, full, changedFiles, onRead, onShowDiff, onShowChecks, onEditSetup, onShowChecksTab, onAddChecks, onShowFlag, selectedFlag, onChoose }: NeedsYouProps) {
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
  return (
    <section className={full ? "needs-you ex-decision" : "needs-you"} aria-label={TEXT.needsYou}>
      {decision?.kind === "agent_question" && decision.asks !== undefined ? (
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
              said={said}
              plan={plan}
              previous={previousPlan(step?.attempts, latest.attempt)}
              agent={agent}
              decision={decision}
              busy={busy}
              run={nextRunLine(step)}
              onRead={onRead && (() => onRead(decision.stepIndex))}
              onChoose={(choice, note) => onChoose(decision, choice, note)}
            />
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
                said !== undefined && <SaidLine said={said} agent={agent} />
              )}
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
              <DecisionChoices key={decision.id} decision={decision} busy={busy} agent={agent} run={nextRunLine(step)} onChoose={(choice, note) => onChoose(decision, choice, note)} />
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

/** What happened after a decision: the step running again with the note of Request changes. */
export function After({ item, setup }: { readonly item: ItemRecord; readonly setup: Setup | undefined }) {
  const step = item.steps.find((candidate) => candidate.state === "running" && (candidate.changesNote !== undefined || candidate.replyNote !== undefined));
  const note = step?.changesNote ?? step?.replyNote;
  if (step === undefined || note === undefined) return null;
  const agent = stepAgent(step, setup?.agents ?? []).name;
  const line = step.changesNote === undefined ? TEXT.answered(agent, runLine(step)) : TEXT.makingChanges(agent, runLine(step));
  return (
    <section className="after" data-tone="live" aria-label={line}>
      <StatusMark status="running" />
      <div className="after-body">
        <p className="after-head">{line}</p>
        <p className="after-text">{step.changesNote === undefined ? TEXT.yourAnswer(note) : TEXT.yourNote(note)}</p>
      </div>
    </section>
  );
}
