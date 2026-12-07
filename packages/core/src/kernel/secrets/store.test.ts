import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProcessRunner } from "../process/index.js";
import { Secret, createKeychainStore, createMemorySecretStore, createSecretStore } from "./index.js";
import { describeSecretStoreContract, error } from "./testing/contract.js";

// The contract runs against the in-memory store everywhere and against the macOS Keychain store on
// macOS, in a throwaway keychain the suite creates and deletes, so it never touches the login
// keychain and works on a CI machine without one. The Linux store runs it in
// secret-service.int.test.ts.

describe("memory secret store", () => {
  describeSecretStoreContract(createMemorySecretStore);
});

describe.runIf(process.platform === "darwin")("macOS Keychain secret store", { timeout: 20_000 }, () => {
  const runner = createProcessRunner();
  let dir: string;
  let keychain: string | undefined;
  const security = async (...args: string[]) => {
    const result = await runner.run({ command: { argv: ["/usr/bin/security", ...args] }, cwd: dir, timeoutMs: 15_000 });
    if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`security ${args[0]} failed`);
  };
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tokama-secrets-"));
    keychain = join(dir, "test.keychain-db");
    // A test-only keychain password; create-keychain does not add the keychain to the search list.
    await security("create-keychain", "-p", "tokama-test", keychain);
    await security("unlock-keychain", "-p", "tokama-test", keychain);
    await security("set-keychain-settings", keychain); // no auto-lock during the run
  });
  afterAll(async () => {
    // Without a path, `delete-keychain` would act on the default keychain.
    if (keychain !== undefined) await security("delete-keychain", keychain).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  describeSecretStoreContract(() => {
    // Never a store without a path: that one would use the login keychain.
    if (keychain === undefined) throw new Error("the test keychain was not created");
    return createKeychainStore({ runner, keychain });
  });
});

describe("createSecretStore", () => {
  it("returns unsupported_platform on win32", async () => {
    const store = createSecretStore({ platform: "win32" });
    const ref = { connectionId: "a", key: "k" };
    for (const result of [await store.set(ref, new Secret("v")), await store.get(ref), await store.has(ref), await store.delete(ref), await store.check()]) {
      expect(error(result).code).toBe("unsupported_platform");
    }
  });
});
