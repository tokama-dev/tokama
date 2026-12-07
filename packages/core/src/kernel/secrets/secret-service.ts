import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { createProcessRunner, type ProcessRunner } from "../process/index.js";
import { err, ok, type Result } from "../result/index.js";
import { Secret } from "./secret.js";
import { SECRET_SERVICE, checkValue, storeName, type SecretError, type SecretStore } from "./store.js";

// Linux: the freedesktop Secret Service (GNOME Keyring, KWallet, KeePassXC) through `secret-tool`,
// run by the kernel process runner with argv only. No D-Bus library and no native module: the
// packaged app ships neither.
// - The value never goes on an argv (every local user can read argvs with `ps`): `secret-tool
//   store` reads it from stdin.
// - The value is stored as base64 of its UTF-8 bytes. `secret-tool lookup` prints the raw value, and
//   the runner hands output over line by line without line breaks and carriage returns, so a value
//   with a newline, a trailing newline or a `\r` could not be read back exactly. Base64 is one line
//   and carries any text.
// - `secret-tool lookup` and `clear` exit 1 both for "no such item" (nothing on stderr) and for a
//   failure (a line on stderr from the Secret Service or D-Bus).
// Errors say what went wrong in plain words. The words of stderr only choose the message; they are
// never passed on, since the tool's output must not reach a log.

export interface SecretServiceStoreOptions {
  readonly runner?: ProcessRunner;
  /**
   * Where the session bus is found: only `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` of it go
   * to `secret-tool`, since the runner drops them otherwise. Default: the process environment.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Folders searched for `secret-tool`, in order; never the PATH. Default: the standard system folders. */
  readonly dirs?: readonly string[];
  /** Kills `secret-tool` if it hangs, e.g. on a keyring unlock dialog. Default 30 s. */
  readonly timeoutMs?: number;
}

const STANDARD_DIRS = ["/usr/bin", "/usr/local/bin", "/bin", "/usr/sbin", "/sbin"];

/** The most a health check waits: the setup reply waits for it. */
const CHECK_TIMEOUT_MS = 8_000;

/** Not a possible `<connectionId>.<key>` account (no `.`), so the probe can never name a stored secret. */
const PROBE_ACCOUNT = "health-probe";

const BUS_VARIABLES = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const;

// What the tool says: a locked collection or a dialog nobody answers, a keyring with no collection
// to keep secrets in ("Object does not exist at path .../collection/login": the login keyring was
// never created, or only exists after an unlock prompt), or no Secret Service on the bus.
const LOCKED = /lock|cancel|dismiss|denied|prompt/i;
const NO_COLLECTION = /does not exist at path|no such (object|collection)/i;
const NO_KEYRING = /org\.freedesktop\.secrets|d-?bus|autolaunch|connect|ServiceUnknown|NameHasNoOwner|not provided by any/i;

/** `stderr` is all of the tool's error output, for choosing a message only. */
type Outcome = { readonly code: number; readonly stdout: readonly string[]; readonly lines: number; readonly stderr: string };

const NOT_FOUND: SecretError = { code: "not_found", message: "no secret stored under this ref" };

export function createSecretServiceStore(options: SecretServiceStoreOptions = {}): SecretStore {
  const runner = options.runner ?? createProcessRunner();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const dirs = options.dirs ?? STANDARD_DIRS;
  const parent = options.env ?? process.env;
  // C locale: the stderr patterns below are English, and GLib translates its messages.
  const env: Record<string, string> = { LC_ALL: "C" };
  for (const name of BUS_VARIABLES) {
    const value = parent[name];
    if (value !== undefined && value !== "") env[name] = value;
  }

  // Found once; a missing tool is looked for again at the next call, so installing it needs no restart.
  let program: string | undefined;
  const tool = () => (program ??= dirs.map((dir) => join(dir, "secret-tool")).find(isExecutable));

  async function run(command: string, args: readonly string[], limit: number, io: { readonly stdin?: string; readonly output?: "keep" | "count" } = {}): Promise<Result<Outcome, SecretError>> {
    const file = tool();
    if (file === undefined) return err({ code: "unavailable", message: "secret-tool is not installed" });
    const stdout: string[] = [];
    let lines = 0;
    let stderr = "";
    try {
      const result = await runner.run({
        command: { argv: [file, command, ...args] },
        cwd: "/",
        env,
        timeoutMs: limit,
        ...(io.stdin !== undefined && { stdin: io.stdin }),
        ...(io.output !== undefined && {
          stdout: {
            onLine: (line: string) => {
              lines++;
              if (io.output === "keep") stdout.push(line);
            },
          },
        }),
        stderr: { onLine: (line) => (stderr = `${stderr} ${line}`.slice(0, 2000)) },
      });
      if (result.kind === "not-started") return err({ code: "unavailable", message: "secret-tool could not be started" });
      if (result.timedOut) return err({ code: "unavailable", message: `The keyring did not answer within ${limit / 1000} s; an unlock dialog may be waiting` });
      if (result.exitCode === null) return err({ code: "failed", message: `secret-tool ${command} was killed by ${result.signal}` });
      return ok({ code: result.exitCode, stdout, lines, stderr: stderr.trim() });
    } catch {
      return err({ code: "failed", message: `secret-tool ${command} could not be run` });
    }
  }

  /** Exit 1 with nothing on stderr is "no such item"; any stderr is a failure of the service or the bus. */
  function failure(command: string, outcome: Outcome): SecretError {
    if (outcome.stderr === "") {
      return outcome.code === 1 ? NOT_FOUND : { code: "failed", message: `secret-tool ${command} exited with code ${outcome.code}` };
    }
    if (NO_COLLECTION.test(outcome.stderr)) return { code: "unavailable", message: "The keyring has no unlocked collection to keep secrets in" };
    if (LOCKED.test(outcome.stderr)) return { code: "unavailable", message: "The keyring is locked and was not unlocked" };
    if (NO_KEYRING.test(outcome.stderr)) return { code: "unavailable", message: "No keyring is running in this session" };
    return { code: "failed", message: `secret-tool ${command} failed` };
  }

  /**
   * A locked item whose unlock dialog was dismissed makes `lookup` exit 1 and say nothing, the same
   * as a missing item. `search` without `--unlock` tells them apart. Only the number of output
   * lines is read: the output holds the value, so it is neither kept nor logged.
   */
  async function missOrLocked(name: { readonly service: string; readonly account: string }): Promise<SecretError> {
    const outcome = await run("search", attributes(name), timeoutMs, { output: "count" });
    if (!outcome.ok) return outcome.error;
    return outcome.value.lines > 0 ? { code: "unavailable", message: "The keyring is locked and was not unlocked" } : NOT_FOUND;
  }

  return {
    async set(ref, value) {
      const name = storeName(ref);
      if (!name.ok) return name;
      const text = checkValue(value);
      if (!text.ok) return text;
      const stdin = Buffer.from(text.value, "utf8").toString("base64");
      const outcome = await run("store", ["--label=Tokama connection", ...attributes(name.value)], timeoutMs, { stdin });
      if (!outcome.ok) return outcome;
      if (outcome.value.code === 0) return ok(undefined);
      const error = failure("store", outcome.value);
      // A store that exits 1 and says nothing did not find anything: that is no answer for a write.
      return err(error.code === "not_found" ? { code: "failed", message: "secret-tool store exited with code 1" } : error);
    },

    async get(ref) {
      const name = storeName(ref);
      if (!name.ok) return name;
      const outcome = await run("lookup", attributes(name.value), timeoutMs, { output: "keep" });
      if (!outcome.ok) return outcome;
      if (outcome.value.code !== 0) {
        const error = failure("lookup", outcome.value);
        return err(error.code === "not_found" ? await missOrLocked(name.value) : error);
      }
      const text = decode(outcome.value.stdout);
      if (text === undefined) return err({ code: "failed", message: "the stored secret is not in the form Tokama writes" });
      return ok(new Secret(text));
    },

    async delete(ref) {
      const name = storeName(ref);
      if (!name.ok) return name;
      const outcome = await run("clear", attributes(name.value), timeoutMs);
      if (!outcome.ok) return outcome;
      if (outcome.value.code === 0) return ok(undefined);
      const error = failure("clear", outcome.value);
      return error.code === "not_found" ? ok(undefined) : err(error);
    },

    async has(ref) {
      const name = storeName(ref);
      if (!name.ok) return name;
      const outcome = await run("lookup", attributes(name.value), timeoutMs);
      if (!outcome.ok) return outcome;
      if (outcome.value.code === 0) return ok(true);
      const error = failure("lookup", outcome.value);
      if (error.code !== "not_found") return err(error);
      const miss = await missOrLocked(name.value);
      return miss.code === "not_found" ? ok(false) : err(miss);
    },

    // Looks up an item that cannot exist: shows whether a Secret Service answers and reads nothing.
    async check() {
      const outcome = await run("lookup", ["service", SECRET_SERVICE, "account", PROBE_ACCOUNT], Math.min(timeoutMs, CHECK_TIMEOUT_MS));
      if (!outcome.ok) return outcome;
      if (outcome.value.code === 0) return ok(undefined);
      const error = failure("lookup", outcome.value);
      return error.code === "not_found" ? ok(undefined) : err(error);
    },
  };
}

function attributes(name: { readonly service: string; readonly account: string }): string[] {
  return ["service", name.service, "account", name.account];
}

/** The value of a lookup: one line of base64 as `set` writes it. */
function decode(lines: readonly string[]): string | undefined {
  const [line, ...rest] = lines;
  if (line === undefined || rest.length > 0 || line.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(line)) return undefined;
  return Buffer.from(line, "base64").toString("utf8");
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
