// The app's approval key: the engine runs a merge, a push, a pull request, a discard, an answer to
// a decision or a consent only when this app signed it. The key rests in one file of the app's
// data folder, encrypted by the OS secret store through Electron's safeStorage. It lives in memory
// for this app run only when the app is not packaged (a rebuilt dev app would ask for the secret
// store's permission each time), when the secret store is not there or does not answer in time (a
// locked keychain that waits for a person), on macOS when the user has no login keychain (the
// store would show a prompt for a new one and wait for a person, and a call that waits like this
// also keeps the app from quitting, so the store is not called at all), or on Linux when it has no
// keyring (the `basic_text` backend keeps the secret in plain text). The app starts its engine
// only after the key is ready, so the wait for the secret store has a limit and uses the async
// calls, which do not block the main thread.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Approver, createApprover, generateApproverKey, type KeyCipher, loadApproverKey } from "@tokama/core";

/** The part of Electron's safeStorage this file uses. */
export interface SecretStore {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  /** Linux only. */
  getSelectedStorageBackend?(): string;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ readonly result: string }>;
}

/** The longest wait for the secret store before the app goes on with a key of this run only. */
export const SECRET_STORE_TIMEOUT_MS = 8_000;

/** The cipher to keep the key with, or undefined when it must stay in memory. */
export async function approverCipher(store: SecretStore, platform: NodeJS.Platform, isPackaged: boolean): Promise<KeyCipher | undefined> {
  if (!isPackaged) return undefined;
  try {
    if (!(await store.isAsyncEncryptionAvailable())) return undefined;
    if (platform === "linux" && store.getSelectedStorageBackend?.() === "basic_text") return undefined;
  } catch {
    return undefined;
  }
  return { encrypt: (text) => store.encryptStringAsync(text), decrypt: async (blob) => (await store.decryptStringAsync(Buffer.from(blob))).result };
}

interface LoadOptions {
  readonly userData: string;
  readonly store: SecretStore;
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  /** Where the reason goes when the key stays in memory because the secret store did not answer. */
  readonly log?: (message: string) => void;
  readonly timeoutMs?: number;
  /** The user's home folder, where macOS keeps the login keychain. */
  readonly home?: string;
}

/** The app's approval key for this run: the stored one, or a new one. Never waits longer than `timeoutMs` for the secret store. */
export async function loadApprover(options: LoadOptions): Promise<Approver> {
  const { timeoutMs = SECRET_STORE_TIMEOUT_MS, home = homedir() } = options;
  // A macOS user without a login keychain (a fresh or temporary home) makes the secret store ask a
  // person where to create one, and that call never ends here: the store is not called at all.
  if (options.isPackaged && options.platform === "darwin" && !existsSync(join(home, "Library", "Keychains", "login.keychain-db"))) {
    options.log?.("no login keychain for this user; the approval key lives in memory for this run");
    return createApprover(generateApproverKey());
  }
  const stored = async (): Promise<Approver> => {
    const cipher = await approverCipher(options.store, options.platform, options.isPackaged);
    return (await loadApproverKey({ file: join(options.userData, "approver.key"), cipher })).approver;
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const call = stored();
  try {
    const loaded = await Promise.race([call.catch(() => undefined), late]);
    if (loaded !== undefined) return loaded;
    options.log?.(`the secret store gave no approval key within ${timeoutMs} ms (or failed), so the key lives in memory for this run`);
    return createApprover(generateApproverKey());
  } finally {
    clearTimeout(timer);
  }
}
