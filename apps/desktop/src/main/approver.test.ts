import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approverCipher, loadApprover, type SecretStore } from "./approver.js";

/** A stand-in for Electron's safeStorage: it scrambles with a secret that stays with the "machine". */
function secretStore(options: { available?: boolean; backend?: string; secret?: number } = {}): SecretStore {
  const secret = options.secret ?? 0x5a;
  return {
    isAsyncEncryptionAvailable: async () => options.available ?? true,
    ...(options.backend !== undefined && { getSelectedStorageBackend: () => options.backend as string }),
    encryptStringAsync: async (plain) => Buffer.from(Buffer.from(plain, "utf8").map((byte) => byte ^ secret)),
    decryptStringAsync: async (encrypted) => {
      const text = Buffer.from(encrypted.map((byte) => byte ^ secret)).toString("utf8");
      if (!/^[A-Za-z0-9+/=]+$/.test(text)) throw new Error("cannot decrypt");
      return { result: text };
    },
  };
}

/** A secret store that never answers, like a locked keychain that waits for a person. */
const silentStore: SecretStore = {
  isAsyncEncryptionAvailable: () => new Promise<boolean>(() => undefined),
  encryptStringAsync: () => new Promise<Buffer>(() => undefined),
  decryptStringAsync: () => new Promise<{ result: string }>(() => undefined),
};

/** A store whose every call fails the test: it must not be reached. */
const untouchedStore: SecretStore = {
  isAsyncEncryptionAvailable: () => Promise.reject(new Error("the secret store was called")),
  getSelectedStorageBackend: () => {
    throw new Error("the secret store was called");
  },
  encryptStringAsync: () => Promise.reject(new Error("the secret store was called")),
  decryptStringAsync: () => Promise.reject(new Error("the secret store was called")),
};

let userData: string;
// A home folder that has a login keychain, as a normal macOS user has.
let home: string;
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "tk-approver-"));
  home = mkdtempSync(join(tmpdir(), "tk-home-"));
  mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
  writeFileSync(join(home, "Library", "Keychains", "login.keychain-db"), "");
});
afterEach(() => {
  rmSync(userData, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const load = (store: SecretStore, platform: NodeJS.Platform, isPackaged = true) => loadApprover({ userData, store, platform, isPackaged, home });

describe("the app's approval key", () => {
  it("survives an app restart when the secret store is there", async () => {
    const first = await load(secretStore(), "darwin");
    expect(statSync(join(userData, "approver.key")).mode & 0o777).toBe(0o600);
    const second = await load(secretStore(), "darwin");
    expect(second.keyId).toBe(first.keyId);
  });

  it("is a new key when the secret store no longer opens the file", async () => {
    const first = await load(secretStore({ secret: 1 }), "darwin");
    expect((await load(secretStore({ secret: 2 }), "darwin")).keyId).not.toBe(first.keyId);
  });

  it("stays in memory, with no file, on Linux without a keyring (basic_text)", async () => {
    const first = await load(secretStore({ backend: "basic_text" }), "linux");
    expect(statSync(join(userData, "approver.key"), { throwIfNoEntry: false })).toBeUndefined();
    expect((await load(secretStore({ backend: "basic_text" }), "linux")).keyId).not.toBe(first.keyId);
  });

  it("is kept on Linux with a keyring", async () => {
    const first = await load(secretStore({ backend: "gnome_libsecret" }), "linux");
    expect((await load(secretStore({ backend: "gnome_libsecret" }), "linux")).keyId).toBe(first.keyId);
  });

  it("stays in memory when safeStorage is not available, or the app is not packaged", async () => {
    expect(await approverCipher(secretStore({ available: false }), "darwin", true)).toBeUndefined();
    expect(await approverCipher(secretStore(), "darwin", false)).toBeUndefined();
    expect(await approverCipher({ ...secretStore(), isAsyncEncryptionAvailable: () => Promise.reject(new Error("not ready")) }, "darwin", true)).toBeUndefined();
    await load(secretStore(), "darwin", false);
    expect(statSync(join(userData, "approver.key"), { throwIfNoEntry: false })).toBeUndefined();
  });

  it("goes on with a key in memory, and says why, when the secret store does not answer in time", async () => {
    const logged: string[] = [];
    const started = Date.now();
    const approver = await loadApprover({ userData, home, store: silentStore, platform: "darwin", isPackaged: true, timeoutMs: 50, log: (message) => logged.push(message) });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(approver.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("50 ms");
    expect(statSync(join(userData, "approver.key"), { throwIfNoEntry: false })).toBeUndefined();
  });

  it("never calls the secret store on macOS when the user has no login keychain, and says so once", async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "tk-nohome-"));
    try {
      const logged: string[] = [];
      const approver = await loadApprover({ userData, home: emptyHome, store: untouchedStore, platform: "darwin", isPackaged: true, log: (message) => logged.push(message) });
      expect(approver.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(logged).toEqual(["no login keychain for this user; the approval key lives in memory for this run"]);
      expect(statSync(join(userData, "approver.key"), { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("uses the secret store on macOS when the login keychain is there", async () => {
    const logged: string[] = [];
    await loadApprover({ userData, home, store: secretStore(), platform: "darwin", isPackaged: true, log: (message) => logged.push(message) });
    expect(logged).toEqual([]);
    expect(statSync(join(userData, "approver.key")).isFile()).toBe(true);
  });

  it("does not look for a login keychain on Linux, and never waits for the keyring before the engine starts", async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "tk-nohome-"));
    try {
      const started = Date.now();
      // A keyring that never answers: the wait is the limit and no more.
      const stuck = await loadApprover({ userData, home: emptyHome, store: { ...silentStore, getSelectedStorageBackend: () => "gnome_libsecret" }, platform: "linux", isPackaged: true, timeoutMs: 50 });
      expect(stuck.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // No keyring (basic_text): the store is asked only for its backend and never to encrypt.
      const encrypt = { calls: 0 };
      const basic: SecretStore = { ...secretStore({ backend: "basic_text" }), encryptStringAsync: () => ((encrypt.calls += 1), Promise.reject(new Error("must not encrypt"))) };
      await loadApprover({ userData, home: emptyHome, store: basic, platform: "linux", isPackaged: true });
      expect(encrypt.calls).toBe(0);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("goes on with a key in memory when the secret store fails while it encrypts", async () => {
    const logged: string[] = [];
    const store: SecretStore = { ...secretStore(), encryptStringAsync: () => Promise.reject(new Error("keychain locked")) };
    const approver = await loadApprover({ userData, home, store, platform: "darwin", isPackaged: true, log: (message) => logged.push(message) });
    expect(approver.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The key file code handles this itself: no wait, so nothing to explain.
    expect(logged).toEqual([]);
  });
});
