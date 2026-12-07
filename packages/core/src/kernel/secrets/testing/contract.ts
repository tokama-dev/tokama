// The contract every SecretStore meets: the memory store, the macOS Keychain store and the Linux
// Secret Service store each run it in their own test file. Not part of the build output.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Result } from "../../result/index.js";
import { Secret } from "../secret.js";
import { MAX_SECRET_BYTES, type SecretError, type SecretRef, type SecretStore } from "../store.js";

const VALUES = [
  "plain-password",
  "pässwörd 🔑",
  "line one\nline two",
  "ends with a newline\n",
  "windows\r\nline breaks\r",
  'quote " and back\\slash',
  "single ' quote and $dollar `tick`",
  "68690a7468657265", // looks like hex; must not be decoded
  "0x41",
  "  padded  ",
  "a".repeat(MAX_SECRET_BYTES),
  "é".repeat(MAX_SECRET_BYTES / 2), // at the limit, and printed as hex by the Keychain
];

export function value<T>(result: Result<T, SecretError>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

export function error(result: Result<unknown, SecretError>): SecretError {
  if (result.ok) throw new Error("expected an error");
  return result.error;
}

/** Call inside a `describe`; `makeStore` runs once, before the cases. Every ref ends in a run-specific suffix and is deleted at the end. */
export function describeSecretStoreContract(makeStore: () => SecretStore): void {
  let store: SecretStore;
  const suffix = randomUUID().slice(0, 8);
  const id = (name: string, key = "password"): SecretRef => ({ connectionId: `${name}-${suffix}`, key });
  const ref = id("postgres-prod");
  const used = [ref, id("other"), id("other", "token"), id("too-long"), id("pg"), id("pg", "prod-key"), id("pg-prod"), id("pg-prod", "key")];
  beforeAll(() => {
    store = makeStore();
  });
  afterAll(async () => {
    for (const item of used) await store.delete(item);
  });

  it("reports a missing secret", async () => {
    expect(value(await store.has(ref))).toBe(false);
    expect(error(await store.get(ref)).code).toBe("not_found");
    expect(value(await store.delete(ref))).toBeUndefined();
  });

  it.each(VALUES.map((text) => [JSON.stringify(text.length > 40 ? `${text.slice(0, 20)}... (${text.length})` : text), text]))(
    "round-trips %s",
    async (_label, text) => {
      value(await store.set(ref, new Secret(text)));
      expect(value(await store.has(ref))).toBe(true);
      expect(value(await store.get(ref)).reveal()).toBe(text);
    },
  );

  it("replaces, isolates and deletes", async () => {
    value(await store.set(ref, new Secret("first")));
    value(await store.set(ref, new Secret("second")));
    value(await store.set(id("other"), new Secret("other-value")));
    expect(value(await store.get(ref)).reveal()).toBe("second");
    expect(value(await store.get(id("other"))).reveal()).toBe("other-value");

    value(await store.delete(ref));
    expect(value(await store.has(ref))).toBe(false);
    expect(value(await store.has(id("other")))).toBe(true);
  });

  it("keeps several secrets of one connection apart", async () => {
    value(await store.set(id("other"), new Secret("password-value")));
    value(await store.set(id("other", "token"), new Secret("token-value")));
    expect(value(await store.get(id("other"))).reveal()).toBe("password-value");
    expect(value(await store.get(id("other", "token"))).reveal()).toBe("token-value");

    value(await store.delete(id("other", "token")));
    expect(value(await store.has(id("other", "token")))).toBe(false);
    expect(value(await store.has(id("other")))).toBe(true);
  });

  it("never lets two refs name the same account", async () => {
    // Both would be `pg-prod-key` if the account were a plain join with `-`.
    value(await store.set(id("pg", "prod-key"), new Secret("first")));
    value(await store.set(id("pg-prod", "key"), new Secret("second")));
    expect(value(await store.get(id("pg", "prod-key"))).reveal()).toBe("first");
    expect(value(await store.get(id("pg-prod", "key"))).reveal()).toBe("second");
  });

  it.each([
    { connectionId: "Has Space", key: "k" },
    { connectionId: "UPPER", key: "k" },
    { connectionId: "", key: "k" },
    { connectionId: "two words", key: "k" },
    { connectionId: '"quoted"', key: "k" },
    { connectionId: "-starts-with-dash", key: "k" },
    { connectionId: "x".repeat(65), key: "k" },
    { connectionId: "dotted.id", key: "k" },
    { connectionId: "a", key: "" },
    { connectionId: "a", key: "Has Space" },
    { connectionId: "a", key: "dotted.key" },
    { connectionId: "a", key: "-starts-with-dash" },
    { connectionId: "a", key: "x".repeat(65) },
  ])("refuses the ref %j", async (bad) => {
    expect(error(await store.set(bad, new Secret("v"))).code).toBe("invalid_ref");
    expect(error(await store.get(bad)).code).toBe("invalid_ref");
    expect(error(await store.has(bad)).code).toBe("invalid_ref");
    expect(error(await store.delete(bad)).code).toBe("invalid_ref");
  });

  it("refuses an empty or oversized value and stores nothing", async () => {
    const tooLong = id("too-long");
    expect(error(await store.set(tooLong, new Secret(""))).code).toBe("invalid_value");
    const big = "Zq".repeat(MAX_SECRET_BYTES / 2) + "!";
    const failure = error(await store.set(tooLong, new Secret(big)));
    expect(failure.code).toBe("invalid_value");
    expect(failure.message).not.toContain("Zq");
    expect(value(await store.has(tooLong))).toBe(false);
  });
}
