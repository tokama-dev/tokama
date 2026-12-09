import { spawn, type ChildProcess } from "node:child_process";
import { constants, fchmodSync, openSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { systemClock, type Clock, type TimerHandle } from "../clock/index.js";
import { randomBytes } from "node:crypto";
import { buildEnv } from "./env.js";
import { posixOrphanTable, RUN_ID_VARIABLE, sweepMarked, watchTree, type OrphanSweep, type OrphanTable } from "./orphans.js";
import { posixTree } from "./posix.js";
import { RawOutputFile } from "./raw-file.js";

export type TreeSignal = "SIGTERM" | "SIGKILL";

/** The OS-specific part of process control. One implementation per OS (POSIX now, Windows later). */
export interface ProcessTree {
  /** Spawn the child as the root of its own tree (a new process group on POSIX). */
  readonly detached: boolean;
  /** argv that runs `script` in the platform shell. */
  shellArgv(script: string): string[];
  /** Signals the child and its descendants. Never throws for a tree that is already gone. */
  signalTree(pid: number, signal: TreeSignal): void;
}

/** argv runs without a shell. A shell runs only when the caller asks for one. */
export type ProcessCommand = { readonly argv: readonly [string, ...string[]] } | { readonly shell: string };

export interface OutputSink {
  /**
   * Created or truncated with mode 0600 (transcripts can hold secrets); a symlink at the path is
   * refused. A regular file: bytes are written at their offset, so a FIFO fails. Raw bytes are
   * written as they arrive, before any callback runs (a capped file, past its head, may lag by up
   * to a second). stdout and stderr may name the same file; the sink that opens it first decides
   * `capFile`.
   */
  readonly file?: string;
  /**
   * Cap the file (`RunnerOptions.maxFileBytes`): past the cap its middle is cut and marked, so it
   * keeps the start and the real end of the output, and the result has `outputFileCut`. For a log
   * a person reads. Without it the file holds all of the output, for a caller that reads it back as data.
   */
  readonly capFile?: true;
  /**
   * Called once per line, without the line break. A throw stops the process and rejects the run.
   * `cut` is true when the line was over the runner's line limit: `line` is then only its start, the
   * rest up to the next line break was dropped, and the line is not data (a JSON line that was
   * cut must be treated as unreadable).
   */
  readonly onLine?: (line: string, cut?: boolean) => void;
}

/** The writing end of a child's stdin, for `RunRequest.interactive`. Neither call throws. */
export interface ChildInput {
  /** Writes `text` as it is; false when the stdin is already closed. */
  write(text: string): boolean;
  /** Closes the stdin. */
  end(): void;
}

export interface RunRequest {
  readonly command: ProcessCommand;
  readonly cwd: string;
  /** Added to the allowlisted parent variables; may override them. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Written to the child's stdin, which is then closed. Use it for data that must stay off the argv
   * (visible to every local user in `ps`), such as a secret. Without it, stdin is /dev/null.
   */
  readonly stdin?: string;
  /**
   * A conversation with the child: called once with a writer to its stdin, right after the child
   * started, and the stdin stays open until `end()` or the end of the call. For a program that
   * answers each line it is sent (an MCP server over stdio), read through `stdout.onLine`. Not
   * together with `stdin`. A throw stops the process and rejects the run.
   */
  readonly interactive?: (input: ChildInput) => void;
  readonly stdout?: OutputSink;
  readonly stderr?: OutputSink;
  /**
   * Called once with the child's pid right after it started. On POSIX the pid is also the id of
   * the child's process group, so a caller can record it and kill a leftover tree after a restart.
   * A throw stops the process and rejects the run.
   */
  readonly onSpawn?: (pid: number) => void;
  /**
   * Before the result, stop every process the call left running outside its process group (a
   * `setsid` or double-forked child), found by the `TOKAMA_RUN_ID` variable the call carries; the
   * result then has `orphans`. For a call whose files must not change after it ended.
   */
  readonly sweepOrphans?: true;
}

export interface RunFinished {
  readonly kind: "finished";
  readonly pid: number;
  /** null when a signal ended the process. */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /**
   * The timeout stop ended the child: it died by a signal, or it exited with the conventional
   * code for a stop signal the runner sent (143 after SIGTERM, 137 after SIGKILL), as a child
   * that traps SIGTERM does. A child that exited with any other code (e.g. 0, before the stop
   * reached it) reports false.
   */
  readonly timedOut: boolean;
  /** The abort stop ended the child; same rule as timedOut. */
  readonly aborted: boolean;
  /** Set (true) only when a stdout line went over the line limit and was cut (see `OutputSink.onLine`). */
  readonly stdoutCut?: true;
  /** Set (true) only when a stderr line went over the line limit and was cut. */
  readonly stderrCut?: true;
  /** Set (true) only when an output file went over its size cap and the middle of its output was left out. */
  readonly outputFileCut?: true;
  /**
   * Only for a call with `sweepOrphans`: how many leftover processes the sweep stopped, the pids
   * still running after it, and `unread` when the process table could not be read (a caller must
   * then treat the call as one that may have left a process).
   */
  readonly orphans?: OrphanSweep;
  readonly startedAt: number;
  /** When the child exited (output may drain a little later). */
  readonly endedAt: number;
  readonly durationMs: number;
}

export interface RunNotStarted {
  readonly kind: "not-started";
  readonly reason: "aborted" | "spawn-error";
  readonly message: string;
  readonly code?: string;
}

/** Expected failures are values; a rejection means a bug in a callback or an unwritable output file. */
export type RunResult = RunFinished | RunNotStarted;

export interface ProcessRunner {
  run(request: RunRequest): Promise<RunResult>;
}

export interface RunnerOptions {
  readonly tree?: ProcessTree;
  /** Time and timers; inject a manual clock to make timeout and grace tests deterministic. */
  readonly clock?: Clock;
  /** Source of the allowlisted variables. Default: process.env. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Time between SIGTERM and SIGKILL on a stop. */
  readonly killGraceMs?: number;
  /** How long to wait for output after the child exited (an escaped descendant may hold the pipes). */
  readonly drainMs?: number;
  /**
   * The longest line, in characters, kept for `onLine`; a longer line is cut. This bounds the memory
   * one unterminated line can take. Default: `MAX_LINE_CHARS`.
   */
  readonly maxLineChars?: number;
  /**
   * The most a file with `OutputSink.capFile` holds, in bytes, plus up to one chunk (64 KiB) and
   * the one-line mark: the first quarter and the last three quarters of the output. Default: `MAX_FILE_BYTES`.
   */
  readonly maxFileBytes?: number;
  /** The process table for `RunRequest.sweepOrphans`. Default: the OS's own. */
  readonly orphans?: OrphanTable;
  /** Where the process tree is read while a swept call runs, on an OS that hides some environments. Default: 500 ms. */
  readonly watchMs?: number;
}

/**
 * What a result says about the sweep, as fields to spread into an end event or a check result:
 * pids still running, why the table could not be read, and how many processes were stopped, with
 * their program names. Empty for a call without a sweep.
 */
export function sweepFields(result: RunResult): { leftRunning?: number[]; sweepUnread?: string; stoppedRunning?: number; stoppedNames?: string[] } {
  const swept = result.kind === "finished" ? result.orphans : undefined;
  if (swept === undefined) return {};
  return {
    ...(swept.left.length > 0 && { leftRunning: [...swept.left] }),
    ...(swept.unread !== undefined && { sweepUnread: swept.unread }),
    ...(swept.stopped > 0 && { stoppedRunning: swept.stopped, stoppedNames: [...swept.stoppedNames] }),
  };
}

/**
 * Default cap of one output file: 32 MiB. A real check log is a few hundred kilobytes; a failing
 * test run with full stack traces stays under a few megabytes. A command that never stops writes
 * hundreds of megabytes a minute, and a check may run 20 minutes, so without a cap it can fill the disk.
 */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Default line limit: 8 Mi characters. One endless line then takes 60 to 80 MB above the start
 * (measured: the line, its flat copy and the chunks in flight). A real line is far smaller: the
 * largest an agent CLI writes is one JSON event that holds a big tool result, a few hundred
 * kilobytes, and the longest answer Tokama reads in one line (a CLI's model list) is about 1 MB.
 */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** For an error message when a call ended without a result and a line of its output was cut. */
export const LINE_CUT_EXPLANATION = "an output line of the CLI was longer than Tokama reads (8 Mi characters) and was skipped";

// O_NOFOLLOW does not exist on Windows; the Windows tree implementation will need its own guard.
const OUTPUT_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);

function defaultTree(): ProcessTree {
  if (process.platform === "win32") throw new Error("process control on Windows is not implemented yet");
  return posixTree;
}

export function createProcessRunner(options: RunnerOptions = {}): ProcessRunner {
  const tree = options.tree ?? defaultTree();
  const clock = options.clock ?? systemClock;
  const parentEnv = options.parentEnv ?? process.env;
  const killGraceMs = options.killGraceMs ?? 2_000;
  const drainMs = options.drainMs ?? 2_000;
  const maxLineChars = options.maxLineChars ?? MAX_LINE_CHARS;
  if (!(maxLineChars > 0)) throw new RangeError(`maxLineChars must be greater than 0, got ${maxLineChars}`);
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  if (!(maxFileBytes >= 4)) throw new RangeError(`maxFileBytes must be at least 4, got ${maxFileBytes}`);
  const headBytes = Math.floor(maxFileBytes / 4);
  const orphanTable = options.orphans ?? posixOrphanTable;
  const watchMs = options.watchMs ?? 500;

  return {
    run(request) {
      // Both would write to one stdin, and the second writer's text could land inside the first's.
      if (request.stdin !== undefined && request.interactive !== undefined) return Promise.reject(new TypeError("stdin and interactive cannot be used together"));
      if (request.signal?.aborted) {
        return Promise.resolve({ kind: "not-started", reason: "aborted", message: "aborted before start" });
      }
      const argv = "argv" in request.command ? [...request.command.argv] : tree.shellArgv(request.command.shell);
      const [file, ...args] = argv;
      if (file === undefined) return Promise.reject(new TypeError("empty argv"));
      // Last, so the caller cannot replace it. 32 hex characters; the name holds no KEY, SECRET or
      // TOKEN, which Codex CLI filters out of its commands' environment.
      const marker = request.sweepOrphans === true ? randomBytes(16).toString("hex") : undefined;
      const env = buildEnv(parentEnv, { ...request.env, ...(marker !== undefined && { [RUN_ID_VARIABLE]: marker }) });
      const files = new Map<string, RawOutputFile>();
      const openFile = (sink: OutputSink | undefined) => {
        const path = sink?.file;
        if (path === undefined) return undefined;
        const key = resolvePath(path);
        let file = files.get(key);
        if (file === undefined) {
          const fd = openSync(path, OUTPUT_FLAGS, 0o600);
          file = sink?.capFile === true ? new RawOutputFile(fd, clock, headBytes, maxFileBytes - headBytes) : new RawOutputFile(fd, clock, Infinity, 0);
          files.set(key, file);
          // The mode above applies only to a new file.
          fchmodSync(fd, 0o600);
        }
        return file;
      };
      const closeFiles = () => {
        // The map stays: the result still asks the files whether they were cut.
        files.forEach((file) => file.close());
      };

      return new Promise<RunResult>((resolve, reject) => {
        let child: ChildProcess;
        let startedAt: number;
        const flushers: Array<() => void> = [];
        let stdoutFile: RawOutputFile | undefined;
        let stderrFile: RawOutputFile | undefined;
        try {
          stdoutFile = openFile(request.stdout);
          stderrFile = openFile(request.stderr);
        } catch (error) {
          closeFiles();
          reject(error);
          return;
        }
        try {
          startedAt = clock.now();
          child = spawn(file, args, {
            cwd: request.cwd,
            env,
            stdio: [request.stdin === undefined && request.interactive === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            detached: tree.detached,
            windowsHide: true,
          });
        } catch (error) {
          // Node throws some spawn failures (ENOTDIR, E2BIG) instead of emitting "error".
          closeFiles();
          resolve(spawnError(error as NodeJS.ErrnoException));
          return;
        }
        if (request.stdin !== undefined) {
          // A child that exits without reading its input makes the write fail with EPIPE; its exit
          // code still reports what happened.
          child.stdin?.on("error", () => {});
          child.stdin?.end(request.stdin);
        }
        const stdoutPipe = pipeOutput(child.stdout, request.stdout, stdoutFile, maxLineChars, fail);
        const stderrPipe = pipeOutput(child.stderr, request.stderr, stderrFile, maxLineChars, fail);
        flushers.push(stdoutPipe.flush, stderrPipe.flush);

        let stopping: "timeout" | "abort" | "failure" | undefined;
        let failure: { error: unknown } | undefined;
        files.forEach((file) => {
          file.onError = fail;
          // Before the files close, so the tail of a capped file reaches the disk.
          flushers.push(() => {
            try {
              file.flush();
            } catch (error) {
              failure ??= { error };
            }
          });
        });
        let exit: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
        let settled = false;
        const timers = new Set<TimerHandle>();
        const later = (ms: number, callback: () => void) => {
          const handle = clock.setTimeout(() => {
            timers.delete(handle);
            callback();
          }, ms);
          timers.add(handle);
          return handle;
        };
        const cancel = (handle: TimerHandle | undefined) => {
          if (handle !== undefined && timers.delete(handle)) clock.clearTimeout(handle);
        };
        const signalTree = (signal: TreeSignal) => {
          if (child.pid !== undefined) tree.signalTree(child.pid, signal);
        };

        // Stop signals only; the cleanup kill after the exit does not count.
        const stopsSent = new Set<TreeSignal>();
        const stopSignal = (signal: TreeSignal) => {
          stopsSent.add(signal);
          signalTree(signal);
        };
        let grace: TimerHandle | undefined;
        function stop(why: "timeout" | "abort" | "failure") {
          // After the exit the tree was already killed; only draining is left.
          if (stopping !== undefined || exit !== undefined) return;
          stopping = why;
          stopSignal("SIGTERM");
          grace = later(killGraceMs, () => stopSignal("SIGKILL"));
        }
        function fail(error: unknown) {
          failure ??= { error };
          stop("failure");
        }
        const onAbort = () => stop("abort");
        request.signal?.addEventListener("abort", onAbort, { once: true });
        if (request.timeoutMs !== undefined) later(request.timeoutMs, () => stop("timeout"));
        if (child.pid !== undefined && request.onSpawn !== undefined) {
          try {
            request.onSpawn(child.pid);
          } catch (error) {
            fail(error);
          }
        }

        if (request.interactive !== undefined && child.stdin !== null) {
          const stdin = child.stdin;
          // A child that exits without reading makes a write fail with EPIPE; its exit still reports what happened.
          stdin.on("error", () => {});
          try {
            request.interactive({
              write: (text) => stdin.writable && !stdin.writableEnded && stdin.write(text),
              end: () => {
                if (!stdin.writableEnded) stdin.end();
              },
            });
          } catch (error) {
            fail(error);
          }
        }

        // The tree is read while the call runs only where `ps -E` cannot show every environment.
        const watch =
          marker !== undefined && child.pid !== undefined && orphanTable.hidesEnvironment ? watchTree(orphanTable, child.pid, clock, watchMs) : undefined;
        let swept: OrphanSweep | undefined;

        // A function builds the result after the last partial lines were flushed, so it can report them.
        function finish(result: RunResult | (() => RunResult)) {
          if (settled) return;
          settled = true;
          timers.forEach((handle) => clock.clearTimeout(handle));
          timers.clear();
          request.signal?.removeEventListener("abort", onAbort);
          flushers.forEach((flush) => flush());
          closeFiles();
          const seen = watch?.stop();
          const done = () => {
            if (failure !== undefined) reject(failure.error);
            else resolve(typeof result === "function" ? result() : result);
          };
          if (marker === undefined || child.pid === undefined) return done();
          // The sweep runs on every path, a rejection included. A sweep that fails is reported as unread, never as clean.
          sweepMarked(marker, { table: orphanTable, clock, graceMs: killGraceMs, ...(seen !== undefined && { seen }) }).then(
            (sweep) => {
              swept = sweep;
              done();
            },
            (error: unknown) => {
              swept = { stopped: 0, stoppedNames: [], left: [], unread: error instanceof Error ? error.message : String(error) };
              done();
            },
          );
        }
        const finished = (): RunFinished => {
          const endedAt = exit?.at ?? clock.now();
          const stopped =
            exit !== undefined &&
            (exit.signal !== null ||
              (stopsSent.has("SIGTERM") && exit.code === 143) ||
              (stopsSent.has("SIGKILL") && exit.code === 137));
          return {
            kind: "finished",
            pid: child.pid ?? -1,
            exitCode: exit?.code ?? null,
            signal: exit?.signal ?? null,
            timedOut: stopping === "timeout" && stopped,
            aborted: stopping === "abort" && stopped,
            ...(stdoutPipe.cut() && { stdoutCut: true as const }),
            ...(stderrPipe.cut() && { stderrCut: true as const }),
            ...([...files.values()].some((file) => file.cut) && { outputFileCut: true as const }),
            ...(swept !== undefined && { orphans: swept }),
            startedAt,
            endedAt,
            durationMs: endedAt - startedAt,
          };
        };

        child.once("error", (error: NodeJS.ErrnoException) => {
          // Only a failed spawn has no pid; other child errors come with an exit or close.
          if (child.pid === undefined) finish(spawnError(error));
        });
        child.once("exit", (code, signal) => {
          exit = { code, signal, at: clock.now() };
          cancel(grace);
          // Tools the call started in the background must not outlive it.
          signalTree("SIGKILL");
          later(drainMs, () => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(finished);
          });
        });
        child.once("close", () => {
          if (child.pid !== undefined) finish(finished);
        });
      });
    },
  };
}

function spawnError(error: NodeJS.ErrnoException): RunNotStarted {
  return {
    kind: "not-started",
    reason: "spawn-error",
    message: error.message,
    ...(error.code !== undefined && { code: error.code }),
  };
}

/** Where to cut `text` at `max` characters without splitting a surrogate pair. */
function startOfCut(text: string, max: number): number {
  const last = text.charCodeAt(max - 1);
  return last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
}

/**
 * Writes each chunk to `file`, then splits it into lines for `sink.onLine`. A line over `maxChars` is
 * passed on cut at `maxChars`, and the rest of it is dropped as it arrives, so memory stays bounded
 * by the limit. `flush` delivers the last partial line; `cut` tells whether any line was cut.
 */
function pipeOutput(
  stream: Readable | null,
  sink: OutputSink | undefined,
  file: RawOutputFile | undefined,
  maxChars: number,
  fail: (error: unknown) => void,
): { flush: () => void; cut: () => boolean } {
  const decoder = new StringDecoder("utf8");
  let partial = "";
  let failed = false;
  let anyCut = false;
  // The current line is over the limit and its start was already passed on: skip to the next line break.
  let dropping = false;
  const emit = (line: string) => {
    if (failed || sink?.onLine === undefined) return;
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    const cut = text.length > maxChars;
    if (cut) anyCut = true;
    try {
      sink.onLine(cut ? text.slice(0, startOfCut(text, maxChars)) : text, cut);
    } catch (error) {
      failed = true;
      fail(error);
    }
  };
  const feed = (text: string) => {
    while (text !== "") {
      const end = text.indexOf("\n");
      if (dropping) {
        if (end === -1) return;
        dropping = false;
        text = text.slice(end + 1);
        continue;
      }
      if (end === -1) {
        partial += text;
        // A last "\r" may belong to a line break that comes next, so it does not count yet.
        if (partial.length > maxChars + (partial.endsWith("\r") ? 1 : 0)) {
          emit(partial);
          partial = "";
          dropping = true;
        }
        return;
      }
      emit(partial + text.slice(0, end));
      partial = "";
      text = text.slice(end + 1);
    }
  };
  stream?.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      file?.write(chunk);
    } catch (error) {
      failed = true;
      fail(error);
      return;
    }
    if (sink?.onLine === undefined) return;
    feed(decoder.write(chunk));
  });
  return {
    flush: () => {
      const rest = decoder.end();
      if (!dropping) feed(rest);
      if (partial !== "") emit(partial);
      partial = "";
    },
    cut: () => anyCut,
  };
}
