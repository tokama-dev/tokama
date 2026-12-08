// The pipeline list: one flat row per item, in groups (Needs you, Running, Done, Failed). A row
// shows the status, the title, and on line two in words the workflow, the repos, the step the item
// is at ("Build, step 2 of 3"), how long it has run and its agent, then its time. The one running
// mark of a row is the working agent's badge, which breathes; a row that waits, checks or ended shows
// its status symbol and word instead. A row is a native button, so Enter and Space select it as a
// click does; the badge next to it has its own tooltip and does not select the row. Engine text
// (titles, questions, names) is rendered as React text only.
import type { FinishAction, ItemRecord, Setup } from "@tokama/core";
import { type CSSProperties, type ReactNode, useEffect, useId, useRef } from "react";
import { AgentBadge } from "../agent/AgentBadge.js";
import { workingAgent } from "../agent/agent-info.js";
import { formatDuration } from "../format/duration.js";
import { useNow } from "../useNow.js";
import { stepAgent, workflowOf } from "../drawer/describe.js";
import { openQuestions, questionKey } from "../drawer/answer-view.js";
import { finishNote } from "../drawer/finish-view.js";
import { connectionNote } from "../connections.js";
import { askOf, type GroupKey, type ItemGroup, listEntries, NO_REPO_WORD, rowLine, rowMark, stoppedTimeOf, timeOf } from "../model.js";
import type { AgentTarget } from "../settings/describe.js";
import { RowFinish } from "./RowFinish.js";
import { useFocusFollow } from "./useFocusFollow.js";
import { AnswerButton } from "../ui/AnswerButton.js";
import { Button } from "../ui/Button.js";
import { AgentName } from "../ui/agent.js";
import { Facts } from "../ui/Facts.js";
import { Inline } from "../ui/Markdown.js";
import { ChevronIcon } from "../ui/icons.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useHostTip } from "../ui/useTip.js";
import { factsOf, onDiskFacts, stoppedAtWords } from "../../shared/item-facts.js";
import { moreRepos } from "../../shared/item-reads.js";
import { findingsDeliveredLine, findingsReadyLine, noChangeLine, nothingChangedLine, saidOf, saidTag } from "../../shared/item-said.js";

const TEXT = {
  nothing: { needs: "Nothing waiting", running: "Nothing running", done: "Nothing finished", failed: "Nothing failed", stopped: "Nothing stopped" },
  nothingFor: (what: string, name: string) => `${what} for ${name}`,
  onDiskNote: "Tokama removes nothing by itself.",
  discard: "Discard…",
  discardItem: (title: string) => `Discard… ${title}`,
} as const;

/** The group of stopped items still on disk: whether it is closed (remembered), and the header's request to focus its name. */
export interface OnDiskControl {
  readonly closed: boolean;
  readonly onToggle: () => void;
  /** The header asked for the group's name to take the focus; `onFocused` says it did. */
  readonly focus: boolean;
  readonly onFocused: () => void;
}

export interface ItemListProps {
  readonly groups: readonly ItemGroup[];
  readonly setup: Setup | undefined;
  readonly now: number;
  readonly selectedItemId: string | undefined;
  readonly onSelect: (itemId: string) => void;
  /** A row that waits for you opens the full decision view with this; `answer` is "Answer N →". Without it such a row opens the drawer like any other. */
  readonly onOpenFull?: ((itemId: string, answer?: boolean) => void) | undefined;
  /** The repo the list is filtered to, named in the empty message. */
  readonly repoId?: string | undefined;
  /** Finish actions from a Done row's split button; without it the row has none. */
  readonly onFinish?: (itemId: string, action: FinishAction) => void | Promise<void>;
  /** Discard… from a Done row: opens the item with its Discard question. */
  readonly onDiscard?: (itemId: string) => void;
  /** An agent tooltip's "Open in Settings →"; without it the tooltips have no link. */
  readonly onOpenAgent?: (agent: AgentTarget) => void;
  /** What follows a group's last row, such as Load older. */
  readonly footers?: Partial<Record<GroupKey, ReactNode>>;
  /** The group of stopped items still on disk; without it the group is always open. */
  readonly onDisk?: OnDiskControl;
}

export function ItemList({ groups, setup, now, selectedItemId, onSelect, onOpenFull, repoId, onFinish, onDiscard, onOpenAgent, footers, onDisk }: ItemListProps) {
  const focus = useFocusFollow();
  return (
    <div className="pipeline-list" onFocus={focus.onFocus} onBlur={focus.onBlur}>
      {groups.map((group) => {
        const count = "count" in group ? group.count : group.items.length;
        const kept = group.key === "on_disk";
        const closed = kept && onDisk?.closed === true;
        const body = (
          <>
            {count === 0 && group.key !== "on_disk" && <p className="pl-empty">{repoId === undefined ? TEXT.nothing[group.key] : TEXT.nothingFor(TEXT.nothing[group.key], repoId)}</p>}
            {listEntries(group.items, group.days, now).map((entry) =>
              entry.kind === "day" ? (
                <h4 key={`day-${entry.day}`} className="pl-day">
                  {entry.label}
                  <span className="pl-day-count mono">{entry.count}</span>
                </h4>
              ) : (
                <Row key={entry.item.id} item={entry.item} kept={kept} setup={setup} now={now} selected={entry.item.id === selectedItemId} onSelect={onSelect} onOpenFull={onOpenFull} onFinish={onFinish} onDiscard={onDiscard} onOpenAgent={onOpenAgent} />
              ),
            )}
            {footers?.[group.key]}
          </>
        );
        return kept ? (
          <OnDiskGroup key={group.key} name={group.name} count={count} control={onDisk}>
            {closed ? null : body}
          </OnDiskGroup>
        ) : (
          <section key={group.key} className="pl-group" aria-label={group.name}>
            <h3 className="pl-group-heading">
              {group.name}
              {count !== undefined && <span className="pl-group-count mono">{count}</span>}
            </h3>
            {body}
          </section>
        );
      })}
    </div>
  );
}

/**
 * The last group of the Active tab. Its name is a button that closes it to one line with the count;
 * the header's words ask this button to take the focus. It never says "Nothing stopped": with no row, the list leaves it out.
 */
function OnDiskGroup({ name, count, control, children }: { readonly name: string; readonly count: number | undefined; readonly control: OnDiskControl | undefined; readonly children: ReactNode }) {
  const toggle = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const closed = control?.closed === true;
  const asked = control?.focus === true;
  const done = control?.onFocused;
  useEffect(() => {
    if (!asked) return;
    toggle.current?.focus();
    done?.();
  }, [asked, done]);
  return (
    <section className="pl-group" aria-label={name} data-group="on_disk">
      <h3 className="pl-group-heading">
        <Button ref={toggle} variant="plain" className="pl-group-toggle" aria-expanded={!closed} aria-controls={closed ? undefined : bodyId} onClick={control?.onToggle}>
          <span className="pl-group-chevron" aria-hidden="true">
            <ChevronIcon size={12} />
          </span>
          {name}
          {count !== undefined && <span className="pl-group-count mono">{count}</span>}
        </Button>
        {!closed && <span className="pl-group-note">{TEXT.onDiskNote}</span>}
      </h3>
      {!closed && <div id={bodyId}>{children}</div>}
    </section>
  );
}

interface RowProps {
  readonly item: ItemRecord;
  /** A row of the on-disk group: it says where the item stopped and what is left on disk, and offers Discard…. */
  readonly kept: boolean;
  readonly setup: Setup | undefined;
  readonly now: number;
  readonly selected: boolean;
  readonly onSelect: (itemId: string) => void;
  readonly onOpenFull: ((itemId: string, answer?: boolean) => void) | undefined;
  readonly onFinish: ((itemId: string, action: FinishAction) => void | Promise<void>) | undefined;
  readonly onDiscard: ((itemId: string) => void) | undefined;
  readonly onOpenAgent: ((agent: AgentTarget) => void) | undefined;
}

/** The row's time: a running item's ticks every second in its own component, so only this text renders again. */
function RowTime({ item, now, kept }: { readonly item: ItemRecord; readonly now: number; readonly kept: boolean }) {
  const working = item.state === "running";
  const ticking = useNow(working);
  const time = kept ? stoppedTimeOf(item, now) : timeOf(item, working ? ticking : now);
  return (
    <span className="pl-time mono" title={time.title}>
      {time.text}
    </span>
  );
}

/** How long the running attempt has run, ticking every second in its own component so only this text renders again. */
function StepTime({ since }: { readonly since: number }) {
  const now = useNow(true);
  return <span className="pl-for">{formatDuration(now - since, "coarse")}</span>;
}

/** "+ 2 more" after the main repo of an item that reads others; the tooltip names them while the pointer is on the row or the keyboard focus is in it. */
function MoreRepos({ item }: { readonly item: ItemRecord }) {
  const more = moreRepos(item);
  const { ref, open } = useHostTip(more !== undefined);
  const anchor = `--more-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  if (more === undefined) return null;
  return (
    <>
      <span ref={ref} className="pl-also" style={{ anchorName: anchor } as CSSProperties}>
        {more.text}
        <span className="visually-hidden">: {more.names}</span>
      </span>
      {open && (
        <Tooltip id={`${anchor.slice(2)}-tip`} anchor={anchor} decorative>
          {more.names}
        </Tooltip>
      )}
    </>
  );
}

function Row({ item, kept, setup, now, selected, onSelect, onOpenFull, onFinish, onDiscard, onOpenAgent }: RowProps) {
  const mark = rowMark(item);
  // A row that waits for you opens the full decision view; every other row opens the drawer, for browsing.
  const open = (): void => (item.state === "needs_you" && onOpenFull !== undefined ? onOpenFull(item.id) : onSelect(item.id));
  const questions = onOpenFull === undefined || kept ? 0 : openQuestions(item);
  const line = rowLine(item, setup?.agents ?? []);
  const workflow = workflowOf(item, setup);
  // What an item with no repo may do is what its connections let it do; an item with a repo keeps its line as it was.
  const mayDo = item.repoIds.length === 0 ? connectionNote(workflow, setup?.connections) : undefined;
  // The working agent's badge is the row's running mark; a step Tokama runs itself (the checks) shows its own mark.
  const info = workingAgent(item, setup);
  const waitingStep = item.decision === undefined ? undefined : item.steps[item.decision.stepIndex];
  const ask = item.state === "needs_you" ? (findingsReadyLine(item, waitingStep === undefined ? undefined : stepAgent(waitingStep, setup?.agents ?? []).name) ?? askOf(item.decision) ?? mark.word) : undefined;
  // A row of the on-disk group says what is left on disk where a finished row says how it ended.
  const finished = kept ? undefined : finishNote(item);
  // Until Merge or Open PR, a done row and a failed row say what was measured where the steps were.
  const facts = kept ? onDiskFacts(item) : finished === undefined ? factsOf(item) : [];
  const stoppedAt = kept ? stoppedAtWords(item) : undefined;
  // A done row's third line is what the step's agent said; a failed row keeps its facts.
  const said = item.state === "done" ? saidOf(item) : undefined;
  const tag = said === undefined ? undefined : saidTag(said.said);
  const noChange = noChangeLine(item) ?? nothingChangedLine(item) ?? findingsDeliveredLine(item);
  const separator = (
    <span aria-hidden="true" className="pl-sep">
      ·
    </span>
  );
  return (
    <div className="pl-row-wrap">
      <Button variant="plain" className="pl-row" data-item-id={item.id} data-state={item.state} aria-current={selected ? "true" : undefined} onClick={open}>
        <span className="pl-mark" data-tone={mark.tone}>
          {info === undefined && <span aria-hidden="true">{mark.symbol}</span>}
          <span className="visually-hidden">{mark.word}: </span>
        </span>
        <span className="pl-main" data-wide={(finished === undefined && facts.length === 0) || undefined}>
          <span className="pl-title">{item.title}</span>
          <span className="pl-meta">
            <span className="pl-workflow">{workflow?.name ?? item.workflowId}</span>
            {item.repoIds.length > 0 ? (
              <>
                {separator}
                <span className="pl-repos ellipsis mono">{item.repoIds.join(", ")}</span>
                <MoreRepos item={item} />
              </>
            ) : (
              <>
                {separator}
                <span className="pl-repos">{NO_REPO_WORD}</span>
              </>
            )}
            {noChange !== undefined && (
              <>
                {separator}
                <span className="pl-where">{noChange}</span>
              </>
            )}
            {stoppedAt !== undefined && (
              <>
                {separator}
                <span className="pl-where">{stoppedAt}</span>
              </>
            )}
            {line !== undefined && (
              <>
                {separator}
                <span className="pl-where">{line.step}</span>
                {line.since !== undefined && (
                  <>
                    {separator}
                    <StepTime since={line.since} />
                  </>
                )}
                {separator}
                <AgentName name={line.agent.name} hue={line.agent.hue} />
              </>
            )}
            {mayDo !== undefined && (
              <>
                {separator}
                <span className="pl-where">{mayDo}</span>
              </>
            )}
          </span>
          {ask !== undefined && <span className="pl-ask ellipsis">{ask}</span>}
          {said !== undefined && (
            <span className="pl-said">
              <span className="pl-said-text ellipsis">
                <Inline text={said.said.headline} />
              </span>
              {tag !== undefined && <span className="pl-said-tag">{tag}</span>}
            </span>
          )}
        </span>
        {finished !== undefined ? (
          // A finished row says how it ended where the steps were.
          <span className="pl-finish ellipsis">
            <span className="mark" data-tone={finished.mark.tone} aria-hidden="true">
              {finished.mark.symbol}
            </span>
            <span className="visually-hidden">{finished.mark.word}: </span>
            {finished.text}
          </span>
        ) : (
          facts.length > 0 && <Facts facts={facts} className="pl-facts" />
        )}
        <RowTime item={item} now={now} kept={kept} />
      </Button>
      {questions > 0 && <AnswerButton size="sm" className="pl-answer" count={questions} context={item.title} pulseKey={questionKey(item)} onClick={() => onOpenFull?.(item.id, true)} />}
      {info !== undefined && <AgentBadge info={info} stepName={line?.stepName} since={line?.since} className="pl-badge" onOpen={onOpenAgent} />}
      {kept && onDiscard !== undefined && (
        <Button variant="secondary" size="sm" className="pl-discard" aria-label={TEXT.discardItem(item.title)} onClick={() => onDiscard(item.id)}>
          {TEXT.discard}
        </Button>
      )}
      {onFinish !== undefined && onDiscard !== undefined && <RowFinish item={item} setup={setup} onFinish={onFinish} onDiscard={onDiscard} />}
    </div>
  );
}
