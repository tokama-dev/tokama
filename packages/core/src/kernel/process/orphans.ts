// Stops what a call left running after its process group was killed: a child that started its own
// session (setsid) or double-forked leaves the group, and a parent-id walk loses it once its parent
// is gone. The runner gives each call a marker variable that every descendant inherits, so the
// processes that still carry it are the call's leftovers. On macOS the environment of Apple's own
// programs (/bin/sh, sleep, the system python) cannot be read, so the runner also watches the
// parent-id tree while the call runs, and a leftover seen there counts too.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { sleep, systemClock, type Clock, type TimerHandle } from "../clock/index.js";
import { errnoCode } from "../errno/index.js";
import { signalPid } from "./interrupt.js";
import { descendants, identity, posixProcessTable, type ProcessInfo, type ProcessTable } from "./leftover.js";
import type { TreeSignal } from "./runner.js";

/** The variable every call that asked for a sweep carries; its value is the call's marker. */
export const RUN_ID_VARIABLE = "TOKAMA_RUN_ID";

/** The OS-specific part of finding a call's leftovers. One per OS (Linux reads /proc, macOS reads ps). */
export interface OrphanTable extends ProcessTable {
  /** True when the OS hides the environment of some processes, so `marked` can miss them (macOS: Apple's own programs). */
  readonly hidesEnvironment: boolean;
  /** The processes of the user whose environment holds `RUN_ID_VARIABLE=<marker>`. */
  marked(marker: string): Promise<ProcessInfo[]>;
  /** Signals one process, never a group. Must not throw for a process that is gone. */
  signalPid(pid: number, signal: TreeSignal): void;
}

export const MAX_STOPPED_NAMES = 5;

export interface OrphanSweep {
  /** Processes that were running and are gone now. */
  readonly stopped: number;
  /** The distinct program names of the stopped processes, in the order found, at most `MAX_STOPPED_NAMES`; one whose name could not be read is left out. */
  readonly stoppedNames: readonly string[];
  /** Pids that were still running at the deadline. */
  readonly left: readonly number[];
  /** Why the process table could not be read (after one retry). Then `left` is what was known, and nothing can be said of the rest. */
  readonly unread?: string;
}

export interface SweepOptions {
  readonly table: OrphanTable;
  readonly clock?: Clock;
  /** Identities (`identity()`) of processes seen under the call while it ran. */
  readonly seen?: ReadonlySet<string>;
  /** Time between SIGTERM and SIGKILL. Default: 2 s. */
  readonly graceMs?: number;
  /** When to give up and report what is left. Default: 3 times the grace time. */
  readonly deadlineMs?: number;
  /** How often the table is read while waiting. Default: 100 ms. */
  readonly pollMs?: number;
  /** This process; never signalled. */
  readonly selfPid?: number;
}

/**
 * Ends every process that carries `marker` (or was seen under the call): SIGTERM at once, SIGKILL
 * after the grace time, and the table is read again until none is left or the deadline passes. A
 * process counts by pid and start time, so a pid reused meanwhile is left alone.
 */
export async function sweepMarked(marker: string, options: SweepOptions): Promise<OrphanSweep> {
  const { table } = options;
  const clock = options.clock ?? systemClock;
  const selfPid = options.selfPid ?? process.pid;
  const graceMs = options.graceMs ?? 2_000;
  const deadlineMs = options.deadlineMs ?? graceMs * 3;
  const pollMs = options.pollMs ?? 100;
  const seen = options.seen ?? new Set<string>();

  const find = async (): Promise<ProcessInfo[]> => {
    const found = new Map<string, ProcessInfo>();
    for (const p of await table.marked(marker)) found.set(identity(p), p);
    if (seen.size > 0) for (const p of await table.list()) if (seen.has(identity(p))) found.set(identity(p), p);
    return [...found.values()].filter((p) => p.pid > 1 && p.pid !== selfPid);
  };

  // A read that fails is tried once more; a second failure ends the sweep as unread, never as clean.
  const read = async (): Promise<ProcessInfo[] | string> => {
    try {
      return await find();
    } catch {
      try {
        return await find();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
  };

  const first = await read();
  if (typeof first === "string") return { stopped: 0, stoppedNames: [], left: [], unread: first };
  let live = first;
  if (live.length === 0) return { stopped: 0, stoppedNames: [], left: [] };
  // Every process seen, with the name it had when it was alive; the first read that shows one is the one that counts.
  const everyone = new Map<string, string | undefined>();
  const remember = (list: readonly ProcessInfo[]) => list.forEach((p) => everyone.has(identity(p)) || everyone.set(identity(p), p.name));
  remember(live);
  const result = (): Pick<OrphanSweep, "stopped" | "stoppedNames" | "left"> => {
    const alive = new Set(live.map(identity));
    const gone = [...everyone].filter(([key]) => !alive.has(key));
    const names = [...new Set(gone.flatMap(([, name]) => (name === undefined ? [] : [name])))].slice(0, MAX_STOPPED_NAMES);
    return { stopped: gone.length, stoppedNames: names, left: live.map((p) => p.pid) };
  };
  const termed = new Set<string>();
  const start = clock.now();
  for (;;) {
    const forced = clock.now() - start >= graceMs;
    for (const p of live) {
      if (forced) table.signalPid(p.pid, "SIGKILL");
      else if (!termed.has(identity(p))) table.signalPid(p.pid, "SIGTERM");
      termed.add(identity(p));
    }
    await sleep(clock, pollMs);
    const next = await read();
    if (typeof next === "string") return { ...result(), unread: next };
    live = next;
    remember(live);
    if (live.length === 0) break;
    if (clock.now() - start >= deadlineMs) break;
  }
  return result();
}

/**
 * Remembers every process that was under `rootPid` by parent id at one of the reads, one read each
 * `intervalMs` until `stop`. A descendant that reparents to init later is still known.
 */
export function watchTree(table: ProcessTable, rootPid: number, clock: Clock, intervalMs: number): { stop(): Set<string> } {
  const seen = new Set<string>();
  let timer: TimerHandle | undefined;
  let stopped = false;
  // The root as the first read showed it: after it exits, its pid may belong to another process.
  let rootIdentity: string | undefined;
  const read = () => {
    table.list().then(
      (snapshot) => {
        const root = snapshot.find((p) => p.pid === rootPid && (rootIdentity === undefined || identity(p) === rootIdentity));
        if (root !== undefined) {
          rootIdentity ??= identity(root);
          for (const p of descendants(snapshot, root)) if (p.pid !== rootPid) seen.add(identity(p));
        }
        next();
      },
      () => next(),
    );
  };
  const next = () => {
    if (!stopped) timer = clock.setTimeout(read, intervalMs);
  };
  read();
  return {
    stop() {
      stopped = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      return seen;
    },
  };
}

/** Whether an environment block (entries separated by NUL) holds the marker's entry exactly. */
export function environHasMarker(environ: string, marker: string): boolean {
  const entry = `${RUN_ID_VARIABLE}=${marker}`;
  return environ.split("\0").includes(entry);
}

/** A ps line made of `-o pid=,command=` with `-E`: the command, then the environment. */
export function pidsWithMarker(psOutput: string, marker: string): number[] {
  const entry = ` ${RUN_ID_VARIABLE}=${marker}`;
  const pids: number[] = [];
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s/.exec(line);
    if (match === null) continue;
    const at = line.indexOf(entry);
    // The entry ends the line or is followed by the next variable.
    if (at >= 0 && (line.length === at + entry.length || line[at + entry.length] === " ")) pids.push(Number(match[1]));
  }
  return pids;
}

/** Linux: /proc/<pid>/environ of each process the user may read. */
async function markedFromProc(marker: string): Promise<ProcessInfo[]> {
  const found: ProcessInfo[] = [];
  for (const p of await posixProcessTable.list()) {
    try {
      if (environHasMarker(await readFile(`/proc/${p.pid}/environ`, "latin1"), marker)) found.push(p);
    } catch (error) {
      // The process ended, or belongs to another user.
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES" && code !== "EPERM") throw error;
    }
  }
  return found;
}

/** macOS: `ps -E` appends the environment of each process the user may read. */
async function markedFromPs(marker: string): Promise<ProcessInfo[]> {
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      "ps",
      ["-A", "-E", "-ww", "-o", "pid=,command="],
      { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, timeout: 10_000, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
  const pids = new Set(pidsWithMarker(output, marker));
  return (await posixProcessTable.list()).filter((p) => pids.has(p.pid));
}

export const posixOrphanTable: OrphanTable = {
  ...posixProcessTable,
  hidesEnvironment: process.platform === "darwin",
  marked: (marker) => (process.platform === "linux" ? markedFromProc(marker) : markedFromPs(marker)),
  signalPid,
};
