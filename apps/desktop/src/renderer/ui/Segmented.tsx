// Segmented: a row of options where exactly one is chosen, as a radio group. The chosen option
// shows a ✓ before its words, so colour is never the only signal. Arrow keys, Home and End move
// the choice (and the focus with it); only the chosen option is in the Tab order.
import type { KeyboardEvent, ReactNode } from "react";
import { Button } from "./Button.js";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  /** Drawn in place of the label, which then names the option for screen readers and as its hover title. */
  readonly icon?: ReactNode;
  /** A mark drawn before the label (it stays decorative: the label still names the option). */
  readonly lead?: ReactNode;
  /** A number drawn after the label; it takes the `tone` colour while it is above zero. */
  readonly count?: number | undefined;
  readonly tone?: "warn" | "fail" | undefined;
}

export interface SegmentedProps<T extends string> {
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  /** The id of the element that names the group; or use `label`. */
  readonly labelledBy?: string | undefined;
  /** What the group chooses, for screen readers, when no element names it. */
  readonly label?: string | undefined;
  readonly className?: string | undefined;
  /** `compact` is the 28px row of a filter bar, in place of the full control height. */
  readonly size?: "compact" | undefined;
}

export function Segmented<T extends string>({ options, value, onChange, labelledBy, label, className, size }: SegmentedProps<T>) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = options.findIndex((option) => option.value === value);
    const last = options.length - 1;
    // With nothing chosen yet, the first arrow goes to the first option.
    const to = event.key === "ArrowRight" || event.key === "ArrowDown" ? at + 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (at < 0 ? 0 : at - 1) : event.key === "Home" ? 0 : event.key === "End" ? last : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const index = (to + options.length) % options.length;
    const next = options[index];
    if (next === undefined) return;
    onChange(next.value);
    // The group re-renders with the new option in the Tab order; focus follows it.
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
  };
  return (
    <div className={["segmented", size === "compact" && "segmented-compact", className].filter(Boolean).join(" ")} role="radiogroup" aria-labelledby={labelledBy} aria-label={labelledBy === undefined ? label : undefined} onKeyDown={onKeyDown}>
      {options.map((option, index) => {
        const chosen = option.value === value;
        // With nothing chosen yet, the first option is the one Tab reaches.
        const tabbable = chosen || (index === 0 && !options.some((other) => other.value === value));
        return (
          <Button
            key={option.value}
            variant="plain"
            className="segmented-option"
            data-value={option.value}
            role="radio"
            aria-checked={chosen}
            aria-label={option.icon === undefined ? undefined : option.label}
            title={option.icon === undefined ? undefined : option.label}
            tabIndex={tabbable ? 0 : -1}
            onClick={() => onChange(option.value)}
          >
            {chosen ? (
              <span className="segmented-check" aria-hidden="true">
                ✓
              </span>
            ) : null}
            {option.icon === undefined ? option.lead : null}
            {option.icon ?? <span className="segmented-label">{option.label}</span>}
            {option.count !== undefined && (
              <span className="segmented-count mono" data-tone={option.count > 0 ? option.tone : undefined}>
                {option.count}
              </span>
            )}
          </Button>
        );
      })}
    </div>
  );
}
