// The flags of a change: what Tokama measured on it, one line each with a symbol, words and a
// count. "!" in amber marks a flag that raises the risk word, the flag icon in grey the others, and
// the symbol has a word for screen readers, so colour is never the only signal. A flag with an
// `onSelect` is a button: it picks that flag, and picking the picked one again clears it. Paths,
// package names and every other engine text are rendered as React text only.
import type { Flag, FlagKind } from "@tokama/core";
import { type ReactNode, useState } from "react";
import { flagCount, flagLabel, flagNamed, type FlagsView, moreFlags, raisesRisk } from "../../shared/flag-words.js";
import { Button } from "./Button.js";
import { shownPath } from "./DiffView.js";
import { FlagIcon } from "./icons.js";

const TEXT = {
  raises: "raises the risk",
  flag: "flag",
  and: (count: number) => ` and ${count} more`,
} as const;

/** The symbol of a flag: "!" when it raises the risk, the flag icon when it does not, each with its word. */
export function FlagMark({ kind }: { readonly kind: FlagKind }) {
  const raising = raisesRisk(kind);
  return (
    <>
      <span className="flag-mark" data-raising={raising || undefined} aria-hidden="true">
        {raising ? "!" : <FlagIcon />}
      </span>
      <span className="visually-hidden">{raising ? TEXT.raises : TEXT.flag}: </span>
    </>
  );
}

/** What a flag names under its words: the first files or packages, then "and N more". */
function Named({ flag }: { readonly flag: Flag }) {
  const { items, more } = flagNamed(flag);
  if (items.length === 0) return null;
  return (
    <span className="flag-named mono">
      {items.map((item, index) => (
        <span key={index}>
          {index > 0 && ", "}
          <bdi>{shownPath(item)}</bdi>
        </span>
      ))}
      {more > 0 && TEXT.and(more)}
    </span>
  );
}

export interface FlagListProps {
  readonly view: FlagsView;
  /**
   * The flag the Diff tab is cut to, drawn pressed. Pass the prop (even as `undefined`, for none picked) to make
   * the buttons toggles; leave it out and they are plain buttons with no pressed state.
   */
  readonly selected?: FlagKind | undefined;
  /** A click on a flag; without it the flags are plain lines. */
  readonly onSelect?: ((kind: FlagKind) => void) | undefined;
  /** Names the list for screen readers: "Flags". */
  readonly label?: string;
}

/** The flags, six lines and then "N more flags" that shows the rest. */
export function FlagList(props: FlagListProps) {
  const { view, selected, onSelect, label = "Flags" } = props;
  const toggles = "selected" in props;
  const [all, setAll] = useState(false);
  const flags = all ? view.all : view.shown;
  return (
    <>
      <ul className="flag-list" aria-label={label}>
        {flags.map((flag) => {
          const body: ReactNode = (
            <>
              <FlagMark kind={flag.kind} />
              <span className="flag-name">{flagLabel(flag.kind)}</span>
              <Named flag={flag} />
              <span className="flag-count mono">{flagCount(flag)}</span>
            </>
          );
          return (
            <li key={flag.kind}>
              {onSelect === undefined ? (
                <span className="flag-row">{body}</span>
              ) : (
                <Button variant="plain" className="flag-row" aria-pressed={toggles ? selected === flag.kind : undefined} onClick={() => onSelect(flag.kind)}>
                  {body}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {view.more > 0 && !all && (
        <Button variant="link" className="flag-more" onClick={() => setAll(true)}>
          {moreFlags(view.more)}
        </Button>
      )}
    </>
  );
}

export interface FlagLineProps {
  readonly flags: readonly Flag[];
  /** Flags past the ones given, counted as "N more flags". */
  readonly more: number;
  /** A click on a flag; without it the flags are plain words. */
  readonly onSelect?: ((kind: FlagKind) => void) | undefined;
  readonly label?: string;
}

/** The short form: each flag as symbol, words and its number, on one line that wraps. */
export function FlagLine({ flags, more, onSelect, label = "Flags" }: FlagLineProps) {
  return (
    <ul className="flag-line" aria-label={label}>
      {flags.map((flag) => {
        const body: ReactNode = (
          <>
            <FlagMark kind={flag.kind} />
            <span>{flagLabel(flag.kind)}</span>
            <span className="flag-num mono" title={flagCount(flag)}>
              {flag.count}
              <span className="visually-hidden"> {flagCount(flag).replace(/^\d+ /, "")}</span>
            </span>
          </>
        );
        return (
          <li key={flag.kind}>
            {onSelect === undefined ? (
              <span className="flag-item">{body}</span>
            ) : (
              <Button variant="plain" className="flag-item" onClick={() => onSelect(flag.kind)}>
                {body}
              </Button>
            )}
          </li>
        );
      })}
      {more > 0 && <li className="flag-item flag-rest">{moreFlags(more)}</li>}
    </ul>
  );
}
