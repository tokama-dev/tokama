import type { Secret } from "./secret.js";

export const SECRET_MASK = "[secret]";

/**
 * `text` with every one of the secrets' values replaced by `[secret]`: as typed, and as it would
 * stand inside a JSON string (a server that echoes its input as JSON escapes quotes and
 * backslashes). Longest first, so a value that holds another is hidden whole. Scrub before you cut
 * text to a length: a cut can leave a part of a value that no longer matches.
 */
export function scrubSecrets(text: string, secrets: Iterable<Secret>): string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    const value = secret.reveal();
    if (value === "") continue;
    forms.add(value);
    forms.add(JSON.stringify(value).slice(1, -1));
  }
  let out = text;
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.split(form).join(SECRET_MASK);
  return out;
}
