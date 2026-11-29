// One AI tool's usage tree: workflow, its steps, each step's items that used most. A tree grid: every
// row says its level, its place among its siblings and whether it is open, and the tree is one tab
// stop, on the row that had focus last. A click anywhere on a workflow or a step toggles it; an
// item's title is the link that opens the item. Keys: up and down walk the rows that show, right
// opens or goes to the first row below, left closes or goes to the row it belongs to, Home and End
// go to the first and last row, Enter and Space toggle a workflow or a step and open an item.
import type { AiCliId, Setup } from "@tokama/core";
import { type CSSProperties, Fragment, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { AgentRing } from "../agent/AgentRing.js";
import { shortModel } from "../format/model.js";
import { BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { ChevronIcon } from "../ui/icons.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useEscapeDismiss, useTip } from "../ui/useTip.js";
import { Bar } from "./Bar.js";
import { LIST_TEXT } from "./list-text.js";
import { LIST_ROWS, type Row, type StepNode, type SubRow, type ToolList, type WorkflowNode } from "./ranking-model.js";
import { WorkflowName } from "./WorkflowName.js";

type Level = 1 | 2 | 3;

interface Place {
  readonly key: string;
  readonly level: Level;
  /** The key of the row this one is under. */
  readonly parent?: string;
  readonly posInSet: number;
  readonly setSize: number;
}

/** What a visible row shows; the kind says which of its fields is set. */
type TreeRow = Place &
  (
    | { readonly kind: "workflow"; readonly workflow: WorkflowNode; readonly expanded: boolean }
    | { readonly kind: "step"; readonly step: StepNode; readonly expanded: boolean }
    | { readonly kind: "item"; readonly item: SubRow }
    | { readonly kind: "more"; readonly count: number; readonly text: string }
    | { readonly kind: "helpers" | "outside"; readonly row: Row }
  );

const isOpen = (row: TreeRow): boolean => (row.kind === "workflow" || row.kind === "step") && row.expanded;
const canOpen = (row: TreeRow): boolean => (row.kind === "workflow" && row.workflow.steps.length > 0) || (row.kind === "step" && (row.step.items.length > 0 || row.step.more !== undefined));

/** The rows that show: the workflows (the first `LIST_ROWS` until asked for all) each followed by what is open under it, then the helpers, then Outside Tokama. */
function visibleRows(list: ToolList, open: ReadonlySet<string>, showAll: boolean): TreeRow[] {
  const rows: TreeRow[] = [];
  const workflows = showAll ? list.workflows : list.workflows.slice(0, LIST_ROWS);
  const tops = workflows.length + list.rows.length + (list.outside === undefined ? 0 : 1);
  for (const [at, workflow] of workflows.entries()) {
    const expanded = open.has(workflow.key);
    rows.push({ key: workflow.key, level: 1, posInSet: at + 1, setSize: tops, kind: "workflow", workflow, expanded });
    if (!expanded) continue;
    workflow.steps.forEach((step, index) => {
      const stepOpen = open.has(step.key);
      rows.push({ key: step.key, level: 2, parent: workflow.key, posInSet: index + 1, setSize: workflow.steps.length, kind: "step", step, expanded: stepOpen });
      if (!stepOpen) return;
      const below = step.items.length + (step.more === undefined ? 0 : 1);
      step.items.forEach((item, at) => rows.push({ key: `${step.key}:${item.itemId}`, level: 3, parent: step.key, posInSet: at + 1, setSize: below, kind: "item", item }));
      if (step.more !== undefined) rows.push({ key: `${step.key}:more`, level: 3, parent: step.key, posInSet: below, setSize: below, kind: "more", count: step.more.count, text: step.more.text });
    });
  }
  for (const [at, row] of list.rows.entries()) rows.push({ key: row.key, level: 1, posInSet: workflows.length + at + 1, setSize: tops, kind: "helpers", row });
  if (list.outside !== undefined) rows.push({ key: list.outside.key, level: 1, posInSet: tops, setSize: tops, kind: "outside", row: list.outside });
  return rows;
}

export interface UsageTreeProps {
  readonly list: ToolList;
  readonly name: string;
  readonly colour: string;
  readonly setup: Setup | undefined;
  readonly open: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly showAll: boolean;
  readonly onShowAll: () => void;
  readonly onSelectItem: (itemId: string) => void;
}

export function UsageTree({ list, name, colour, setup, open, onToggle, showAll, onShowAll, onSelectItem }: UsageTreeProps) {
  const grid = useRef<HTMLDivElement>(null);
  const [lastKey, setLastKey] = useState<string | undefined>(undefined);
  const rows = visibleRows(list, open, showAll);
  // The one tab stop: the row that had focus last, or the first row when it is gone.
  const stop = rows.some((row) => row.key === lastKey) ? lastKey : rows[0]?.key;
  const rowEl = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-tree-key]") : null);
  // "Show all" sits under the last workflow (and what is open under it), before the helpers. The arrow keys skip it; Tab reaches its link.
  const firstOther = rows.findIndex((row) => row.kind === "helpers" || row.kind === "outside");
  const moreAt = list.workflows.length > LIST_ROWS ? (firstOther < 0 ? rows.length : firstOther) : -1;
  const showAllRow = (
    <div role="row" aria-level={1} className="ins-rank-more">
      <span role="gridcell">
        <Button variant="link" aria-expanded={showAll} onClick={onShowAll}>
          {showAll ? LIST_TEXT.showLess : LIST_TEXT.showAll(list.workflows.length)}
        </Button>
      </span>
    </div>
  );
  const focusRow = (key: string | undefined) => [...(grid.current?.querySelectorAll<HTMLElement>("[data-tree-key]") ?? [])].find((el) => el.dataset.treeKey === key)?.focus();

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Cmd, Ctrl and Alt keys belong to the app and the browser, not to the tree.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const el = rowEl(event.target);
    const index = rows.findIndex((row) => row.key === el?.dataset.treeKey);
    const row = rows[index];
    if (el === null || row === undefined) return;
    let to: TreeRow | undefined;
    switch (event.key) {
      case "ArrowDown":
        to = rows[index + 1];
        break;
      case "ArrowUp":
        to = rows[index - 1];
        break;
      case "Home":
        to = rows[0];
        break;
      case "End":
        to = rows.at(-1);
        break;
      case "ArrowRight":
        if (!canOpen(row)) break;
        if (isOpen(row)) to = rows[index + 1];
        else onToggle(row.key);
        break;
      case "ArrowLeft":
        if (isOpen(row)) onToggle(row.key);
        else to = rows.find((candidate) => candidate.key === row.parent);
        break;
      case "Enter":
      case " ":
        // On the item's own link the browser's click does it.
        if (event.target !== el) return;
        if (canOpen(row)) onToggle(row.key);
        else if (row.kind === "item") onSelectItem(row.item.itemId);
        break;
      default:
        return;
    }
    event.preventDefault();
    if (to !== undefined) focusRow(to.key);
  };

  return (
    // The handlers sit on the grid and act on the row that holds the event; each row is itself focusable.
    <div ref={grid} className="ins-rank" role="treegrid" aria-label={`${name}: ${list.header}`} data-group="workflow" onKeyDown={onKeyDown} onFocus={(event) => setLastKey((previous) => rowEl(event.target)?.dataset.treeKey ?? previous)}>
      <div className="ins-rank-row ins-rank-head" role="row">
        <span role="columnheader">{LIST_TEXT.workflowTree}</span>
        <span role="columnheader">{LIST_TEXT.agent}</span>
        <span role="columnheader">{LIST_TEXT.model}</span>
        <span role="columnheader" aria-label={LIST_TEXT.share} />
        <span role="columnheader" className="ins-rank-num">
          {list.header}
        </span>
        <span role="columnheader" className="ins-rank-num">
          {LIST_TEXT.runs}
        </span>
      </div>
      {rows.map((row, index) => (
        <Fragment key={row.key}>
          {index === moreAt && showAllRow}
          <TreeLine row={row} scale={list.scale} colour={row.kind === "outside" ? "var(--chart-other)" : colour} setup={setup} tabStop={row.key === stop} onToggle={onToggle} onSelectItem={onSelectItem} />
        </Fragment>
      ))}
      {moreAt === rows.length && showAllRow}
    </div>
  );
}

interface TreeLineProps {
  readonly row: TreeRow;
  readonly scale: number;
  readonly colour: string;
  readonly setup: Setup | undefined;
  readonly tabStop: boolean;
  readonly onToggle: (key: string) => void;
  readonly onSelectItem: (itemId: string) => void;
}

function TreeLine({ row, scale, colour, setup, tabStop, onToggle, onSelectItem }: TreeLineProps) {
  const openable = canOpen(row);
  // An item's title is cut with an ellipsis; its row (the tree's focus unit) shows it whole on hover and keyboard focus.
  const tip = useTip(undefined, row.kind !== "item");
  useEscapeDismiss(tip.open, tip.dismiss);
  const tipId = useId();
  const anchor = `--ins-title-${tipId.replace(/[^a-zA-Z0-9]/g, "")}`;
  const cells = cellsOf(row, setup, onSelectItem, anchor);
  return (
    <div
      {...tip.triggers}
      role="row"
      className={`ins-rank-row ins-tree-row${row.level > 1 ? " ins-rank-sub" : ""}`}
      data-tree-key={row.key}
      data-level={row.level}
      aria-level={row.level}
      aria-posinset={row.posInSet}
      aria-setsize={row.setSize}
      aria-expanded={openable ? isOpen(row) : undefined}
      tabIndex={tabStop ? 0 : -1}
      onClick={openable ? () => onToggle(row.key) : undefined}
    >
      <span role="gridcell" className="ins-rank-first">
        <span className="ins-chevron" aria-hidden="true">
          {openable && <ChevronIcon />}
        </span>
        {cells.name}
        {tip.open && row.kind === "item" && (
          <Tooltip id={tipId} anchor={anchor} className="ins-title-tip" decorative>
            {row.item.title}
          </Tooltip>
        )}
      </span>
      <span role="gridcell" className="ins-rank-cell ins-rank-agents">
        {cells.agent}
      </span>
      <span role="gridcell" className="ins-rank-cell">
        {cells.model}
      </span>
      <Bar role="gridcell" value={cells.value} scale={scale} colour={colour} level={row.level} />
      <span role="gridcell" className="mono ins-rank-num ins-rank-value">
        {cells.text}
      </span>
      <span role="gridcell" className="ins-rank-num ins-rank-facts">
        {cells.facts}
      </span>
    </div>
  );
}

function ModelMark({ cliId, model }: { readonly cliId: AiCliId; readonly model: string }) {
  return (
    <span className="ins-model" title={model}>
      <BackendMark cliId={cliId} size={12} />
      <span className="mono ins-model-name">{shortModel(model)}</span>
    </span>
  );
}

interface Cells {
  readonly name: ReactNode;
  readonly agent?: ReactNode;
  readonly model?: ReactNode;
  readonly value: number;
  readonly text: string;
  readonly facts?: string | undefined;
}

function cellsOf(row: TreeRow, setup: Setup | undefined, onSelectItem: (itemId: string) => void, titleAnchor: string): Cells {
  switch (row.kind) {
    case "workflow":
      return { name: <span className="ins-rank-name"><WorkflowName workflowId={row.workflow.workflowId} setup={setup} /></span>, value: row.workflow.value, text: row.workflow.text, facts: row.workflow.facts };
    case "step":
      return {
        name: <span className="ins-rank-name">{row.step.stepName}</span>,
        agent: <AgentRing agentId={row.step.agentId} agents={setup?.agents ?? []} />,
        model: <ModelMark cliId={row.step.cliId} model={row.step.model} />,
        value: row.step.value,
        text: row.step.text,
        facts: row.step.facts,
      };
    case "item":
      return {
        name: (
          <span className="ins-rank-name" style={{ anchorName: titleAnchor } as CSSProperties}>
            {/* Not a tab stop of its own: the tree is one, and Enter on its row opens the item. */}
            <Button variant="quiet" tabIndex={-1} onClick={() => onSelectItem(row.item.itemId)}>
              {row.item.title}
            </Button>
          </span>
        ),
        value: row.item.value,
        text: row.item.text,
        facts: row.item.facts,
      };
    case "more":
      return { name: <span className="ins-rank-name muted">{LIST_TEXT.more(row.count)}</span>, value: 0, text: row.text, facts: undefined };
    case "helpers":
      return { name: <span className="ins-rank-name">{row.row.name}</span>, model: row.row.model === undefined ? undefined : <ModelMark cliId={row.row.cliId} model={row.row.model} />, value: row.row.value, text: row.row.text, facts: row.row.facts };
    case "outside":
      return { name: <span className="ins-rank-name">{row.row.name}</span>, value: row.row.value, text: row.row.text, facts: row.row.facts };
  }
}
