// The Flags block of a change: what Tokama measured, one line per flag, on the commit approval and
// on the result card. A change with no flags recorded says nothing; one with none says so, and
// says what was not scanned, so "no flags" never stands for lines or packages nobody read.
import type { ChangeSummary, FlagKind } from "@tokama/core";
import { flagsView } from "../../shared/flag-words.js";
import type { ReactNode } from "react";
import { FlagLine, FlagList } from "../ui/FlagList.js";
import { StatusMark } from "../ui/status.js";

const TEXT = {
  label: "Flags",
  hint: "click one to see only its files or lines",
  none: "No flags on this change",
  noneFound: "No flags found",
} as const;

export interface FlagsBlockProps {
  readonly change: ChangeSummary | undefined;
  readonly selected?: FlagKind | undefined;
  /** A click on a flag: the Diff tab cut to it. Without it the flags are plain lines. */
  readonly onSelect?: ((kind: FlagKind) => void) | undefined;
}

export interface FlagsLineProps {
  readonly change: FlagsBlockProps["change"];
  /** What the line is for, before the flags: "Flags", "Before it leaves the branch". */
  readonly label: string;
  /** A click on a flag. Without it the flags are plain words. */
  readonly onSelect?: ((kind: FlagKind) => void) | undefined;
  /** At the end of the line: a button or link. */
  readonly extra?: ReactNode;
}

/** The flags on one line, in short form, for the full view's bar and above the Finish buttons. Nothing when there are no flags to name. */
export function FlagsLine({ change, label, onSelect, extra }: FlagsLineProps) {
  const view = flagsView(change);
  if (view === undefined || view.total === 0) return null;
  return (
    <div className="finish-flags">
      <span>{label}</span>
      <FlagLine flags={view.shown} more={view.more} onSelect={onSelect} label={label} />
      {view.notes.map((note) => (
        <span key={note}>{note}</span>
      ))}
      {extra}
    </div>
  );
}

export function FlagsBlock(props: FlagsBlockProps) {
  const { change, selected, onSelect } = props;
  const view = flagsView(change);
  if (view === undefined) return null;
  return (
    <section className="flags-block" aria-label={TEXT.label}>
      {view.total === 0 ? (
        <p className="flags-none">
          <StatusMark status={view.notes.length === 0 ? "passed" : "unknown"} />
          {view.notes.length === 0 ? TEXT.none : TEXT.noneFound}
        </p>
      ) : (
        <>
          <h3 className="flags-head">
            <span>{TEXT.label}</span>
            <span className="muted">
              {view.total}
              {onSelect !== undefined && ` · ${TEXT.hint}`}
            </span>
          </h3>
          {/* Toggles only when the caller says which flag is picked (even none): a list that only opens a flag has no pressed state. */}
          <FlagList view={view} {...("selected" in props && { selected })} onSelect={onSelect} />
        </>
      )}
      {view.notes.map((note) => (
        <p key={note} className="flags-note">
          {note}
        </p>
      ))}
    </section>
  );
}
