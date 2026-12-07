import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProcessRunner } from "../process/index.js";
import { Secret } from "./secret.js";
import { createSecretServiceStore } from "./secret-service.js";
import { describeSecretStoreContract, error } from "./testing/contract.js";

// The Linux store against a real Secret Service: a private D-Bus session bus and a GNOME Keyring
// daemon that this file starts with its own home folder, so the user's own keyring is never used.
// It needs `dbus-daemon`, `gnome-keyring-daemon` and `secret-tool`. Where they are missing the
// suite is skipped and its name says so; with TOKAMA_REAL_SECRET_SERVICE=1 (set on CI) a missing
// part fails the run instead.

const runner = createProcessRunner();
const required = process.env["TOKAMA_REAL_SECRET_SERVICE"] === "1";

function find(name: string): string | undefined {
  for (const dir of ["/usr/bin", "/usr/local/bin", "/bin", "/usr/sbin", ...(process.env["PATH"] ?? "").split(delimiter)]) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

const dbus = process.platform === "linux" ? find("dbus-daemon") : undefined;
const keyring = process.platform === "linux" ? find("gnome-keyring-daemon") : undefined;
const secretTool = process.platform === "linux" ? find("secret-tool") : undefined;
const missing = [
  ...(process.platform === "linux" ? [] : ["this is not Linux"]),
  ...(dbus === undefined && process.platform === "linux" ? ["dbus-daemon is not installed"] : []),
  ...(keyring === undefined && process.platform === "linux" ? ["gnome-keyring-daemon is not installed"] : []),
  ...(secretTool === undefined && process.platform === "linux" ? ["secret-tool is not installed"] : []),
];

if (required && missing.length > 0) {
  describe("Linux Secret Service store", () => {
    it("has what it needs on this machine", () => {
      throw new Error(`TOKAMA_REAL_SECRET_SERVICE=1 but ${missing.join(", ")}`);
    });
  });
}

const runnable = missing.length === 0;

// A bus that starts no service by itself: the system's own `org.freedesktop.secrets` service file
// would otherwise start a keyring daemon on it.
const BUS_CONFIG = `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`;

/** "unlocked": a keyring daemon with an open login keyring; "locked": one that asks for a password nobody can give; "none": a bus with no Secret Service. */
type Keyring = "unlocked" | "locked" | "none";

/** One private session: its own bus and home folder, and a keyring daemon on that bus. */
async function startSession(root: string, name: string, kind: Keyring): Promise<{ env: Record<string, string>; stop: () => void }> {
  const home = join(root, name, "home");
  const runtime = join(root, name, "run");
  mkdirSync(home, { recursive: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const config = join(root, name, "bus.conf");
  writeFileSync(config, BUS_CONFIG);

  const stopping = new AbortController();
  const stop = () => stopping.abort();
  const spawned: Promise<unknown>[] = [];
  try {
    let resolveAddress: (line: string) => void = () => undefined;
    const printed = new Promise<string>((resolve) => (resolveAddress = resolve));
    const bus = runner.run({
      command: { argv: [dbus as string, "--config-file", config, "--nofork", "--nopidfile", "--print-address=1"] },
      cwd: root,
      signal: stopping.signal,
      stdout: { onLine: (line) => line.trim() !== "" && resolveAddress(line.trim()) },
    });
    spawned.push(bus);
    const address = await Promise.race([printed, bus.then(() => Promise.reject(new Error("dbus-daemon ended before it printed an address")))]);

    if (kind !== "none") {
      // `--unlock` reads the keyring password from stdin (a test-only one), creates the login keyring unlocked with it and takes the bus name (`--login` does not, until the bus starts the daemon itself); `--start` alone leaves everything locked.
      spawned.push(
        runner.run({
          command: { argv: [keyring as string, "--foreground", kind === "unlocked" ? "--unlock" : "--start", "--components=secrets"] },
          cwd: root,
          env: { DBUS_SESSION_BUS_ADDRESS: address, XDG_RUNTIME_DIR: runtime, HOME: home, XDG_DATA_HOME: join(home, "data") },
          signal: stopping.signal,
          ...(kind === "unlocked" && { stdin: "tokama-test\n" }),
        }),
      );
    }
    return { env: { DBUS_SESSION_BUS_ADDRESS: address, XDG_RUNTIME_DIR: runtime }, stop };
  } catch (failure) {
    stop();
    await Promise.allSettled(spawned);
    throw failure;
  }
}

describe.runIf(runnable)("Linux Secret Service store, against a real keyring", { timeout: 60_000 }, () => {
  let root: string;
  let stop: () => void = () => undefined;
  let env: Record<string, string> = {};

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "tokama-keyring-"));
    const session = await startSession(root, "open", "unlocked");
    stop = session.stop;
    env = session.env;
    await untilAnswering(env, true);
  }, 30_000);

  afterAll(() => {
    stop();
    rmSync(root, { recursive: true, force: true });
  });

  describeSecretStoreContract(() => createSecretServiceStore({ env }));

  it("answers the health check without a secret", async () => {
    expect(await createSecretServiceStore({ env }).check()).toEqual({ ok: true, value: undefined });
  });

  it("answers unavailable, with a plain reason, when no Secret Service runs on the session bus", async () => {
    const session = await startSession(root, "bare", "none");
    try {
      const store = createSecretServiceStore({ env: session.env, timeoutMs: 10_000 });
      for (const result of [await store.check(), await store.get(ref), await store.has(ref), await store.delete(ref), await store.set(ref, new Secret("v"))]) {
        expect(error(result)).toEqual({ code: "unavailable", message: "No keyring is running in this session" });
      }
    } finally {
      session.stop();
    }
  });

  it("answers unavailable when the keyring is locked and nobody unlocks it", async () => {
    const session = await startSession(root, "locked", "locked");
    try {
      await untilAnswering(session.env);
      const store = createSecretServiceStore({ env: session.env, timeoutMs: 10_000 });
      expect(error(await store.set(ref, new Secret("v"))).code).toBe("unavailable");
    } finally {
      session.stop();
    }
  });
});

const ref = { connectionId: "northwind-prod", key: "password" };

/**
 * The daemon needs a moment to take its name on the bus and, with an unlocked keyring, to create
 * the login collection: that one is ready when a secret can be written.
 */
async function untilAnswering(env: Record<string, string>, writable = false): Promise<void> {
  const store = createSecretServiceStore({ env, timeoutMs: 5_000 });
  let last = "";
  for (let attempt = 0; attempt < 40; attempt++) {
    const answer = writable ? await store.set(ref, new Secret("probe")) : await store.check();
    if (answer.ok) {
      if (writable) await store.delete(ref);
      return;
    }
    last = answer.error.message;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the private keyring did not start (last answer: ${last})`);
}

describe.runIf(!runnable)(`Linux Secret Service store, against a real keyring (skipped: ${missing.join(", ")})`, () => {
  it.skip("needs a Linux machine with dbus-daemon, gnome-keyring-daemon and secret-tool", () => undefined);
});
