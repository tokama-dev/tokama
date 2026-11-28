// A switch: a label, then the words On or Off and a track with a knob. The word is always there, so
// colour and position are never the only signal. The control is a button with role "switch"; an
// undefined `on` (not read yet) or `disabled` greys it out.
import { useId } from "react";
import { Button } from "./Button.js";

export interface SwitchProps {
  /** What the switch decides, said once: it is the control's accessible name too. */
  readonly label: string;
  readonly on: boolean | undefined;
  readonly onFlip: () => void;
  /** A change is being applied: the switch cannot be pressed again yet. */
  readonly pending?: boolean;
  readonly disabled?: boolean;
  readonly className?: string | undefined;
}

export function Switch({ label, on, onFlip, pending = false, disabled = false, className }: SwitchProps) {
  const labelId = useId();
  return (
    <span className={["switch", className].filter(Boolean).join(" ")}>
      <span id={labelId}>{label}</span>
      <Button variant="plain" className="switch-button" role="switch" aria-checked={on === true} aria-labelledby={labelId} disabled={on === undefined || pending || disabled} onClick={onFlip}>
        <span className="switch-word">{on === true ? "On" : "Off"}</span>
        <span className="switch-track" data-on={on === true || undefined}>
          <span className="switch-knob" />
        </span>
      </Button>
    </span>
  );
}
