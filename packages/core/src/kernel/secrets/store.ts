import { err, ok, type Result } from "../result/index.js";
import { ConnectionIdSchema } from "../schemas/index.js";
import { Secret } from "./secret.js";

/**
 * Names one secret of a connection; a connection may hold several (two variables, a header and a
 * token). The store keeps it under service `dev.tokama.connection` and the account
 * `<connectionId>.<key>`, so a ref can never name an item outside the Tokama namespace (another
 * app's Keychain item, say). Neither part can hold a `.`, so no two refs share an account:
 * `{ pg, prod-key }` and `{ pg-prod, key }` are kept apart.
 */
export interface SecretRef {
  /** A connection id (`ConnectionIdSchema`): lowercase letters, digits and hyphens, at most 64 characters. */
  readonly connectionId: string;
  /** Names the secret inside its connection; the same rule as a connection id. */
  readonly key: string;
}

export type SecretErrorCode =
  /** The ref does not match the naming rules. */
  | "invalid_ref"
  /** The value is empty or longer than MAX_SECRET_BYTES. */
  | "invalid_value"
  /** get: no secret under this ref. */
  | "not_found"
  /** The store cannot be used now: keychain or keyring locked or missing, tool missing, timed out. */
  | "unavailable"
  /** No secret store for this OS yet. */
  | "unsupported_platform"
  | "failed";

/** Messages never contain the secret value, nor output of the OS tool (which can echo it). */
export interface SecretError {
  readonly code: SecretErrorCode;
  readonly message: string;
}

/** The OS secret store. Every method returns a Result and never throws. */
export interface SecretStore {
  /** Adds the secret, or replaces the one already under `ref`. */
  set(ref: SecretRef, value: Secret): Promise<Result<void, SecretError>>;
  /** `not_found` when nothing is stored under `ref`. */
  get(ref: SecretRef): Promise<Result<Secret, SecretError>>;
  /** Removes the secret; ok when there was none. */
  delete(ref: SecretRef): Promise<Result<void, SecretError>>;
  has(ref: SecretRef): Promise<Result<boolean, SecretError>>;
  /**
   * Whether the store can be used now, found out without reading or writing any secret. An error
   * carries the reason in one plain sentence. A locked keyring may still answer ok here: it asks
   * for its unlock only when a secret is read or written.
   */
  check(): Promise<Result<void, SecretError>>;
}

export const SECRET_SERVICE = "dev.tokama.connection";

/**
 * Largest value, in UTF-8 bytes, every store accepts. The macOS store passes the value to
 * `security -i` as one hex-encoded line, and that tool reads at most 4095 characters per line.
 * Enough for passwords, tokens and connection strings; not for PEM keys or kubeconfigs.
 */
export const MAX_SECRET_BYTES = 1536;

export interface StoreName {
  readonly service: string;
  readonly account: string;
}

/** The service and account a ref is stored under. These characters need no quoting in `security -i`. */
export function storeName(ref: SecretRef): Result<StoreName, SecretError> {
  for (const part of ["connectionId", "key"] as const) {
    if (!ConnectionIdSchema.safeParse(ref[part]).success) {
      return err({ code: "invalid_ref", message: `secret ref ${part} must be lowercase letters, digits and hyphens (at most 64)` });
    }
  }
  return ok({ service: SECRET_SERVICE, account: `${ref.connectionId}.${ref.key}` });
}

export function checkValue(value: Secret): Result<string, SecretError> {
  const text = value.reveal();
  if (text === "") return err({ code: "invalid_value", message: "secret value is empty" });
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_SECRET_BYTES) {
    return err({ code: "invalid_value", message: `secret value is ${bytes} bytes; the limit is ${MAX_SECRET_BYTES}` });
  }
  return ok(text);
}

/** An in-memory store, for tests only: nothing is kept past the process. */
export function createMemorySecretStore(): SecretStore {
  const values = new Map<string, string>();
  const key = (name: StoreName) => `${name.service}\u0000${name.account}`;
  return {
    set(ref, value) {
      const name = storeName(ref);
      if (!name.ok) return Promise.resolve(name);
      const text = checkValue(value);
      if (!text.ok) return Promise.resolve(text);
      values.set(key(name.value), text.value);
      return Promise.resolve(ok(undefined));
    },
    get(ref) {
      const name = storeName(ref);
      if (!name.ok) return Promise.resolve(name);
      const text = values.get(key(name.value));
      if (text === undefined) return Promise.resolve(err({ code: "not_found", message: "no secret stored under this ref" }));
      return Promise.resolve(ok(new Secret(text)));
    },
    delete(ref) {
      const name = storeName(ref);
      if (!name.ok) return Promise.resolve(name);
      values.delete(key(name.value));
      return Promise.resolve(ok(undefined));
    },
    has(ref) {
      const name = storeName(ref);
      if (!name.ok) return Promise.resolve(name);
      return Promise.resolve(ok(values.has(key(name.value))));
    },
    check: () => Promise.resolve(ok(undefined)),
  };
}

/** The store for an OS without an implementation yet (Windows Credential Manager comes later). */
export function unsupportedSecretStore(platform: string): SecretStore {
  const fail = () =>
    Promise.resolve(err({ code: "unsupported_platform" as const, message: `no OS secret store for ${platform} yet` }));
  return { set: fail, get: fail, delete: fail, has: fail, check: fail };
}
