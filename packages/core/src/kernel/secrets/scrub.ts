import type { Secret } from "./secret.js";

export const SECRET_MASK = "[secret]";

// A header value `Bearer <credential>`: a server that echoes only the credential must be hidden too.
const SCHEME_AND_CREDENTIAL = /^(Bearer|Basic|Token|Bot|Digest)\s+(\S+)$/i;
// Shorter parts would hide ordinary words.
const MIN_PART = 4;

/** The parts of a header value that are secret on their own: the text after the scheme word and, for Basic, the decoded user and password. */
function credentialParts(value: string): string[] {
  const match = SCHEME_AND_CREDENTIAL.exec(value);
  if (match === null) return [];
  const credential = match[2] ?? "";
  const parts = [credential];
  if (match[1]?.toLowerCase() === "basic") {
    const decoded = Buffer.from(credential, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon > 0 && !decoded.includes("�")) parts.push(decoded, decoded.slice(0, colon), decoded.slice(colon + 1));
  }
  return parts.filter((part) => part.length >= MIN_PART);
}

/**
 * `text` with every one of the secrets' values replaced by `[secret]`: as typed, and as it would
 * stand inside a JSON string (a server that echoes its input as JSON escapes quotes and
 * backslashes). A header value such as `Bearer abc` also hides `abc`, and a Basic one its decoded
 * user and password. Longest first, so a value that holds another is hidden whole. Scrub before
 * you cut text to a length: a cut can leave a part of a value that no longer matches.
 */
export function scrubSecrets(text: string, secrets: Iterable<Secret>): string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    const value = secret.reveal();
    if (value === "") continue;
    for (const form of [value, ...credentialParts(value)]) {
      forms.add(form);
      forms.add(JSON.stringify(form).slice(1, -1));
    }
  }
  let out = text;
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.split(form).join(SECRET_MASK);
  return out;
}
