// A tooltip for something that has no room for its explanation. `HelpTip` is a small "?" button
// beside a control: it opens on hover, on keyboard focus and on a click (a click pins it open until
// the next click, Escape or a click elsewhere). `TipRow` is a focusable row of a list that opens the
// same tooltip on hover and keyboard focus and starts nothing. The text is React text, never HTML.
import { type CSSProperties, type ReactNode, useEffect, useId, useRef } from "react";
import { Tooltip } from "./Tooltip.js";
import { useEscapeDismiss, useTip } from "./useTip.js";

const anchorOf = (id: string) => `--help-${id.replace(/[^a-zA-Z0-9]/g, "")}`;

export interface HelpTipProps {
  /** What the tooltip says. */
  readonly text: string;
  /** The button's name for a screen reader: `About Suggest checks`. */
  readonly label: string;
  readonly className?: string | undefined;
}

export function HelpTip({ text, label, className }: HelpTipProps) {
  const id = useId();
  const anchor = anchorOf(id);
  const tipId = `${anchor.slice(2)}-tip`;
  const { open, pinned, dismiss, togglePin, unpin, triggers } = useTip(undefined);
  const host = useRef<HTMLSpanElement>(null);
  useEscapeDismiss(open, dismiss);
  // A click elsewhere lets a pinned tooltip go.
  useEffect(() => {
    if (!pinned) return;
    const away = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) unpin();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [pinned, unpin]);
  return (
    <span ref={host} className={["help-tip", className].filter(Boolean).join(" ")} {...triggers}>
      <button type="button" className="help-tip-button" aria-label={label} aria-describedby={open ? tipId : undefined} aria-expanded={open} style={{ anchorName: anchor } as CSSProperties} onClick={togglePin}>
        <span className="help-tip-mark" aria-hidden="true">
          ?
        </span>
      </button>
      {open && (
        <Tooltip id={tipId} anchor={anchor} className="help-tip-text">
          {text}
        </Tooltip>
      )}
    </span>
  );
}

export interface TipRowProps {
  readonly text: string;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** A list row that can be focused and starts nothing: its tooltip opens on hover and on keyboard focus. */
export function TipRow({ text, className, children }: TipRowProps) {
  const id = useId();
  const anchor = anchorOf(id);
  const tipId = `${anchor.slice(2)}-tip`;
  const { open, dismiss, triggers } = useTip(undefined);
  useEscapeDismiss(open, dismiss);
  return (
    <li className={["tip-row", className].filter(Boolean).join(" ")} tabIndex={0} aria-describedby={open ? tipId : undefined} style={{ anchorName: anchor } as CSSProperties} {...triggers}>
      {children}
      {open && (
        <Tooltip id={tipId} anchor={anchor} className="help-tip-text">
          {text}
        </Tooltip>
      )}
    </li>
  );
}
