// The Output tab: what each agent step wrote in its latest ended attempt, one folded line per step,
// in step order, with one line of what it says under the closed line. Opening a step shows its
// output as a document: in the full view at a readable line length, with its headings as an outline
// and the agent that wrote it beside it. The text is shown with StepOutput (React text only); the
// outline holds the headings' own words as text.
import type { ItemRecord, OutputSummary, Said, Setup, StepRecord } from "@tokama/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { leadingPlan, planView, previousPlan } from "../../shared/plan-summary.js";
import { pointCount, reviewView, verdictOf } from "../../shared/said-summary.js";
import { waitingPlan } from "./answer-view.js";
import { usePlanChangesContext } from "./plan-changes.js";
import { FullPlan, PlanHeadline, PlanParts } from "./PlanSummary.js";
import { ReviewSummary } from "./SaidNotes.js";
import { AgentLabel } from "../agent/AgentLabel.js";
import { agentInfo } from "../agent/agent-info.js";
import type { AgentTarget } from "../settings/describe.js";
import { bytesText, spokenSize, stepFacts } from "./attempt-view.js";
import { trackOf } from "./progress-view.js";
import { type OutputState, StepOutput, useStepOutput } from "./StepOutput.js";
import { useNow } from "../useNow.js";
import { AgentName } from "../ui/agent.js";
import type { Mark } from "../ui/status.js";
import { blocksOf, Inline } from "../ui/Markdown.js";
import { Button } from "../ui/Button.js";
import { Placeholder } from "../ui/EmptyState.js";
import { CopyButton, toClipboard } from "../ui/CopyButton.js";
import { Section, SectionList, useOpenSections } from "../ui/Section.js";

const TEXT = {
  none: "No step has written an output yet.",
  head: (step: string) => `${step} step · output`,
  meta: (attempt: number, size: string) => `attempt ${attempt} · ${size}`,
  about: "About this output",
  outline: "On this page",
  writtenBy: "Written by",
  approve: "approve",
  changes: "changes",
  mustFix: (count: number) => `${count} must-fix`,
  fullPlan: "Full plan",
} as const;

/** The summary's parts, in the outline: the class of each part and the words that name it. */
const SUMMARY_PARTS = [
  ["plan-choices", "Choices made for you"],
  ["plan-reach", "Reach"],
  ["plan-risks", "Risks you accept"],
] as const;

/** The latest attempt of an agent's step that has ended, the one with an output to show. */
export function shownAttempt(step: Pick<StepRecord, "agentId" | "attempts">): number | undefined {
  if (step.agentId === undefined) return undefined;
  return step.attempts?.filter((attempt) => attempt.result !== undefined).at(-1)?.attempt;
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** "512 B", "1.9 KB": the output's size in UTF-8. */
export const sizeOf = (text: string): string => bytesText(bytesOf(text));

/**
 * What an output says in one line: the headline its agent wrote ("said"), else "approve",
 * "changes · 2 must-fix · src/x.ts:12", or its first line; undefined when it says nothing.
 */
export function summaryLine(summary: OutputSummary | undefined, said?: Said): string | undefined {
  if (said !== undefined) return said.headline;
  switch (summary?.kind) {
    case "verdict": {
      if (summary.verdict === "approve") return TEXT.approve;
      const count = summary.mustFix.length + summary.more;
      const ref = summary.mustFix.find((item) => item.ref !== undefined)?.ref;
      return [TEXT.changes, ...(count > 0 ? [TEXT.mustFix(count)] : []), ...(ref === undefined ? [] : [ref])].join(" · ");
    }
    case "lines":
      return summary.lines[0];
    default:
      return undefined;
  }
}

export interface OutputTabProps {
  readonly bridge: TokamaBridge;
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  /** The full view: outlines and agents beside the outputs. */
  readonly full: boolean;
  readonly onOpenAgent?: ((agent: AgentTarget) => void) | undefined;
  /** Opens this step's output and scrolls to it, again for each new `seq`: a stopped step's "See the notes". */
  readonly focus?: { readonly stepIndex: number; readonly seq: number } | undefined;
}

const stepKey = (index: number) => `s:${index}`;

export function OutputTab({ bridge, item, setup, full, onOpenAgent, focus }: OutputTabProps) {
  const shown = item.steps.flatMap((step, index) => {
    const attempt = shownAttempt(step);
    return attempt === undefined ? [] : [{ index, attempt }];
  });
  // A step that waits for its plan to be approved opens by itself: the output is what you decide on.
  const waiting = item.state === "needs_you" && item.decision?.kind === "plan_approval" ? item.decision.stepIndex : undefined;
  const { open, update } = useOpenSections(
    `${item.id}:Output`,
    shown.filter(({ index }) => index === waiting || index === focus?.stepIndex).map(({ index }) => stepKey(index)),
  );
  // Each new question opens its step, also when the engineer closed it for an earlier question.
  const approvalId = waiting === undefined ? undefined : item.decision?.id;
  const seenApproval = useRef(approvalId);
  useEffect(() => {
    // The question already there when the tab opens is the defaults' business: a visit does not undo a close.
    if (seenApproval.current === approvalId) return;
    seenApproval.current = approvalId;
    if (approvalId !== undefined && waiting !== undefined) update((keys) => keys.add(stepKey(waiting)));
    // Only a new question acts; `update` is new on every render.
  }, [approvalId]);
  const asked = focus?.seq;
  const askedStep = focus?.stepIndex;
  useEffect(() => {
    if (asked !== undefined && askedStep !== undefined) update((keys) => keys.add(stepKey(askedStep)));
    // Only a new ask acts; `update` is new on every render.
  }, [asked, askedStep]);
  if (shown.length === 0) return <Placeholder>{TEXT.none}</Placeholder>;
  const track = trackOf(item, setup?.agents ?? []).steps;
  return (
    <div className="ot" data-full={full ? "true" : undefined}>
      <SectionList>
        {shown.map(({ index, attempt }) => (
          <OutputStep
            key={`${index} ${attempt}`}
            bridge={bridge}
            item={item}
            setup={setup}
            index={index}
            attempt={attempt}
            mark={track[index]!.mark}
            full={full}
            onOpenAgent={onOpenAgent}
            focus={focus}
            open={open.has(stepKey(index))}
            onToggle={() =>
              update((keys) => {
                if (!keys.delete(stepKey(index))) keys.add(stepKey(index));
              })
            }
          />
        ))}
      </SectionList>
    </div>
  );
}

interface OutputStepProps extends Omit<OutputTabProps, "focus"> {
  readonly index: number;
  readonly attempt: number;
  readonly mark: Mark;
  readonly focus: OutputTabProps["focus"];
  readonly open: boolean;
  readonly onToggle: () => void;
}

/** One step's line, with its output asked for once: the line's summary and size, and the document when it is open. */
function OutputStep({ bridge, item, setup, index, attempt, mark, full, onOpenAgent, focus, open, onToggle }: OutputStepProps) {
  const step = item.steps[index]!;
  const output = useStepOutput(bridge, item.id, index, attempt, `${index} ${attempt}`);
  const loaded = output?.kind === "loaded" ? output.output : undefined;
  // A later attempt can be running: its time keeps counting on the line.
  const now = useNow(step.attempts?.at(-1)?.result === undefined && step.attempts !== undefined);
  const facts = stepFacts(step, now, loaded === undefined ? undefined : { text: sizeOf(loaded.text), spoken: spokenSize(bytesOf(loaded.text)) });
  const info = agentInfo(item, index, setup)!;
  // A reviewer's closed line keeps its verdict and must-fix items: that is what it decided.
  const reviewer = step.doneWhen === "reviewer approves";
  const record = step.attempts?.find((candidate) => candidate.attempt === attempt);
  const said = reviewer ? undefined : record?.said;
  // A reviewer that wrote must-fix lines: the verdict and its first place; any other reviewer keeps the line from its text.
  const review = reviewer ? ledReview(record, loaded) : undefined;
  const line = review === undefined ? summaryLine(loaded?.summary, said) : [review.head, ...(review.firstWhere === undefined ? [] : [review.firstWhere])].join(" · ");
  return (
    <Section
      title={step.name}
      agent={<AgentName name={info.name} hue={info.hue} coloured />}
      state={mark}
      facts={facts.text}
      spokenFacts={facts.spoken}
      summary={line === undefined ? undefined : <Inline text={line} />}
      open={open}
      onToggle={onToggle}
    >
      {() => <OutputDoc bridge={bridge} item={item} setup={setup} index={index} attempt={attempt} full={full} onOpenAgent={onOpenAgent} focus={focus} state={output} />}
    </Section>
  );
}

/**
 * The review a reviewer's attempt leads with: its verdict and the must-fix lines it wrote. Not when
 * it wrote none and its text is not known yet, or its text has a must-fix section the engine read
 * (the Output tab then draws what it always drew, as the limit card does).
 */
function ledReview(record: { readonly result?: string | undefined; readonly said?: Said | undefined } | undefined, loaded: { readonly summary?: OutputSummary | undefined } | undefined): ReturnType<typeof reviewView> {
  const view = reviewView(record?.said?.review, verdictOf(record?.result), pointCount(record?.said));
  if (view === undefined || view.rows.length > 0) return view;
  if (loaded === undefined) return undefined;
  const summary = loaded.summary;
  return summary?.kind === "verdict" && summary.mustFix.length + summary.more > 0 ? undefined : view;
}

export interface OutputDocProps extends OutputTabProps {
  readonly index: number;
  readonly attempt: number;
  /** A plan with choices, reach and risks leads with them and shows its text as a closed line; true opens the line. */
  readonly planOpen?: boolean;
  /** Links under the outline, for the reader. */
  readonly also?: ReactNode;
  /** The reader keeps its "On this page" column and the plan's risks as a part even for a plan that waits; the Output tab of the full view does not. */
  readonly reader?: boolean;
  /** The output as its step's line already asked for it; without it the document asks for itself. */
  readonly state?: OutputState | undefined;
}

/** One step's output as a document: the text, and in the full view its outline and agent beside it. */
export function OutputDoc({ bridge, item, setup, index, attempt, full, onOpenAgent, focus, also, reader = false, state, planOpen = false }: OutputDocProps) {
  const step = item.steps[index]!;
  // A plan that wrote its choices, reach and risks: in the full view they lead, and the text is one closed line under them. The drawer's question card already leads with them.
  const said = step.doneWhen === "reviewer approves" ? undefined : step.attempts?.find((candidate) => candidate.attempt === attempt)?.said;
  const plan = full ? leadingPlan(said) : undefined;
  // The plan waiting for your approval shows what needs you and folds the rest; one you already answered stays a record.
  const waiting = waitingPlan(item) !== undefined && item.decision?.stepIndex === index && step.attempts?.at(-1)?.attempt === attempt;
  // The full view of a plan that waits for you is where you decide: no side column, the risks sit beside Approve in the bar, and "Change…" is on every choice.
  const deciding = full && waiting && plan !== undefined && !reader;
  const changes = usePlanChangesContext();
  const own = useStepOutput(bridge, item.id, index, attempt, state === undefined ? `${index} ${attempt}` : undefined);
  const output = state ?? own;
  // A reviewer's attempt with must-fix lines (or a verdict it gave with none) leads with the verdict; its text is one closed line, open when nothing says what must be fixed.
  const record = step.attempts?.find((candidate) => candidate.attempt === attempt);
  const reviewSaid = step.doneWhen === "reviewer approves" ? record?.said : undefined;
  const review = reviewSaid === undefined ? undefined : ledReview(record, output?.kind === "loaded" ? output.output : undefined);
  // What the engineer chose; until then the text is open for the reader, and for a review that did not say what must be fixed (known once the attempt has ended).
  const [chosen, setChosen] = useState<boolean | undefined>(planOpen ? true : undefined);
  const textOpen = chosen ?? review?.notesOpen === true;
  const setTextOpen = (next: boolean | ((was: boolean) => boolean)) => setChosen(typeof next === "function" ? next(textOpen) : next);
  const section = useRef<HTMLElement>(null);
  const asked = focus?.stepIndex === index ? focus.seq : undefined;
  useEffect(() => {
    if (asked !== undefined) section.current?.scrollIntoView?.({ block: "start" });
  }, [asked]);
  const text = output?.kind === "loaded" ? output.output.text : undefined;
  const headings = text === undefined ? [] : blocksOf(text).flatMap((block) => (block.kind === "heading" ? [block.text] : []));
  const head = TEXT.head(step.name);
  // Only agents' steps have an output, so the step always has an agent.
  const info = agentInfo(item, index, setup)!;
  return (
    <section className="ot-step" aria-label={head} ref={section}>
      <article className="ot-doc">
        <p className="ot-head">
          <span>{head}</span>
          {output?.kind === "loaded" && <span className="mono">{TEXT.meta(output.output.attempt, sizeOf(output.output.text))}</span>}
          {text !== undefined && text.trim() !== "" && <CopyButton size="sm" className="ot-copy" copy={toClipboard(text)} />}
        </p>
        {plan !== undefined && said !== undefined ? (
          <>
            <PlanHeadline said={said} agent={info.name} />
            <PlanParts view={planView(plan, previousPlan(step.attempts, attempt))} agent={info.name} decide={waiting} afterNote={record?.why === "your_note"} hideRisks={deciding} {...(deciding && changes !== undefined && { edit: changes.edit })} />
            <FullPlan open={textOpen} onToggle={() => setTextOpen((was) => !was)} parts={headings.length} size={text === undefined ? undefined : sizeOf(text)} minutes={said.readMinutes}>
              {output !== undefined && <StepOutput state={output} label={head} />}
            </FullPlan>
          </>
        ) : review !== undefined && reviewSaid !== undefined ? (
          <ReviewSummary
            view={review}
            agent={info.name}
            headline={reviewSaid.source === "headline" ? reviewSaid.headline : undefined}
            points={reviewSaid.source === "headline" ? reviewSaid.points : []}
            next={item.steps[index + 1]?.name ?? "Finish"}
            notes={output !== undefined && <StepOutput state={output} label={head} />}
            notesFacts={text === undefined ? undefined : sizeOf(text)}
            notesOpen={textOpen}
            onToggleNotes={() => setTextOpen((was) => !was)}
          />
        ) : (
          output !== undefined && <StepOutput state={output} label={head} />
        )}
      </article>
      {full && !deciding && (
        <aside className="ot-aside" aria-label={TEXT.about}>
          {(headings.length > 0 || plan !== undefined) && (plan !== undefined || review === undefined || textOpen) && (
            <div className="ot-group">
              <span className="ot-label">{TEXT.outline}</span>
              {plan !== undefined &&
                SUMMARY_PARTS.map(([className, recordName]) => {
                  // The outline names the part as the plan waiting for you names it.
                  const name = className === "plan-choices" && waiting && plan.choices.some((choice) => choice.unsure === true) ? "Needs your answer" : recordName;
                  return (
                    <Button variant="link" key={className} className="ot-link" onClick={() => section.current?.querySelector(`.${className}`)?.scrollIntoView({ block: "start" })}>
                      {name}
                    </Button>
                  );
                })}
              {plan !== undefined && (
                <Button
                  variant="link"
                  className="ot-link"
                  onClick={() => {
                    setTextOpen(true);
                    section.current?.querySelector(".plan-fold")?.scrollIntoView?.({ block: "start" });
                  }}
                >
                  {TEXT.fullPlan}
                </Button>
              )}
              {((plan === undefined && review === undefined) || textOpen) && headings.map((heading, at) => (
                <Button variant="link" key={at} className="ot-link" onClick={() => section.current?.querySelectorAll(".st-heading")[at]?.scrollIntoView({ block: "start" })}>
                  {heading}
                </Button>
              ))}
            </div>
          )}
          <div className="ot-group">
            <span className="ot-label">{TEXT.writtenBy}</span>
            <AgentLabel info={info} onOpen={onOpenAgent} />
          </div>
          {also !== undefined && <div className="ot-group">{also}</div>}
        </aside>
      )}
    </section>
  );
}
