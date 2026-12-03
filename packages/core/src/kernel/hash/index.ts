// SHA-256 as lowercase hex. Stored digests are compared across versions, so the output format
// (lowercase hex of the UTF-8 bytes of a string, or of the bytes as given) must never change.
import { createHash, createHmac } from "node:crypto";

/** The SHA-256 of `data` in lowercase hex; its first `length` characters when given. A string is hashed as UTF-8. */
export function sha256Hex(data: string | Uint8Array, length?: number): string {
  const hex = createHash("sha256").update(data).digest("hex");
  return length === undefined ? hex : hex.slice(0, length);
}

/** How deep lists and objects may nest in a fingerprinted value. A real definition is a few levels deep. */
export const MAX_FINGERPRINT_DEPTH = 64;

/** JSON with the keys of every object in sorted order, so two definitions that differ only in key order write the same text. Undefined when the value nests deeper than the limit. */
function canonicalJson(value: unknown, depth: number): string | undefined {
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  if (depth >= MAX_FINGERPRINT_DEPTH) return undefined;
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const inner of value) {
      const text = canonicalJson(inner, depth + 1);
      if (text === undefined) return undefined;
      parts.push(text);
    }
    return `[${parts.join(",")}]`;
  }
  const entries = Object.entries(value).filter(([, inner]) => inner !== undefined);
  for (const [key, inner] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const text = canonicalJson(inner, depth + 1);
    if (text === undefined) return undefined;
    parts.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * The SHA-256 of a JSON value written with sorted keys, in lowercase hex: the same value gives the same digest whatever the order of its keys.
 * Undefined when the value nests deeper than `MAX_FINGERPRINT_DEPTH`: such a value has no fingerprint, so nothing can be approved by it.
 */
export function jsonFingerprint(value: unknown): string | undefined {
  const text = canonicalJson(value, 0);
  return text === undefined ? undefined : sha256Hex(text);
}

/**
 * HMAC-SHA256 of `data` under `key` in lowercase hex; its first `length` characters when given.
 * Strings are UTF-8. The key is secret: the codes it makes cannot be turned back, and two keys
 * make codes that do not match.
 */
export function hmacSha256Hex(key: string | Uint8Array, data: string | Uint8Array, length?: number): string {
  const hex = createHmac("sha256", key).update(data).digest("hex");
  return length === undefined ? hex : hex.slice(0, length);
}
