// One input of the workflow, drawn by its type: `text` as a multi-line field, `line` as a one-line field, and
// `choice` as a segmented control up to four options, else a dropdown. The label says "required" or "optional" in
// words. The value is the user's text: it is only ever a field's value, never rendered as markup.
import type { InputDef } from "@tokama/core";
import { useId } from "react";
import { Segmented } from "../ui/Segmented.js";
import { StatusMark } from "../ui/status.js";
import { Picker } from "./Picker.js";

/** The most options a segmented control takes; a choice with more is a dropdown. */
export const MAX_SEGMENTS = 4;
/** The longest `line` value the engine takes. */
const MAX_LINE = 200;
/** The longest `text` value the engine takes, in UTF-8 bytes; a character is at least one byte, so this never refuses what the engine takes. */
const MAX_TEXT = 64 * 1024;

const TEXT = {
  required: "required",
  optional: "optional",
  none: "none",
  choose: "Choose…",
  search: (label: string) => `Search ${label}`,
  said: (label: string) => `${label} is required.`,
} as const;

export interface InputFieldProps {
  readonly input: InputDef;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The field was left or Start was tried: a required field that is empty says so in words. */
  readonly tried: boolean;
  readonly onTouched: () => void;
}

export function InputField({ input, value, onChange, tried, onTouched }: InputFieldProps) {
  const id = useId();
  const said = tried && input.required && value.trim() === "";
  const sayId = `${id}-said`;
  const labelId = `${id}-label`;
  const words = (
    <>
      {input.label} <span className="np-muted">· {input.required ? TEXT.required : TEXT.optional}</span>
    </>
  );
  // An optional choice can be put back to nothing; a required one has no such option.
  const options = [...(input.required ? [] : [{ value: "", label: TEXT.none }]), ...(input.options ?? []).map((option) => ({ value: option, label: option }))];
  return (
    <div className="np-input" data-type={input.type}>
      {input.type === "choice" ? (
        <>
          <span id={labelId} className="np-fl">
            {words}
          </span>
          {(input.options?.length ?? 0) <= MAX_SEGMENTS ? (
            <Segmented options={options} value={value} onChange={(next) => (onTouched(), onChange(next))} labelledBy={labelId} />
          ) : (
            <Picker
              label={input.label}
              summary={value === "" ? (input.required ? TEXT.choose : TEXT.none) : value}
              searchLabel={TEXT.search(input.label)}
              multi={false}
              selected={new Set([value])}
              groups={[{ options: options.map((option) => ({ id: option.value, label: option.label })) }]}
              onPick={(next) => (onTouched(), onChange(next))}
            />
          )}
        </>
      ) : (
        <>
          <label htmlFor={`${id}-field`} className="np-fl">
            {words}
          </label>
          {input.type === "text" ? (
            <textarea id={`${id}-field`} className="np-input-field" rows={3} maxLength={MAX_TEXT} value={value} aria-describedby={said ? sayId : undefined} onBlur={onTouched} onChange={(event) => onChange(event.target.value)} />
          ) : (
            <input id={`${id}-field`} className="np-input-field" type="text" maxLength={MAX_LINE} value={value} aria-describedby={said ? sayId : undefined} onBlur={onTouched} onChange={(event) => onChange(event.target.value)} />
          )}
        </>
      )}
      {said && (
        <span id={sayId} className="np-input-said">
          <StatusMark status="failed" className="symbol" /> {TEXT.said(input.label)}
        </span>
      )}
    </div>
  );
}
