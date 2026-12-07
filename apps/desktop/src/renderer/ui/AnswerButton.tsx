// "Answer N →": the filled button of a card, row or bar that has open questions. N is the count; the
// words and the number carry the meaning. It pulses once when its item first arrives (the ring in
// motion.css), not on every later mount of the page, and never with reduced motion, then stays still.
import { useEffect, useState } from "react";
import { Button } from "./Button.js";

/** The questions whose button has pulsed in this session: a return from the full view, a page switch or a regroup does not pulse again; a new question of the item does. */
const pulsed = new Set<string>();

/** The question was shown another way (the wizard opened on it): its button, when it comes, does not pulse. */
export function markPulsed(key: string): void {
  pulsed.add(key);
}

/** For tests: forgets the items that pulsed. */
export function forgetPulses(): void {
  pulsed.clear();
}

export interface AnswerButtonProps {
  /** The open questions; the button shows nothing for none. */
  readonly count: number;
  /** Names the item in the accessible name, where several items share a page. */
  readonly context?: string | undefined;
  /** The question it answers (the item and its decision): the button pulses on the first mount for it only. Without it the button pulses on each mount. */
  readonly pulseKey?: string | undefined;
  readonly className?: string | undefined;
  /** "sm" inside a list row or a card; a bar uses the default. */
  readonly size?: "sm" | undefined;
  readonly onClick: () => void;
}

export function AnswerButton({ count, context, pulseKey, className, size, onClick }: AnswerButtonProps) {
  // Decided on the first render; it is remembered once the button is on screen (a double render must not decide twice).
  const [ring] = useState(() => pulseKey === undefined || !pulsed.has(pulseKey));
  useEffect(() => {
    if (pulseKey !== undefined && count > 0) pulsed.add(pulseKey);
  }, [pulseKey, count]);
  if (count <= 0) return null;
  const label = `Answer ${count}`;
  return (
    <Button variant="primary" size={size} className={["answer-btn", className].filter(Boolean).join(" ")} {...(ring && { "data-ring": "once" })} aria-label={context === undefined ? undefined : `${label}: ${context}`} onClick={onClick}>
      <span>{label}</span>
      <span aria-hidden="true">→</span>
    </Button>
  );
}
