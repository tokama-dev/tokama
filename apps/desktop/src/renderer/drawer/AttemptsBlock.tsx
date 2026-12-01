// "How it got here" under the result card of an item that ran a step more than once: one measured
// line, and behind "Show attempts" one row per attempt (why it ran, what its agent says, its
// checks, what it changed) and the grid of each check command over the attempts. Closed in the
// drawer, open in the full view. Agent words and check commands are rendered as React text only.
import type { ItemRecord, ItemUsage, Setup } from "@tokama/core";
import { useEffect, useId, useState } from "react";
import { Button } from "../ui/Button.js";
import { Inline } from "../ui/Markdown.js";
import { StatusMark } from "../ui/status.js";
import { Table } from "../ui/Table.js";
import { type AttemptRow, attemptsView, type ChecksAt, type ChecksGrid, shownRows } from "./attempts-view.js";

const TEXT = {
  label: "How it got here",
  measured: "Tokama measured",
  show: "Show attempts ▾",
  hide: "Hide attempts ▴",
  more: (count: number) => `${count} more`,
  says: (agent: string) => `${agent} says: `,
  asks: (agent: string) => `${agent} asks: `,
  attempt: "Attempt",
  why: "Why it ran",
  agent: "The agent says",
  checks: "Checks · Tokama",
  changed: "Changed since the attempt before · Tokama",
  grid: "Checks over the attempts",
  command: "Check command",
  open: (command: string, column: string, word: string) => `${command}, ${column}: ${word}. Open the Checks tab at this attempt`,
} as const;

export interface AttemptsBlockProps {
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  readonly usage: ItemUsage | undefined;
  /** The full view: the attempts start open. */
  readonly full: boolean;
  /** A grid cell: the Checks tab, with that step's attempt open. */
  readonly onShowChecksAt: (at: ChecksAt) => void;
}

export function AttemptsBlock({ item, setup, usage, full, onShowChecksAt }: AttemptsBlockProps) {
  const [open, setOpen] = useState(full);
  const [allRows, setAllRows] = useState(false);
  const bodyId = useId();
  // The drawer and the full view are one card in two sizes: moving between them takes the new size's default.
  useEffect(() => setOpen(full), [full]);
  const view = attemptsView(item, setup, usage);
  if (view === undefined) return null;
  const { head, hidden, tail } = shownRows(view.rows, allRows);
  return (
    <section className="how" aria-label={TEXT.label}>
      <div className="how-head">
        <h3 className="rc-label">{TEXT.label}</h3>
        <span className="how-measured">{TEXT.measured}</span>
      </div>
      <p className="how-line">{view.line}</p>
      <Button variant="link" className="how-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        {open ? TEXT.hide : TEXT.show}
      </Button>
      <div id={bodyId} className="how-body" hidden={!open}>
        <ol className="att-list">
          <li className="att-head" aria-hidden="true">
            <span>{TEXT.attempt}</span>
            <span>{TEXT.agent}</span>
            <span>{TEXT.checks}</span>
            <span>{TEXT.changed}</span>
          </li>
          {head.map((row) => (
            <Row key={row.key} row={row} />
          ))}
          {hidden > 0 && (
            <li className="att-more">
              <Button variant="link" onClick={() => setAllRows(true)}>
                {TEXT.more(hidden)}
              </Button>
            </li>
          )}
          {tail.map((row) => (
            <Row key={row.key} row={row} />
          ))}
        </ol>
        {view.grid !== undefined && <Grid grid={view.grid} onShowChecksAt={onShowChecksAt} />}
      </div>
    </section>
  );
}

function Row({ row }: { readonly row: AttemptRow }) {
  if (row.answer !== undefined) {
    return (
      <li className="att-row att-answer">
        <span className="att-name">
          <span className="att-step">{row.name}</span> <span className="att-why">{row.why}</span>
        </span>
        <span className="att-says">{row.answer}</span>
      </li>
    );
  }
  return (
    <li className="att-row" data-run-failed={row.runFailed === undefined ? undefined : "true"}>
      <span className="att-name">
        <span className="att-step">{row.name}</span> <span className="att-why">{row.why}</span>
      </span>
      {row.runFailed !== undefined ? (
        <span className="att-failed">
          <StatusMark status={row.runFailed.mark} word="spoken" /> {row.runFailed.text}
          {row.asks !== undefined && (
            <span className="att-asked">
              <span className="att-who">{TEXT.asks(row.asks.agent)}</span>
              {row.asks.text}
            </span>
          )}
        </span>
      ) : (
        <>
          <span className="att-says">
            {row.says !== undefined && (
              <>
                <span className="att-who">{TEXT.says(row.says.agent)}</span>
                <Inline text={row.says.text} />
              </>
            )}
          </span>
          <span className="att-checks">
            {row.checks !== undefined ? (
              <>
                <StatusMark status={row.checks.mark} word="spoken" /> {row.checks.text}
              </>
            ) : (
              row.reviewNote
            )}
          </span>
          <span className="att-changed">{row.changed}</span>
        </>
      )}
    </li>
  );
}

function Grid({ grid, onShowChecksAt }: { readonly grid: ChecksGrid; readonly onShowChecksAt: (at: ChecksAt) => void }) {
  return (
    <Table caption={TEXT.grid} visibleCaption className="att-grid">
      <thead>
        <tr>
          <th scope="col">{TEXT.command}</th>
          {grid.columns.map((column) => (
            <th key={column.key} scope="col">
              {column.name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {grid.rows.map((row) => (
          <tr key={row.command}>
            <th scope="row">{row.command}</th>
            {row.cells.map((cell, index) => {
              const at = cell.at;
              return (
                <td key={grid.columns[index]!.key}>
                  {at === undefined ? (
                    <StatusMark status={cell.mark} word="visible" />
                  ) : (
                    <Button variant="link" inline aria-label={TEXT.open(row.command, grid.columns[index]!.name, cell.mark.word)} onClick={() => onShowChecksAt(at)}>
                      <StatusMark status={cell.mark} word="visible" />
                    </Button>
                  )}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
