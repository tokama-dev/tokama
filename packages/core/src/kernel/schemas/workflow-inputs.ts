// The inputs a workflow asks for at Start: what the workflow declares, the values an item keeps, and
// the check that turns what a client sent into the values to keep. The values are the engineer's
// words: nothing here rewrites them, except the spaces around a one-line value.
import { z } from "zod";
import { err, ok, type Result } from "../result/index.js";
import { cutText } from "../text/index.js";
import { InputIdSchema } from "./ids.js";

export const INPUT_TYPES = ["text", "line", "choice"] as const;
export const MAX_INPUTS = 10;
export const MAX_INPUT_LABEL_CHARS = 60;
/** A `line` value and each option of a `choice`. */
export const MAX_INPUT_LINE_CHARS = 200;
/** A `text` value, in UTF-8 bytes. */
export const MAX_TEXT_BYTES = 64 * 1024;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 20;

// One line: no control character (line breaks included), no line or paragraph separator, and no
// bidirectional override or isolate, which would make the text read in another order than it is.
const NOT_ONE_LINE = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;
// Several lines: control characters other than tab, the line breaks and ESC. ESC stays because a
// log copied from a terminal or a CI run holds colour codes.
const NOT_TEXT = new RegExp(`(?![\\t\\n\\r${String.fromCharCode(0x1b)}])\\p{Cc}`, "u");

/** Whether the text is one printable line. */
export const isOneLine = (text: string): boolean => !NOT_ONE_LINE.test(text);
/** The line (from 1) of the first character that a `text` value does not accept, or `undefined` when it accepts all. */
export const firstRefusedTextLine = (text: string): number | undefined => {
  const at = text.search(NOT_TEXT);
  return at < 0 ? undefined : text.slice(0, at).split(/\r\n|\r|\n/).length;
};

const ONE_LINE_MESSAGE = "must be one line with no control characters";
/** A label or an option: one printable line. */
const oneLine = (max: number) => z.string().min(1).max(max).refine(isOneLine, ONE_LINE_MESSAGE);

export const InputLabelSchema = oneLine(MAX_INPUT_LABEL_CHARS);
export const InputOptionSchema = oneLine(MAX_INPUT_LINE_CHARS);
export const InputTypeSchema = z.enum(INPUT_TYPES);

/** One input a workflow declares, as the record and the setup summary carry it. */
export const InputDefSchema = z
  .strictObject({
    id: InputIdSchema,
    label: InputLabelSchema,
    type: InputTypeSchema,
    /** Only for `choice`: the values it takes. */
    options: z.array(InputOptionSchema).min(MIN_OPTIONS).max(MAX_OPTIONS).optional(),
    required: z.boolean(),
  })
  .superRefine((input, ctx) => {
    if ((input.type === "choice") !== (input.options !== undefined)) ctx.addIssue({ code: "custom", message: "options belong to a choice, and only to a choice" });
    if (input.options !== undefined && new Set(input.options).size !== input.options.length) ctx.addIssue({ code: "custom", message: "options must be different from each other" });
  });

/** The inputs of a workflow in file order. */
export const InputDefsSchema = z
  .array(InputDefSchema)
  .max(MAX_INPUTS)
  .refine((inputs) => new Set(inputs.map((input) => input.id)).size === inputs.length, "input ids must be different from each other");

/** What an item keeps: the value of each input that was given, by input id. A value is never empty. */
export const InputValuesSchema = z
  .record(InputIdSchema, z.string().min(1).max(MAX_TEXT_BYTES))
  .refine((values) => Object.keys(values).length <= MAX_INPUTS, `has more than ${MAX_INPUTS} entries`);

export type InputType = z.output<typeof InputTypeSchema>;
export type InputDef = z.output<typeof InputDefSchema>;
export type InputValues = z.output<typeof InputValuesSchema>;

const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * Checks what a client sent for a workflow's inputs and returns what the item keeps: the inputs
 * that were given, a one-line value with the spaces around it taken off, every other value as it
 * was written. An input left empty counts as not given. `undefined` when none was given. The
 * refusal names the input by its label.
 */
export function checkStartInputs(declared: readonly Pick<InputDef, "id" | "label" | "type" | "options" | "required">[], sent: Readonly<Record<string, string>> | undefined): Result<InputValues | undefined, string> {
  const given = sent ?? {};
  const unknown = Object.keys(given).find((id) => !declared.some((input) => input.id === id));
  if (unknown !== undefined) {
    const known = declared.length === 0 ? "This workflow takes no inputs." : `Its inputs are ${declared.map((input) => input.id).join(", ")}.`;
    return err(`This workflow has no input ${JSON.stringify(unknown.slice(0, 100))}. ${known}`);
  }
  const kept: Record<string, string> = {};
  for (const input of declared) {
    const name = `The input ${JSON.stringify(input.label)}`;
    const raw = Object.hasOwn(given, input.id) ? given[input.id] : undefined;
    if (raw !== undefined && typeof raw !== "string") return err(`${name} must be text.`);
    const value = input.type === "line" ? raw?.trim() : raw;
    if (value === undefined || value.trim() === "") {
      if (input.required) return err(`${name} is required: give it a value.`);
      continue;
    }
    if (input.type === "line") {
      if (value.length > MAX_INPUT_LINE_CHARS) return err(`${name} is longer than ${MAX_INPUT_LINE_CHARS} characters.`);
      if (!isOneLine(value)) return err(`${name} must be one line with no control characters.`);
    } else if (input.type === "text") {
      if (bytesOf(value) > MAX_TEXT_BYTES) return err(`${name} is longer than ${MAX_TEXT_BYTES / 1024} KiB.`);
      const refusedLine = firstRefusedTextLine(value);
      if (refusedLine !== undefined) return err(`${name} has a control character on line ${refusedLine} that Tokama does not accept (line breaks, tabs and colour codes are fine).`);
    } else if (!(input.options ?? []).includes(value)) {
      return err(`${name} must be one of: ${(input.options ?? []).join(", ")}.`);
    }
    kept[input.id] = value;
  }
  return ok(Object.keys(kept).length === 0 ? undefined : (kept as InputValues));
}

/**
 * The most UTF-16 units of one value that a reply carries. Ten values (`MAX_INPUTS`) of this length
 * stay under the 1 MiB message limit even when every unit is a control character, which JSON
 * writes as six bytes.
 */
export const MAX_INPUT_REPLY_CHARS = 16_000;

/** One input an item was started with, as the reply to `item_inputs` carries it. */
export const StartInputSchema = z.strictObject({
  id: InputIdSchema,
  label: InputLabelSchema,
  type: InputTypeSchema,
  /** The value as given, or its start (ending in `…`) when it is longer than `MAX_INPUT_REPLY_CHARS`. Absent: the input was not given. */
  value: z.string().min(1).max(MAX_INPUT_REPLY_CHARS).optional(),
  /** The length of the stored value in UTF-16 units, so a cut value can say how much is missing. Absent with `value`. */
  chars: z.int().min(1).max(MAX_TEXT_BYTES).optional(),
  /** The value given was longer than the reply carries; false when the input was not given. */
  truncated: z.boolean(),
});

export const StartInputsSchema = z.strictObject({ inputs: z.array(StartInputSchema).max(MAX_INPUTS) });

export type StartInputs = z.output<typeof StartInputsSchema>;

/**
 * The reply to `item_inputs`: one entry for each input the workflow declares (the item's own copy,
 * as it was at Start), in declared order, with its label and type. A value is cut when long; an
 * input that was not given has no `value`. A value whose id the workflow does not declare is left
 * out (an item keeps the workflow as it was at Start, so this does not happen).
 */
export function startInputsReply(declared: readonly Pick<InputDef, "id" | "label" | "type">[], values: InputValues | undefined): StartInputs {
  const inputs = declared.map(({ id, label, type }) => {
    const value = values !== undefined && Object.hasOwn(values, id) ? values[id] : undefined;
    if (value === undefined) return { id, label, type, truncated: false };
    return { id, label, type, value: cutText(value, MAX_INPUT_REPLY_CHARS), chars: value.length, truncated: value.length > MAX_INPUT_REPLY_CHARS };
  });
  return { inputs };
}
