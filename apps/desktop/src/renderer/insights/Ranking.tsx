// What uses the weekly limits: one list per AI tool, each with its own heading line (the Tokama /
// outside Tokama / left bar when Tokama knows its part of the limit, else one sentence saying why
// not), column head, bar scale and order. A tool's list is a tree of workflow, step and item (the
// app keeps what is open, so it stays open after leaving the page; the Group by choice and "Show
// all" reset) or a flat list of items with their workflow; its bars are
// in the tool's colour, and it shows the top 8 rows, then "Show all". A share is always a part of
// that tool's own limit, and rows of two tools never share a list. Engine text (titles, names) is
// React text only.
import type { AiCliId, Setup, UsageReport, UsageWindow } from "@tokama/core";
import { useEffect, useRef, useState } from "react";
import { AgentRing } from "../agent/AgentRing.js";
import { cliName } from "../model.js";
import { BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { Segmented } from "../ui/Segmented.js";
import { SplitBar } from "../ui/SplitBar.js";
import { Bar } from "./Bar.js";
import { LIST_TEXT } from "./list-text.js";
import { type Group, LIST_ROWS, listsOf, type Row, type ToolList } from "./ranking-model.js";
import { limitShare, toolColour } from "./usage-model.js";
import type { OpenRows } from "./use-open-rows.js";
import { UsageTree } from "./UsageTree.js";
import { WorkflowName } from "./WorkflowName.js";

const TEXT = {
  title: "What uses the weekly limits",
  note: (previous: boolean) => `${previous ? "last week" : "this week"} · one tree per AI tool, each with its own measure`,
  window: "Week",
  group: "Group by",
  tokama: "Tokama",
  outside: "Outside Tokama",
  left: "Left",
  item: "Item",
  workflow: "Workflow",
  empty: "No Tokama runs this week.",
  emptyHint: "Limits and the forecast above still show. Workflows list here once items run.",
  newWork: "+ New work",
  estimate: "~ is an estimate from what ran on this machine and how far the limit moved. Outside Tokama is the same tool, run by you here.",
  priced: (date: string) => `≈ marks a call the CLI gave no cost for: priced from Tokama's price table, prices as of ${date}.`,
  loading: "Loading usage",
  thisWeek: "This week",
  lastWeek: "Last week",
  by: { workflow: "Workflow", item: "Item" },
} as const;

export interface RankingProps {
  readonly report: UsageReport;
  readonly only: AiCliId | undefined;
  readonly tools: readonly AiCliId[];
  readonly setup: Setup | undefined;
  readonly now: number;
  /** The week asked for. While the report is still of the other one, its rows are not shown under this label. */
  readonly window: UsageWindow;
  readonly onWindow: (window: UsageWindow) => void;
  readonly onSelectItem: (itemId: string) => void;
  readonly onNewWork: () => void;
  /** A click on an AI tool's icon in the rail: its list comes to the top of the view. A new `at` lands again. */
  readonly focusTool?: UsageFocus | undefined;
  /** The click has landed (or has nowhere to), so a later visit to the page does not land again. */
  readonly onLanded?: (() => void) | undefined;
  readonly openRows: OpenRows;
}

/** The AI tool whose list a click asked for, and when (so a second click on the same tool counts). */
export interface UsageFocus {
  readonly tool: AiCliId;
  readonly at: number;
}

/** How long the heading a click landed on keeps its raised ground. */
export const LANDED_MS = 2000;

export function WeeklyUse({ report, only, tools, setup, now, window, onWindow, onSelectItem, onNewWork, focusTool, onLanded, openRows }: RankingProps) {
  const [group, setGroup] = useState<Group>("workflow");
  const [all, setAll] = useState<ReadonlySet<AiCliId>>(new Set());
  const week = report.week;
  // The headings a tool icon's click can land on: each list's, and the section's when the tool has no list this week.
  const sectionHead = useRef<HTMLHeadingElement>(null);
  const listHeads = useRef(new Map<AiCliId, HTMLHeadingElement>());
  const [landed, setLanded] = useState<AiCliId | "section" | undefined>(undefined);
  const landedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ready = week !== undefined && week.window === window;
  const landOn = focusTool?.at;
  useEffect(() => {
    if (focusTool === undefined || !ready) return;
    const list = listHeads.current.get(focusTool.tool);
    const heading = list ?? sectionHead.current;
    if (heading === null || heading === undefined) return;
    const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    heading.scrollIntoView?.({ block: "start", behavior: calm ? "auto" : "smooth" });
    heading.focus({ preventScroll: true });
    setLanded(list === undefined ? "section" : focusTool.tool);
    clearTimeout(landedTimer.current);
    landedTimer.current = setTimeout(() => setLanded(undefined), LANDED_MS);
    onLanded?.();
    // Only a new click (a new `at`) or the report arriving lands; the rest of the focus value is read as it stands.
  }, [landOn, ready]);
  useEffect(() => () => clearTimeout(landedTimer.current), []);
  if (week === undefined) return null;
  const stale = week.window !== window;
  const lists = listsOf(week, report.clis, group, only, now);
  const toggle = <T,>(set: ReadonlySet<T>, value: T, update: (next: ReadonlySet<T>) => void) => {
    const next = new Set(set);
    if (!next.delete(value)) next.add(value);
    update(next);
  };
  return (
    <section className="ins-section" aria-labelledby="ins-use-title">
      <header className="ins-section-head" data-landed={landed === "section" || undefined}>
        <h2 id="ins-use-title" className="ins-h2" tabIndex={-1} ref={sectionHead}>
          {TEXT.title}
        </h2>
        <span className="muted">{TEXT.note(window === "previous")}</span>
        <Segmented className="ins-use-week" label={TEXT.window} options={[{ value: "current", label: TEXT.thisWeek }, { value: "previous", label: TEXT.lastWeek }]} value={window} onChange={onWindow} />
        <Segmented label={TEXT.group} options={(["workflow", "item"] as const).map((value) => ({ value, label: TEXT.by[value] }))} value={group} onChange={setGroup} />
      </header>
      {stale ? (
        <p className="placeholder">{TEXT.loading}</p>
      ) : lists.length === 0 ? (
        <div className="ins-empty">
          <span>{TEXT.empty}</span>
          <span className="muted">{TEXT.emptyHint}</span>
          <Button variant="link" onClick={onNewWork}>
            {TEXT.newWork}
          </Button>
        </div>
      ) : (
        <>
          {lists.map((list) => (
            <ToolListView
              key={list.cliId}
              list={list}
              group={group}
              tools={tools}
              setup={setup}
              open={openRows.open}
              onToggle={openRows.toggle}
              showAll={all.has(list.cliId)}
              onShowAll={() => toggle(all, list.cliId, setAll)}
              onSelectItem={onSelectItem}
              landed={landed === list.cliId}
              headingRef={(element) => {
                if (element === null) listHeads.current.delete(list.cliId);
                else listHeads.current.set(list.cliId, element);
              }}
            />
          ))}
          {lists.some((list) => list.heading.kind === "split" || [...list.workflows, ...list.rows].some((row) => row.unit === "limit")) && <p className="muted ins-note">{TEXT.estimate}</p>}
          {lists.some((list) => [...list.workflows, ...list.rows].some((row) => row.text.startsWith("≈"))) && <p className="muted ins-note">{TEXT.priced(report.pricesAsOf)}</p>}
        </>
      )}
    </section>
  );
}

interface ToolListViewProps {
  readonly list: ToolList;
  readonly group: Group;
  readonly tools: readonly AiCliId[];
  readonly setup: Setup | undefined;
  readonly open: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly showAll: boolean;
  readonly onShowAll: () => void;
  readonly onSelectItem: (itemId: string) => void;
  /** A tool icon's click landed on this list: its heading line keeps the raised ground for a moment. */
  readonly landed: boolean;
  readonly headingRef: (element: HTMLHeadingElement | null) => void;
}

function ToolListView({ list, group, tools, setup, open, onToggle, showAll, onShowAll, onSelectItem, landed, headingRef }: ToolListViewProps) {
  const name = cliName(list.cliId);
  const colour = toolColour(list.cliId, tools);
  const shown = showAll ? list.rows : list.rows.slice(0, LIST_ROWS);
  return (
    <section className="ins-list" aria-label={`${name}: what uses its weekly limit`}>
      <div className="ins-list-head" data-landed={landed || undefined}>
        <div className="ins-list-tool">
          <BackendMark cliId={list.cliId} size={16} />
          <h3 className="ins-limit-name" tabIndex={-1} ref={headingRef}>
            {name}
          </h3>
        </div>
        {list.heading.kind === "split" ? <SplitLine name={name} heading={list.heading} colour={colour} /> : <span className="ins-list-text">{list.heading.text}</span>}
      </div>
      <div className="ins-scroll">
        {group === "workflow" ? (
          <UsageTree list={list} name={name} colour={colour} setup={setup} open={open} onToggle={onToggle} showAll={showAll} onShowAll={onShowAll} onSelectItem={onSelectItem} />
        ) : (
          <div className="ins-rank" role="table" aria-label={`${name}: ${list.header}`} data-group="item">
            <div className="ins-rank-row ins-rank-head" role="row">
              <span role="columnheader">{TEXT.item}</span>
              <span role="columnheader">{TEXT.workflow}</span>
              <span role="columnheader">{LIST_TEXT.agents}</span>
              <span role="columnheader" aria-label={LIST_TEXT.share} />
              <span role="columnheader" className="ins-rank-num">
                {list.header}
              </span>
              <span role="columnheader" className="ins-rank-num">
                {LIST_TEXT.runs}
              </span>
            </div>
            {shown.map((row) => (
              <ItemLine key={row.key} row={row} scale={list.scale} colour={colour} setup={setup} onSelectItem={onSelectItem} />
            ))}
            {list.rows.length > LIST_ROWS && (
              <div role="row" className="ins-rank-more">
                <span role="cell">
                  <Button variant="link" aria-expanded={showAll} onClick={onShowAll}>
                    {showAll ? LIST_TEXT.showLess : LIST_TEXT.showAll(list.rows.length)}
                  </Button>
                </span>
              </div>
            )}
            {list.outside !== undefined && <ItemLine row={list.outside} scale={list.scale} colour="var(--chart-other)" setup={setup} onSelectItem={onSelectItem} />}
          </div>
        )}
      </div>
    </section>
  );
}

function SplitLine({ name, heading, colour }: { readonly name: string; readonly heading: Extract<ToolList["heading"], { kind: "split" }>; readonly colour: string }) {
  const parts = [
    { label: TEXT.tokama, value: limitShare(heading.tokama), size: heading.tokama, colour, tone: "tokama" as const },
    { label: TEXT.outside, value: limitShare(heading.outside), size: heading.outside, colour: "var(--chart-other)", tone: "other" as const },
    { label: TEXT.left, value: `${Math.round(heading.left)}%`, size: heading.left, colour: "var(--hairline)", tone: "rest" as const },
  ];
  return (
    <>
      <span className="ins-list-bar">
        <SplitBar
          label={`${name} weekly limit: ${parts.map((part) => `${part.label} ${part.value}`).join(", ")}`}
          parts={parts.map((part) => ({ tone: part.tone, value: part.size, ...(part.tone === "tokama" && { colour: part.colour }) }))}
        />
      </span>
      <span className="ins-split-figs">
        {parts.map((part) => (
          <span key={part.label} className="ins-fig">
            <span className="ins-swatch" aria-hidden="true" style={{ background: part.colour }} />
            <span className="muted">{part.label}</span>
            <b className="mono">{part.value}</b>
          </span>
        ))}
      </span>
    </>
  );
}

interface ItemLineProps {
  readonly row: Row;
  readonly scale: number;
  readonly colour: string;
  readonly setup: Setup | undefined;
  readonly onSelectItem: (itemId: string) => void;
}

/** One row of the Item view: an item with its workflow and agents, the helpers, or Outside Tokama. Every row holds cells only. */
function ItemLine({ row, scale, colour, setup, onSelectItem }: ItemLineProps) {
  return (
    <div role="row" className="ins-rank-row">
      <span role="cell" className="ins-rank-first">
        <span className="ins-rank-name">
          {row.itemId === undefined ? (
            row.name
          ) : (
            <Button variant="quiet" onClick={() => onSelectItem(row.itemId!)}>
              {row.name}
            </Button>
          )}
        </span>
      </span>
      <span role="cell" className="ins-rank-cell">
        {row.templateId !== undefined && <WorkflowName templateId={row.templateId} setup={setup} />}
      </span>
      <span role="cell" className="ins-rank-cell ins-rank-agents">
        {(row.agentIds ?? []).map((agentId) => (
          <AgentRing key={agentId} agentId={agentId} agents={setup?.agents ?? []} />
        ))}
      </span>
      <Bar value={row.value} scale={scale} colour={colour} />
      <span role="cell" className="mono ins-rank-num ins-rank-value">
        {row.text}
      </span>
      <span role="cell" className="ins-rank-num ins-rank-facts">
        {row.facts}
      </span>
    </div>
  );
}
