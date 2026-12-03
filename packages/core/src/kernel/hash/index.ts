// SHA-256 as lowercase hex. Stored digests are compared across versions, so the output format
// (lowercase hex of the UTF-8 bytes of a string, or of the bytes as given) must never change.
import { createHash, createHmac } from "node:crypto";

/** The SHA-256 of `data` in lowercase hex; its first `length` characters when given. A string is hashed as UTF-8. */
export function sha256Hex(data: string | Uint8Array, length?: number): string {
  const hex = createHash("sha256").update(data).digest("hex");
  return length === undefined ? hex : hex.slice(0, length);
}

/** JSON with the keys of every object in sorted order, so two definitions that differ only in key order write the same text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, inner]) => inner !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The SHA-256 of a JSON value written with sorted keys, in lowercase hex: the same value gives the same digest whatever the order of its keys. */
export function jsonFingerprint(value: unknown): string {
  return sha256Hex(canonicalJson(value));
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
