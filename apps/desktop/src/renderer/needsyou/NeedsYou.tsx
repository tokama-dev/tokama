// The Needs you page: every decision waiting for the engineer across all items, oldest first.
// A row shows the kind of decision, the item, its workflow and step, the agent, how long ago the
// item started and the decision's own choice buttons; a choice sends the same `resolve_decision`
// command as the drawer. The title opens the item's full view. A plan with open questions leads with "Answer N →". A step you approve shows the first lines of
// what its agent wrote. Engine text (titles, questions, summaries, names, agent output) is
// rendered as React text only.
import type { Decision, ItemRecord, Setup } from "@tokama/core";
import { type MouseEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { flagsView, raisesRisk, ROW_FLAGS_SHOWN } from "../../shared/flag-words.js";
import { planFallback, planIsEmpty, previousPlan } from "../../shared/plan-summary.js";
import { AnswersGo, useAnswersOver } from "../drawer/AnswersGo.js";
import { openQuestions, questionKey } from "../drawer/answer-view.js";
import { AnswerButton } from "../ui/AnswerButton.js";
import { approveBlocked, approveNote, dropAnswers } from "../drawer/wizard.js";
import { checkedRow } from "../drawer/measured-view.js";
import { FlagLine } from "../ui/FlagList.js";
import { StatusMark } from "../ui/status.js";
import { PlanCard, PlanFallback } from "../drawer/PlanSummary.js";
import { DecisionChoices } from "../drawer/DecisionChoices.js";
import { NothingChangedWords } from "../drawer/NothingChangedWords.js";
import { FindingsDecision } from "../drawer/DecisionCard.js";
import { QuestionCard } from "../drawer/QuestionCard.js";
import { NoChangeFacts } from "../drawer/NoChangeFacts.js";
import { SetupFailedFacts } from "../drawer/SetupFailedFacts.js";
import { nextRunLine } from "../drawer/describe.js";
import { NotesBlock } from "../drawer/NotesBlock.js";
import { notesView } from "../drawer/result-view.js";
import { useDecisionDiff } from "../drawer/useDecisionDiff.js";
import { ChangedFiles } from "../ui/DiffView.js";
import { type Notice, problem, REFRESH_ON } from "../drawer/ItemDrawer.js";
import { previewOf, useStepOutput } from "../drawer/StepOutput.js";
import { ConnectionFailure } from "../shell/ConnectionStatus.js";
import { WorkflowIcon } from "../shell/WorkflowIcon.js";
import { type NeedsYouRow, needsYouRows } from "./rows.js";
import { Button } from "../ui/Button.js";
import { ErrorRetry } from "../ui/ErrorRetry.js";
import { markOf } from "../ui/status.js";
import { AgentChip, ToolMark } from "../ui/agent.js";
import { EmptyState, Placeholder } from "../ui/EmptyState.js";

const TEXT = {
  title: "Needs you",
  list: "Decisions waiting for you",
  empty: "Nothing is waiting for you",
  emptyHint: "When an agent needs a decision from you, it shows up here.",
  loading: "Loading",
  starting: "Starting the engine",
  reconnecting: "Reconnecting to the engine",
  loadFailed: "Could not load the setup and items",
  staleFailed: "Could not refresh the list. It may be out of date",
  needsYou: "Needs you",
  noQuestion: "This item waits for you, but the engine sent no question yet.",
  willBeSent: "Will be sent",
  notSentYet: "Nothing has been sent yet",
  waiting: (count: number) => `${count} waiting`,
  oldestStarted: (since: string) => `oldest item started ${since}`,
  oldestWaits: (waits: string) => `oldest waits ${waits}`,
  started: (since: string) => `started ${since}`,
  waits: (waits: string) => `waits ${waits}`,
  review: "Review the diff",
  flags: "Flags",
  noFlags: "no flags",
  noFlagsFound: "no flags found · not all scanned",
  notAllScanned: "not all scanned",
  readPlan: "Read the plan",
  readOutput: "Read the output",
} as const;

export interface NeedsYouProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly loadError: string | undefined;
  /** The last load failed and the items are from an earlier one. */
  readonly stale: boolean;
  /** Loads the setup and items again. */
  readonly onRetry: () => void;
  readonly onRetryConnection: () => void;
  /** Undefined until the first load. */
  readonly setup: Setup | undefined;
  readonly items: readonly ItemRecord[];
  readonly now: number;
  readonly selectedItemId: string | undefined;
  /** A click on a card or its title: the item's full decision view, with no drawer step. */
  readonly onSelectItem: (itemId: string) => void;
  /** "Answer N →" on a plan card: the full view, with the questions in view. */
  readonly onAnswer?: ((itemId: string) => void) | undefined;
  /** Opens the item's drawer on its Diff tab. */
  readonly onReviewDiff: (itemId: string) => void;
  /** "Read the plan" / "Read the output": the step's document in the full view. */
  readonly onRead: (itemId: string, stepIndex: number) => void;
  /** The item whose Read button takes focus once it shows: the reader it opened was closed. */
  readonly returnFocusTo?: string | undefined;
  /** The Read button has taken the focus. */
  readonly onFocusReturned?: (() => void) | undefined;
  /** Pinned below the list: the New work input, so it keeps working from this page. */
  readonly composer?: ReactNode;
}

export function NeedsYou(props: NeedsYouProps) {
  const { connection, loadError, stale, onRetry, onRetryConnection, setup, items, now, composer } = props;
  const rows = needsYouRows(items, setup, now);
  const page = useRef<HTMLElement>(null);
  const focusedAt = useRef<number | undefined>(undefined);
  // An answered row goes away with the button that had focus: focus moves to the row now at that
  // place, or to the page when none is left, instead of dropping to the document.
  useLayoutEffect(() => {
    if (focusedAt.current === undefined || (document.activeElement !== document.body && document.activeElement !== null)) return;
    const titles = [...(page.current?.querySelectorAll<HTMLElement>(".nr-title") ?? [])];
    (titles[Math.min(focusedAt.current, titles.length - 1)] ?? page.current)?.focus();
  });
  const track = (event: { readonly target: EventTarget }) => {
    const row = (event.target as Element).closest<HTMLElement>("[data-row]");
    focusedAt.current = row === null ? undefined : Number(row.dataset["row"]);
  };

  const loaded = setup !== undefined;
  // The first row, the one with the filled button: the header's wait is that row's.
  const oldest = rows[0];
  return (
    <main className="main" tabIndex={-1} ref={page} onFocus={track}>
      <header className="main-header">
        <h1 className="ellipsis">{TEXT.title}</h1>
        {loaded && (
          <span className="summary mono">{oldest === undefined ? TEXT.waiting(0) : `${TEXT.waiting(rows.length)} · ${oldest.waits === undefined ? TEXT.oldestStarted(oldest.since) : TEXT.oldestWaits(oldest.waits)}`}</span>
        )}
      </header>
      <section className="board" aria-label={TEXT.title}>
        {connection.status === "failed" ? (
          <ConnectionFailure state={connection} onRetry={onRetryConnection} />
        ) : (
          <>
            {loadError !== undefined && <LoadFailure message={loadError} text={stale ? TEXT.staleFailed : TEXT.loadFailed} onRetry={onRetry} />}
            {!loaded ? (
              loadError === undefined && <Placeholder>{connection.status === "starting" ? TEXT.starting : connection.status === "reconnecting" ? TEXT.reconnecting : TEXT.loading}</Placeholder>
            ) : rows.length === 0 ? (
              // An empty list from an earlier load is no all-clear.
              !stale && (
                <EmptyState className="state" title={TEXT.empty} text={TEXT.emptyHint} />
              )
            ) : (
              <ol className="nr-list" aria-label={TEXT.list}>
                {rows.map((row, index) => (
                  <Row key={row.item.id} row={row} index={index} bridge={props.bridge} setup={setup} selected={row.item.id === props.selectedItemId} onSelect={props.onSelectItem} onAnswer={props.onAnswer} onReviewDiff={props.onReviewDiff} onRead={props.onRead} returnFocus={row.item.id === props.returnFocusTo} onFocusReturned={props.onFocusReturned} onRefresh={onRetry} />
                ))}
              </ol>
            )}
          </>
        )}
      </section>
      {composer}
    </main>
  );
}

function LoadFailure({ message, text, onRetry }: { readonly message: string; readonly text: string; readonly onRetry: () => void }) {
  return <ErrorRetry title={text} detail={message} onRetry={onRetry} />;
}

/** After the size of a commit row: its check commands, then the flags that raise the risk by name and the rest as a count, or "no flags". */
function RowFlags({ item, decision, setup }: { readonly item: ItemRecord; readonly decision: Decision; readonly setup: Setup | undefined }) {
  const checks = checkedRow(item, decision, setup);
  const view = flagsView(item.change);
  const named = view?.all.filter((flag) => raisesRisk(flag.kind)).slice(0, ROW_FLAGS_SHOWN) ?? [];
  return (
    <div className="nr-flags">
      <p className="nr-checks">
        <StatusMark status={checks.mark ?? "unknown"} />
        {checks.text}
      </p>
      {view !== undefined && view.total > 0 && <FlagLine flags={named} more={view.total - named.length} label={`${TEXT.flags}: ${item.title}`} />}
      {view !== undefined && view.total > 0 && view.notes.length > 0 && <p className="nr-muted">{TEXT.notAllScanned}</p>}
      {view !== undefined && view.total === 0 && <p className="nr-muted">{view.notes.length === 0 ? TEXT.noFlags : TEXT.noFlagsFound}</p>}
    </div>
  );
}

function NoticeLine({ notice }: { readonly notice: Notice }) {
  return (
    <p className="drawer-notice" data-tone={notice.tone} role="status">
      <span className="symbol" aria-hidden="true">
        {markOf(notice.tone === "warn" ? "warning" : "failed").symbol}
      </span>
      {notice.text}
    </p>
  );
}

interface RowProps {
  readonly row: NeedsYouRow;
  readonly index: number;
  readonly bridge: TokamaBridge;
  readonly setup: Setup | undefined;
  readonly selected: boolean;
  readonly onSelect: (itemId: string) => void;
  readonly onAnswer: ((itemId: string) => void) | undefined;
  readonly onReviewDiff: (itemId: string) => void;
  readonly onRead: (itemId: string, stepIndex: number) => void;
  readonly returnFocus: boolean;
  readonly onFocusReturned: (() => void) | undefined;
  readonly onRefresh: () => void;
}

function Row({ row, index, bridge, setup, selected, onSelect, onAnswer, onReviewDiff, onRead, returnFocus, onFocusReturned, onRefresh }: RowProps) {
  const { item, decision } = row;
  const [busy, setBusy] = useState(false);
  const diff = useDecisionDiff(bridge, item.id, decision);
  const approval = decision?.kind === "plan_approval" ? decision : undefined;
  const output = useStepOutput(bridge, item.id, approval?.stepIndex ?? 0, undefined, approval?.id);
  const preview = output?.kind === "loaded" ? previewOf(output.output.text) : "";
  const read = approval?.hasDiff === true ? TEXT.readOutput : TEXT.readPlan;
  // A plan that wrote its choices, reach and risks leads with them; one that wrote none keeps today's row and says so.
  const step = approval === undefined ? undefined : item.steps[approval.stepIndex];
  const latest = approval?.proposes === "no_change" ? undefined : step?.attempts?.at(-1);
  const plan = latest?.said?.plan !== undefined && !planIsEmpty(latest.said.plan) ? latest.said.plan : undefined;
  const fallback = latest?.said === undefined ? undefined : planFallback(latest.said);
  // The plan's answers to your notes, under the plan and above Approve, as in the drawer.
  const planNotes = plan !== undefined && approval?.hasDiff !== true ? notesView(item, setup, "plan", step?.name) : undefined;
  // The Read button shows once the output has loaded; closing the reader it opened puts focus back on it.
  const readButton = useRef<HTMLButtonElement>(null);
  const readShown = preview !== "" || plan !== undefined;
  useEffect(() => {
    if (!returnFocus || !readShown) return;
    // Free focus, or the item's own title that the closing drawer fell back to, moves to the button; focus the engineer put elsewhere (the composer) stays.
    const active = document.activeElement as HTMLElement | null;
    if (active === null || active === document.body || active.dataset["itemId"] === item.id) readButton.current?.focus();
    onFocusReturned?.();
  }, [returnFocus, readShown, onFocusReturned, item.id]);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  // The row can be gone when the reply arrives (the answer worked and the item moved on).
  const tooLong = useAnswersOver(item) > 0;
  // A Builder's doubts on a commit: "Answer N" leads, so Approve is not the first thing to click.
  const doubts = decision?.kind === "plan_approval" && decision.hasDiff === true ? openQuestions(item) : 0;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const choose = async (choice: string, note?: string) => {
    if (decision === undefined) return;
    if (choice === "approve" && note === undefined && approveBlocked(item)) return;
    setBusy(true);
    setNotice(undefined);
    // Approve carries the answers kept for this decision; a resolved decision forgets them.
    const sending = approveNote(item, choice, note);
    const reply = await bridge
      .command({ type: "resolve_decision", itemId: item.id, decisionId: decision.id, choice, ...(sending !== undefined && { note: sending }) })
      .catch((cause: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(cause) } }));
    if (reply.ok) dropAnswers(questionKey(item));
    if (!mounted.current) return;
    setBusy(false);
    if (reply.ok) return;
    setNotice(problem(reply.error.code, reply.error.message));
    if (REFRESH_ON.has(reply.error.code)) onRefresh();
  };
  // A click on the row's free space selects it as the title does; buttons and the summary keep their own clicks.
  const onRowClick = (event: MouseEvent<HTMLElement>) => {
    if ((event.target as Element).closest("button, pre, textarea, input, form") === null) onSelect(item.id);
  };

  return (
    // The title button is the keyboard way in; the click on the row is a convenience for the pointer.
    <li className="nr-row" data-row={index} aria-current={selected ? "true" : undefined} onClick={onRowClick}>
      <p className="nr-top">
        <span className="nr-mark">
          <span aria-hidden="true">{markOf("needs_you").symbol}</span>
          <span className="visually-hidden">{TEXT.needsYou}</span>
        </span>
        <span className="nr-workflow">
          <WorkflowIcon icon={row.workflow.icon} color={row.workflow.color} />
          <span className="ellipsis">{row.workflow.name}</span>
        </span>
        <span className="nr-time mono" title={row.sinceTitle}>
          {row.waits === undefined ? TEXT.started(row.since) : TEXT.waits(row.waits)}
        </span>
      </p>
      <Button variant="plain" className="nr-title" data-item-id={item.id} aria-current={selected ? "true" : undefined} onClick={() => onSelect(item.id)}>
        {item.title}
      </Button>
      <div className="nr-where">
        {row.stepLine !== undefined && <span className="mono">{row.stepLine}</span>}
        {row.agent !== undefined && (
          <AgentChip agent={row.agent} className="nr-agent" coloured>
            {row.cliId !== undefined && (
              <span className="mono nr-cli">
                <ToolMark cliId={row.cliId} />
              </span>
            )}
          </AgentChip>
        )}
      </div>
      <p className="nr-question">{decision?.question ?? TEXT.noQuestion}</p>
      {decision?.setupFailed !== undefined && <SetupFailedFacts failed={decision.setupFailed} onSeeOutput={undefined} onEdit={undefined} />}
      {decision?.summaryText !== undefined && (
        <div className="cloud-summary">
          <p className="cloud-summary-label">
            <span>{TEXT.willBeSent}</span>
            <span className="nr-muted">{TEXT.notSentYet}</span>
          </p>
          {/* Focusable, so a long summary can be scrolled with the keyboard. */}
          <pre className="cloud-summary-text mono" tabIndex={0} aria-label={`${TEXT.willBeSent}: ${item.title}`}>
            {decision.summaryText}
          </pre>
        </div>
      )}
      {plan !== undefined && latest?.said !== undefined && approval !== undefined && (
        <PlanCard
          key={approval.id}
          approveBlocked={tooLong}
          said={latest.said}
          plan={plan}
          previous={previousPlan(step?.attempts, latest.attempt)}
          agent={row.agent?.name}
          decision={approval}
          busy={busy}
          primary={index === 0}
          context={item.title}
          run={nextRunLine(step)}
          fullRef={readButton}
          onRead={() => onRead(item.id, approval.stepIndex)}
          onAnswer={onAnswer === undefined ? undefined : () => onAnswer(item.id)}
          pulseKey={questionKey(item)}
          afterNote={latest.why === "your_note"}
          onChoose={(choice, note) => void choose(choice, note)}
        >
          {planNotes !== undefined && <NotesBlock notes={planNotes} />}
          {notice !== undefined && <NoticeLine notice={notice} />}
        </PlanCard>
      )}
      {approval !== undefined && <AnswersGo item={item} {...(row.agent?.name !== undefined && { agent: row.agent.name })} onReview={onAnswer === undefined ? undefined : () => onAnswer(item.id)} />}
      {plan === undefined && fallback !== undefined && <PlanFallback kind={fallback} agent={row.agent?.name} />}
      {plan === undefined && preview !== "" && (
        <div className="nr-output">
          <p className="nr-preview">{preview}</p>
          <Button variant="link" className="nr-read" ref={readButton} aria-label={`${read}: ${item.title}`} onClick={() => approval !== undefined && onRead(item.id, approval.stepIndex)}>
            {read}
          </Button>
        </div>
      )}
      {decision !== undefined && <NoChangeFacts item={item} decision={decision} />}
      {diff !== undefined && <ChangedFiles state={diff} context={item.title} />}
      {decision?.hasDiff === true && decision.kind === "plan_approval" && decision.proposes !== "no_change" && <RowFlags item={item} decision={decision} setup={setup} />}
      {plan === undefined && notice !== undefined && <NoticeLine notice={notice} />}
      {decision?.kind === "agent_question" && decision.asks !== undefined && (
        <QuestionCard key={decision.id} compact primary={index === 0} decision={decision} step={item.steps[decision.stepIndex]} agent={row.agent?.name} busy={busy} onRead={undefined} onChoose={(choice, note) => void choose(choice, note)} onAnswer={onAnswer === undefined ? undefined : () => onAnswer(item.id)} context={{ title: item.title, pulseKey: questionKey(item) }} />
      )}
      {decision?.kind === "nothing_changed" && (
        <QuestionCard key={decision.id} compact primary={index === 0} decision={decision} step={item.steps[decision.stepIndex]} agent={row.agent?.name} busy={busy} onRead={undefined} onChoose={(choice, note) => void choose(choice, note)}>
          <NothingChangedWords attempt={item.steps[decision.stepIndex]?.attempts?.findLast((attempt) => attempt.result === "no_change")} agent={row.agent?.name} />
        </QuestionCard>
      )}
      {decision?.kind === "findings_ready" && (
        <FindingsDecision key={decision.id} compact primary={index === 0} item={item} decision={decision} step={item.steps[decision.stepIndex]} agent={row.agent?.name} busy={busy} onRead={() => onRead(item.id, decision.stepIndex)} onChoose={(choice, note) => void choose(choice, note)} />
      )}
      {plan === undefined && decision !== undefined && decision.kind !== "nothing_changed" && decision.kind !== "findings_ready" && !(decision.kind === "agent_question" && decision.asks !== undefined) && (
        <DecisionChoices
          key={decision.id}
          decision={decision}
          busy={busy}
          approveBlocked={tooLong}
          primary={index === 0 && doubts === 0}
          lead={doubts > 0 && onAnswer !== undefined ? <AnswerButton count={doubts} context={item.title} pulseKey={questionKey(item)} onClick={() => onAnswer(item.id)} /> : undefined}
          context={item.title}
          agent={row.agent?.name}
          run={nextRunLine(item.steps[decision.stepIndex])}
          extra={
            decision.hasDiff === true ? (
              <Button variant="link" className="nr-review" aria-label={`${TEXT.review}: ${item.title}`} onClick={() => onReviewDiff(item.id)}>
                {TEXT.review}
              </Button>
            ) : undefined
          }
          onChoose={(choice, note) => void choose(choice, note)}
        />
      )}
    </li>
  );
}
