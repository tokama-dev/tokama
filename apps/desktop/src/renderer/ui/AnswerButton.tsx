// "Answer N →": the filled button of a card, row or bar that has open questions. N is the count; the
// words and the number carry the meaning. It pulses once when it first shows (the ring in motion.css)
// and never with reduced motion, then stays still.
import { Button } from "./Button.js";

export interface AnswerButtonProps {
  /** The open questions; the button shows nothing for none. */
  readonly count: number;
  /** Names the item in the accessible name, where several items share a page. */
  readonly context?: string | undefined;
  readonly className?: string | undefined;
  /** "sm" inside a list row or a card; a bar uses the default. */
  readonly size?: "sm" | undefined;
  readonly onClick: () => void;
}

export function AnswerButton({ count, context, className, size, onClick }: AnswerButtonProps) {
  if (count <= 0) return null;
  const label = `Answer ${count}`;
  return (
    <Button variant="primary" size={size} className={["answer-btn", className].filter(Boolean).join(" ")} data-ring="once" aria-label={context === undefined ? undefined : `${label}: ${context}`} onClick={onClick}>
      <span>{label}</span>
      <span aria-hidden="true">→</span>
    </Button>
  );
}
