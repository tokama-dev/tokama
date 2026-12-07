// "Answer N →": the filled button of a card, row or bar that has open questions. N is the count; the
// words and the number carry the meaning. It pulses once when its item first arrives (the ring in
// motion.css), not on every later mount of the page, and never with reduced motion, then stays still.
import { useEffect, useState } from "react";
import { Button } from "./Button.js";

/** The items whose button has pulsed in this session: a return from the full view, a page switch or a regroup does not pulse again. */
const pulsed = new Set<string>();

/** For tests: forgets the items that pulsed. */
export function forgetPulses(): void {
  pulsed.clear();
}

export interface AnswerButtonProps {
  /** The open questions; the button shows nothing for none. */
  readonly count: number;
  /** Names the item in the accessible name, where several items share a page. */
  readonly context?: string | undefined;
  /** The item's id: its button pulses on the first mount only. Without it the button pulses on each mount. */
  readonly itemId?: string | undefined;
  readonly className?: string | undefined;
  /** "sm" inside a list row or a card; a bar uses the default. */
  readonly size?: "sm" | undefined;
  readonly onClick: () => void;
}

export function AnswerButton({ count, context, itemId, className, size, onClick }: AnswerButtonProps) {
  // Decided on the first render; it is remembered once the button is on screen (a double render must not decide twice).
  const [ring] = useState(() => itemId === undefined || !pulsed.has(itemId));
  useEffect(() => {
    if (itemId !== undefined && count > 0) pulsed.add(itemId);
  }, [itemId, count]);
  if (count <= 0) return null;
  const label = `Answer ${count}`;
  return (
    <Button variant="primary" size={size} className={["answer-btn", className].filter(Boolean).join(" ")} {...(ring && { "data-ring": "once" })} aria-label={context === undefined ? undefined : `${label}: ${context}`} onClick={onClick}>
      <span>{label}</span>
      <span aria-hidden="true">→</span>
    </Button>
  );
}
