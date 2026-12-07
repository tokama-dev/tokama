import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ProcessRunner, RunRequest, RunResult } from "../process/index.js";
import { Secret } from "./secret.js";
import { createSecretServiceStore } from "./secret-service.js";
import type { SecretStore } from "./store.js";

// How the Linux store drives `secret-tool`, with a scripted runner, so it runs on every OS and never
// touches a real keyring. secret-service.int.test.ts runs the same store against a real Secret Service.

const VALUE = "s3cr3t-Value";
const ENCODED = Buffer.from(VALUE, "utf8").toString("base64");
const ref = { connectionId: "postgres-prod", key: "password" };

// A file named `secret-tool` the store finds; the scripted runner never runs it.
const dir = mkdtempSync(join(tmpdir(), "tokama-secret-tool-"));
writeFileSync(join(dir, "secret-tool"), "");
chmodSync(join(dir, "secret-tool"), 0o755);
const TOOL = join(dir, "secret-tool");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Script {
  readonly exitCode?: number | null;
  readonly stdout?: readonly string[];
  readonly stderr?: readonly string[];
  readonly result?: Partial<RunResult>;
}

function scripted(script: Script = {}) {
  const requests: RunRequest[] = [];
  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);
      script.stdout?.forEach((line) => request.stdout?.onLine?.(line));
      script.stderr?.forEach((line) => request.stderr?.onLine?.(line));
      const exitCode = script.exitCode === undefined ? 0 : script.exitCode;
      return Promise.resolve({
        kind: "finished",
        pid: 1234,
        exitCode,
        signal: exitCode === null ? "SIGKILL" : null,
        timedOut: false,
        aborted: false,
        startedAt: 0,
        endedAt: 1,
        durationMs: 1,
        ...script.result,
      } as RunResult);
    },
  };
  return { runner, requests };
}

const storeFor = (script: Script = {}, env: Record<string, string | undefined> = {}) => {
  const { runner, requests } = scripted(script);
  return { store: createSecretServiceStore({ runner, dirs: [dir], env }), requests };
};

async function allCalls(store: SecretStore) {
  return [await store.set(ref, new Secret(VALUE)), await store.get(ref), await store.has(ref), await store.delete(ref), await store.check()];
}

describe("Secret Service store: talking to secret-tool", () => {
  it("passes the value on stdin as base64, never on an argv", async () => {
    const { store, requests } = storeFor();
    expect((await store.set(ref, new Secret(VALUE))).ok).toBe(true);
    const request = requests[0];
    expect(request?.command).toEqual({
      argv: [TOOL, "store", "--label=Tokama connection", "service", "dev.tokama.connection", "account", "postgres-prod.password"],
    });
    expect(request?.stdin).toBe(ENCODED);
    expect(request?.timeoutMs).toBe(30_000);
    expect(JSON.stringify(request?.command)).not.toContain(VALUE);
    expect(JSON.stringify(request?.command)).not.toContain(ENCODED);
  });

  it("puts no value on any argv, for any value", async () => {
    const values = ["plain", "with space", "line\nbreak", "quote\"'`$", "é🔑", "-leading-dash", "--label=x"];
    for (const text of values) {
      const { store, requests } = storeFor();
      await store.set(ref, new Secret(text));
      const argv = JSON.stringify(requests[0]?.command);
      for (const leaked of [text, Buffer.from(text, "utf8").toString("base64")]) expect(argv).not.toContain(JSON.stringify(leaked).slice(1, -1));
    }
  });

  it("runs get, has and delete with argv only, under the Tokama service", async () => {
    const { store, requests } = storeFor({ stdout: [ENCODED] });
    expect((await store.get(ref)).ok).toBe(true);
    await store.has(ref);
    await store.delete(ref);
    const attributes = ["service", "dev.tokama.connection", "account", "postgres-prod.password"];
    expect(requests.map((request) => request.command)).toEqual([
      { argv: [TOOL, "lookup", ...attributes] },
      { argv: [TOOL, "lookup", ...attributes] },
      { argv: [TOOL, "clear", ...attributes] },
    ]);
    expect(requests.every((request) => request.stdin === undefined && request.timeoutMs === 30_000)).toBe(true);
    expect(requests.map((request) => request.stdout !== undefined)).toEqual([true, false, false]);
  });

  it("reads back the value it wrote", async () => {
    for (const text of ["a\nb", "a\n", "a\r\n", "é🔑", VALUE]) {
      const got = await storeFor({ stdout: [Buffer.from(text, "utf8").toString("base64")] }).store.get(ref);
      expect(got.ok && got.value.reveal()).toBe(text);
    }
  });

  it("passes only the session bus variables to the tool", async () => {
    const env = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_RUNTIME_DIR: "/run/user/1000", SSH_AUTH_SOCK: "/tmp/agent", ANTHROPIC_API_KEY: "x", DISPLAY: ":0" };
    const { store, requests } = storeFor({}, env);
    await store.has(ref);
    expect(requests[0]?.env).toEqual({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_RUNTIME_DIR: "/run/user/1000" });

    const none = storeFor({}, { DBUS_SESSION_BUS_ADDRESS: "", XDG_RUNTIME_DIR: undefined });
    await none.store.has(ref);
    expect(none.requests[0]?.env).toEqual({});
  });

  it("maps a silent exit 1 to not found for get, has and delete", async () => {
    const { store } = storeFor({ exitCode: 1 });
    const got = await store.get(ref);
    expect(!got.ok && got.error.code).toBe("not_found");
    expect(await store.has(ref)).toEqual({ ok: true, value: false });
    expect(await store.delete(ref)).toEqual({ ok: true, value: undefined });
    expect(await store.check()).toEqual({ ok: true, value: undefined });
  });

  it("does not take a silent exit 1 of store for an answer", async () => {
    const set = await storeFor({ exitCode: 1 }).store.set(ref, new Secret(VALUE));
    expect(!set.ok && set.error.code).toBe("failed");
  });
});

describe("Secret Service store: failures", () => {
  it.each([
    ["no Secret Service on the bus", ["secret-tool: The name org.freedesktop.secrets was not provided by any .service files"], "No keyring is running in this session"],
    ["no session bus", ["secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY"], "No keyring is running in this session"],
    ["a bus that refuses", ["secret-tool: Could not connect: No such file or directory"], "No keyring is running in this session"],
    ["a locked collection", ["secret-tool: Cannot create an item in a locked collection"], "The keyring is locked and was not unlocked"],
    ["a dismissed unlock dialog", ["secret-tool: The prompt was dismissed"], "The keyring is locked and was not unlocked"],
    ["no prompter to ask for the unlock", ["secret-tool: The name org.gnome.keyring.SystemPrompter was not provided by any .service files"], "The keyring is locked and was not unlocked"],
    ["no collection to store in", ["secret-tool: Object does not exist at path “/org/freedesktop/secrets/collection/login”"], "The keyring has no unlocked collection to keep secrets in"],
  ])("answers unavailable for %s, for every call", async (_name, stderr, message) => {
    const { store } = storeFor({ exitCode: 1, stderr });
    for (const result of await allCalls(store)) {
      expect(!result.ok && result.error).toEqual({ code: "unavailable", message });
    }
  });

  it("answers failed for an error it does not know, and for an exit code other than 0 and 1", async () => {
    for (const script of [{ exitCode: 1, stderr: ["secret-tool: something else"] }, { exitCode: 2 }, { exitCode: 127 }]) {
      for (const result of await allCalls(storeFor(script).store)) {
        // A silent exit 1 is a miss for the calls that look something up; every other case is a failure.
        if (result.ok) continue;
        expect(result.error.code).toBe("failed");
      }
    }
    const unknown = await storeFor({ exitCode: 2 }).store.get(ref);
    expect(!unknown.ok && unknown.error).toEqual({ code: "failed", message: "secret-tool lookup exited with code 2" });
  });

  it("answers unavailable when secret-tool is not installed, and starts nothing", async () => {
    const { runner, requests } = scripted();
    const store = createSecretServiceStore({ runner, dirs: [join(dir, "missing")], env: {} });
    for (const result of await allCalls(store)) {
      expect(!result.ok && result.error).toEqual({ code: "unavailable", message: "secret-tool is not installed" });
    }
    expect(requests).toEqual([]);
  });

  it("does not take a file that is not executable for the tool", async () => {
    const plain = mkdtempSync(join(tmpdir(), "tokama-secret-tool-plain-"));
    try {
      writeFileSync(join(plain, "secret-tool"), "");
      chmodSync(join(plain, "secret-tool"), 0o644);
      const { runner, requests } = scripted();
      const result = await createSecretServiceStore({ runner, dirs: [plain], env: {} }).check();
      expect(!result.ok && result.error.message).toBe("secret-tool is not installed");
      expect(requests).toEqual([]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("looks for a missing tool again at the next call, and finds it once, in the first folder that has it", async () => {
    const late = mkdtempSync(join(tmpdir(), "tokama-secret-tool-late-"));
    try {
      const { runner, requests } = scripted();
      const store = createSecretServiceStore({ runner, dirs: [join(late, "bin"), late, dir], env: {} });
      // `dir` has it from the start, so the first folder that has it is `dir` ...
      await store.has(ref);
      expect(requests[0]?.command).toHaveProperty("argv.0", TOOL);
      // ... and a later install in an earlier folder does not move it.
      writeFileSync(join(late, "secret-tool"), "");
      chmodSync(join(late, "secret-tool"), 0o755);
      await store.has(ref);
      expect(requests[1]?.command).toHaveProperty("argv.0", TOOL);

      const lateOnly = createSecretServiceStore({ runner, dirs: [join(late, "missing")], env: {} });
      expect((await lateOnly.has(ref)).ok).toBe(false);
      const second = createSecretServiceStore({ runner, dirs: [late], env: {} });
      rmSync(join(late, "secret-tool"));
      expect((await second.has(ref)).ok).toBe(false);
      writeFileSync(join(late, "secret-tool"), "");
      chmodSync(join(late, "secret-tool"), 0o755);
      expect((await second.has(ref)).ok).toBe(true);
      expect(requests[2]?.command).toHaveProperty("argv.0", join(late, "secret-tool"));
    } finally {
      rmSync(late, { recursive: true, force: true });
    }
  });

  it("reports a tool that cannot start, a timeout and a kill as unavailable or failed", async () => {
    const notStarted: ProcessRunner = {
      run: () => Promise.resolve({ kind: "not-started", reason: "spawn-error", message: "spawn ENOENT", code: "ENOENT" }),
    };
    const failedStart = await createSecretServiceStore({ runner: notStarted, dirs: [dir], env: {} }).get(ref);
    expect(!failedStart.ok && failedStart.error).toEqual({ code: "unavailable", message: "secret-tool could not be started" });

    const timedOut = await storeFor({ exitCode: null, result: { timedOut: true } }).store.get(ref);
    expect(!timedOut.ok && timedOut.error).toEqual({ code: "unavailable", message: "The keyring did not answer within 30 s; an unlock dialog may be waiting" });

    const killed = await storeFor({ exitCode: null }).store.get(ref);
    expect(!killed.ok && killed.error.code).toBe("failed");
  });

  it("keeps the timeout of the check short and the timeout of a call configurable", async () => {
    const { runner, requests } = scripted();
    const store = createSecretServiceStore({ runner, dirs: [dir], env: {}, timeoutMs: 5_000 });
    await store.has(ref);
    await store.check();
    expect(requests.map((request) => request.timeoutMs)).toEqual([5_000, 5_000]);
    const slow = scripted();
    await createSecretServiceStore({ runner: slow.runner, dirs: [dir], env: {} }).check();
    expect(slow.requests[0]?.timeoutMs).toBe(8_000);
  });

  it("turns a runner rejection into a failed result without the value", async () => {
    const broken: ProcessRunner = { run: () => Promise.reject(new Error(VALUE)) };
    const result = await createSecretServiceStore({ runner: broken, dirs: [dir], env: {} }).set(ref, new Secret(VALUE));
    expect(!result.ok && result.error.code).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  it("fails a get whose output is not what set writes", async () => {
    for (const stdout of [[], [VALUE], [ENCODED, ENCODED], ["not base64!"], ["abc"]]) {
      const result = await storeFor({ stdout }).store.get(ref);
      expect(!result.ok && result.error.code).toBe("failed");
      expect(JSON.stringify(result)).not.toContain(VALUE);
    }
  });

  it("keeps the value and the tool output out of every error", async () => {
    const echo = [`secret-tool: ${VALUE}`, ENCODED, `locked ${VALUE}`, `org.freedesktop.secrets ${ENCODED}`];
    const scripts: Script[] = [
      ...[1, 2, 5].map((exitCode) => ({ exitCode, stderr: echo, stdout: echo })),
      { exitCode: null, stderr: echo, stdout: echo },
      { exitCode: null, stderr: echo, stdout: echo, result: { timedOut: true } },
      { exitCode: 0, stderr: echo, stdout: echo },
    ];
    for (const script of scripts) {
      for (const result of await allCalls(storeFor(script).store)) {
        if (result.ok) continue;
        const text = JSON.stringify(result.error);
        for (const leaked of [VALUE, ENCODED, "secret-tool:"]) expect(text).not.toContain(leaked);
      }
    }
  });

  it("refuses an invalid ref or value before it starts anything", async () => {
    const { store, requests } = storeFor();
    const bad = { connectionId: "pg", key: "has.dot" };
    expect(!(await store.set(bad, new Secret(VALUE))).ok).toBe(true);
    expect(!(await store.get(bad)).ok).toBe(true);
    expect(!(await store.set(ref, new Secret(""))).ok).toBe(true);
    expect(requests).toEqual([]);
  });

  it("checks the store by looking up an item that cannot exist", async () => {
    const { store, requests } = storeFor();
    expect(await store.check()).toEqual({ ok: true, value: undefined });
    expect(requests[0]?.command).toEqual({ argv: [TOOL, "lookup", "service", "dev.tokama.connection", "account", "health-probe"] });
    expect(requests[0]?.stdin).toBeUndefined();
    expect(requests[0]?.stdout).toBeUndefined();
  });
});
