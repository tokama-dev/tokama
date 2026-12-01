// TermLog: a scrolling log of rows on a dark ground: time, a kind word, text, and a link at the end.
// The kind word carries the meaning of a row and its colour only repeats it. Row text is drawn as
// a React text node and never as markup, and no link is made from it: a row's link is the one
// the screen puts in `link`. While `following`, the log keeps its newest row in view; scrolling
// away from the end tells the screen (`onFollowingChange(false)`), which decides what comes next.
import { type ReactNode, useLayoutEffect, useRef } from "react";

/** The kinds of row, for the colour of the row's edge and words. */
export type TermTone = "say" | "run" | "edit" | "read" | "out" | "ask" | "error" | "event" | "gap";

export interface TermRow {
  readonly id: string;
  readonly tone: TermTone;
  /** Empty for a row that goes on from the one above (a command's output). */
  readonly time: string;
  /** The kind word, e.g. `$ run`; empty for a row that goes on from the one above. */
  readonly word: string;
  /** Plain text. Line breaks stay. */
  readonly text: string;
  /** What follows the text in the same cell: a status line, a cursor. */
  readonly note?: ReactNode;
  /** The link at the row's end. */
  readonly link?: ReactNode;
}

export interface TermLogProps {
  readonly rows: readonly TermRow[];
  /** Names the log for screen readers. */
  readonly label: string;
  /** Keep the newest row in view as rows come. */
  readonly following: boolean;
  readonly onFollowingChange: (following: boolean) => void;
  /** The bar under the rows. */
  readonly foot?: ReactNode;
  /** Shown when there are no rows. */
  readonly empty?: string;
  readonly className?: string | undefined;
}

/** How far from the end the reader may be and still count as at the end. */
const AT_END_PX = 8;

export function TermLog({ rows, label, following, onFollowingChange, foot, empty, className }: TermLogProps) {
  const body = useRef<HTMLDivElement>(null);
  // Set while the log moves itself to the end, so that move is not taken for the reader's scroll.
  const moving = useRef(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (!following || element === null) return;
    moving.current = true;
    element.scrollTop = element.scrollHeight;
  }, [following, rows]);
  return (
    <div className={["term", className].filter(Boolean).join(" ")}>
      <div
        className="term-body"
        role="log"
        aria-label={label}
        tabIndex={0}
        ref={body}
        onScroll={(event) => {
          const element = event.currentTarget;
          const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < AT_END_PX;
          if (moving.current) {
            moving.current = false;
            if (atEnd) return;
          }
          if (following && !atEnd) onFollowingChange(false);
        }}
      >
        {rows.length === 0 && empty !== undefined ? (
          <p className="term-empty">{empty}</p>
        ) : (
          rows.map((row) => (
            <div key={row.id} className="term-row" data-tone={row.tone}>
              <span className="term-time">{row.time}</span>
              <span className="term-word">{row.word}</span>
              <span className="term-text">
                {row.text}
                {row.note}
              </span>
              <span className="term-link">{row.link}</span>
            </div>
          ))
        )}
      </div>
      {foot !== undefined && <div className="term-foot">{foot}</div>}
    </div>
  );
}
