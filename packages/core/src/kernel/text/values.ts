import { REDACTED } from "./tokens.js";

/** Shorter values are too likely to be ordinary words (`true`, `read`, a port) to hide. */
const MIN_VALUE_CHARS = 6;

/** Every text inside `value`, however deep, that is long enough to be a secret: the values of a server's `env`, `headers` and `args`. */
export function textValuesIn(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    if (value.length >= MIN_VALUE_CHARS) found.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) textValuesIn(item, found);
  } else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) textValuesIn(item, found);
  }
  return found;
}

/** The values as typed and as each would stand inside a JSON string (quotes and backslashes escaped): a server or CLI that echoes its input as JSON repeats the second form. */
export function withJsonForms(values: Iterable<string>): Set<string> {
  const forms = new Set<string>();
  for (const value of values) {
    if (value === "") continue;
    forms.add(value);
    forms.add(JSON.stringify(value).slice(1, -1));
  }
  return forms;
}

/** `text` with each of `values` replaced by `<redacted>`, longest first, so a value that holds another is hidden whole. */
export function scrubValues(text: string, values: Iterable<string>): string {
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) if (value !== "") out = out.split(value).join(REDACTED);
  return out;
}
