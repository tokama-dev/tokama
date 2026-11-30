// Kills an agent's process tree that outlived the engine (a crash or restart while a step ran).
//
// A recorded pid can belong to another process by now: after a reboot, or after the pid wrapped
// around. So the kill happens only when the boot time and the pid's start time both match the
// record. The tree is read once, while it is still whole, and every process group in it is
// signalled: agents such as Claude Code start each shell command in its own group, so signalling
// the root's group alone would leave those running, reparented to pid 1.
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { uptime } from "node:os";
import { sleep, systemClock, type Clock } from "../clock/index.js";
import { cutText } from "../text/cut.js";
import { posixTree } from "./posix.js";
import type { TreeSignal } from "./runner.js";

export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Start time, epoch ms, to the second. */
  readonly startedAt: number;
  /**
   * The program's file name only (`java`, never its folders, arguments or environment), as plain
   * text of at most `MAX_NAME_CHARS`. Absent when the table could not read it.
   */
  readonly name?: string;
}

export const MAX_NAME_CHARS = 32;

/** The OS-specific part: read the process table, the boot time, signal a group. One per OS. */
export interface ProcessTable {
  list(): Promise<ProcessInfo[]>;
  /** Epoch ms. */
  bootTime(): number;
  /** Never throws for a group that is already gone. */
  signalGroup(pgid: number, signal: TreeSignal): void;
}

export interface LeftoverRecord {
  readonly pid: number;
  /** When the process started, as recorded when it was spawned. */
  readonly startedAt: number;
  /** The boot time recorded when it was spawned. */
  readonly bootTime: number;
}

export type LeftoverOutcome =
  | { readonly kind: "killed"; readonly groups: readonly number[]; readonly forced: readonly number[] }
  | { readonly kind: "skipped"; readonly reason: "gone" | "rebooted" | "pid_reused" | "unsafe" };

export interface KillLeftoverOptions {
  readonly table: ProcessTable;
  readonly clock?: Clock;
  /** Time between SIGTERM and SIGKILL. */
  readonly graceMs?: number;
  /** This process; its own group is never signalled. */
  readonly selfPid?: number;
}

// ps reports start times to the second; the spawn is recorded within milliseconds of it.
const START_TOLERANCE_MS = 5_000;
// The boot time is derived from the wall clock and the uptime, so it drifts with clock changes.
const BOOT_TOLERANCE_MS = 60_000;

export async function killLeftoverTree(record: LeftoverRecord, options: KillLeftoverOptions): Promise<LeftoverOutcome> {
  const { table } = options;
  const clock = options.clock ?? systemClock;
  const selfPid = options.selfPid ?? process.pid;
  if (!Number.isInteger(record.pid) || record.pid <= 1 || record.pid === selfPid) return { kind: "skipped", reason: "unsafe" };
  if (Math.abs(table.bootTime() - record.bootTime) > BOOT_TOLERANCE_MS) return { kind: "skipped", reason: "rebooted" };

  const snapshot = await table.list();
  const root = snapshot.find((p) => p.pid === record.pid);
  if (root === undefined) return { kind: "skipped", reason: "gone" };
  if (Math.abs(root.startedAt - record.startedAt) > START_TOLERANCE_MS) return { kind: "skipped", reason: "pid_reused" };

  const tree = descendants(snapshot, root);
  if (tree.some((p) => p.pid === selfPid)) return { kind: "skipped", reason: "unsafe" };
  const selfGroup = snapshot.find((p) => p.pid === selfPid)?.pgid;
  const groups = [...new Set(tree.map((p) => p.pgid))].filter((pgid) => pgid > 1 && pgid !== selfGroup);
  const members = new Set(tree.map(identity));

  for (const pgid of groups) table.signalGroup(pgid, "SIGTERM");
  await sleep(clock, options.graceMs ?? 2_000);

  // Only groups that still hold a process of the tree (same pid and start time) get SIGKILL, so
  // a group id reused meanwhile is left alone.
  const after = await table.list();
  const forced = groups.filter((pgid) => after.some((p) => p.pgid === pgid && members.has(identity(p))));
  for (const pgid of forced) table.signalGroup(pgid, "SIGKILL");
  return { kind: "killed", groups, forced };
}

/** The root and every process below it by parent id, whatever group each is in. */
export function descendants(snapshot: readonly ProcessInfo[], root: ProcessInfo): ProcessInfo[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const p of snapshot) {
    if (p.pid === p.ppid) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const tree: ProcessInfo[] = [];
  const seen = new Set<number>();
  const queue = [root];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next.pid)) continue;
    seen.add(next.pid);
    tree.push(next);
    queue.push(...(children.get(next.pid) ?? []));
  }
  return tree;
}

/** One process, told apart from a later process that got the same pid. */
export const identity = (p: ProcessInfo) => `${p.pid}@${p.startedAt}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** `Mon Nov 23 08:16:27 2026`: ps's lstart in the C locale. */
export const LSTART = "[A-Z][a-z]{2}\\s+[A-Z][a-z]{2}\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}\\s+\\d{4}";
const LSTART_PARTS = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;
// `  350     1   350 Mon Nov 23 08:16:27 2026 java`: pid, ppid, pgid, lstart, then the program (the rest of the line, spaces allowed).
const PS_LINE = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(${LSTART})(?:\\s+(.*?))?\\s*$`);

// eslint-disable-next-line no-control-regex
const NON_PRINTABLE = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;

/** The program's file name from what `ps -o comm=` prints: macOS prints a path, Linux the bare name. Undefined when nothing printable is left. */
export function programName(comm: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (comm === undefined) return undefined;
  // macOS prints the path as the process was started (`/usr/bin/java`, `./esbuild`); Linux prints the bare name, which may hold a "/" (`kworker/0:1`).
  const base = platform === "darwin" || comm.startsWith("/") ? comm.slice(comm.lastIndexOf("/") + 1) : comm;
  const clean = cutText(base.replace(NON_PRINTABLE, "").trim(), MAX_NAME_CHARS);
  return clean === "" ? undefined : clean;
}

/** What the Linux name read needs from /proc: the target of a link and the content of a file. Fake in tests. */
export interface ProcFiles {
  readlink(path: string): Promise<string>;
  readFile(path: string): Promise<string>;
}

const realProc: ProcFiles = { readlink, readFile: (path) => readFile(path, "utf8") };

/** The text after the last "/" of a path (absolute or relative), cleaned like any program name. */
const fileName = (path: string) => programName(path.slice(path.lastIndexOf("/") + 1), "linux");

/**
 * The program name of a Linux process. `comm` is the name of the main thread, which a runtime can
 * change (recent Node shows `node-MainThread`), so the executable's file name comes first: the
 * /proc/<pid>/exe link, then the first word of /proc/<pid>/cmdline (readable when the link is
 * not, as for another user's process). `comm` stays the fallback, as for a kernel thread.
 */
export async function linuxProgramName(pid: number, comm: string | undefined, proc: ProcFiles = realProc): Promise<string | undefined> {
  const fromExe = await proc.readlink(`/proc/${pid}/exe`).then(
    (target) => fileName(target.replace(/ \(deleted\)$/, "")),
    () => undefined,
  );
  if (fromExe !== undefined) return fromExe;
  const fromCmdline = await proc.readFile(`/proc/${pid}/cmdline`).then(
    // Arguments are NUL-separated; a process that rewrote its title (`postgres: user db idle`) has no NUL.
    (text) => fileName(text.includes("\0") ? text.slice(0, text.indexOf("\0")) : text.split(" ")[0] ?? ""),
    () => undefined,
  );
  return fromCmdline ?? programName(comm, "linux");
}

/** Epoch ms of a ps lstart printed with `TZ=UTC LC_ALL=C`; undefined when it is not one. */
export function parseLstart(text: string): number | undefined {
  const match = LSTART_PARTS.exec(text.trim());
  if (match === null) return undefined;
  const [, month, day, hours, minutes, seconds, year] = match;
  const monthIndex = MONTHS.indexOf(month ?? "");
  if (monthIndex < 0) return undefined;
  return Date.UTC(Number(year), monthIndex, Number(day), Number(hours), Number(minutes), Number(seconds));
}

/** Parses `ps -A -o pid= -o ppid= -o pgid= -o lstart= -o comm=` output, run with `TZ=UTC LC_ALL=C`. */
export function parsePsOutput(output: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of output.split("\n")) {
    const match = PS_LINE.exec(line);
    if (match === null) continue;
    const [, pid, ppid, pgid, lstart, comm] = match;
    const startedAt = parseLstart(lstart ?? "");
    if (startedAt === undefined) continue;
    const name = programName(comm);
    processes.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startedAt, ...(name !== undefined && { name }) });
  }
  return processes;
}

/** The processes with the name that `linuxProgramName` finds in place of the thread name `ps` printed. */
async function withExecutableNames(processes: ProcessInfo[]): Promise<ProcessInfo[]> {
  return Promise.all(
    processes.map(async ({ name: comm, ...rest }) => {
      const name = await linuxProgramName(rest.pid, comm);
      return { ...rest, ...(name !== undefined && { name }) };
    }),
  );
}

/** macOS and Linux. */
export const posixProcessTable: ProcessTable = {
  list() {
    return new Promise<ProcessInfo[]>((resolve, reject) => {
      execFile(
        "ps",
        ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart=", "-o", "comm="],
        { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(parsePsOutput(stdout))),
      );
    }).then((processes) => (process.platform === "linux" ? withExecutableNames(processes) : processes));
  },
  bootTime: () => Date.now() - Math.round(uptime() * 1000),
  signalGroup: (pgid, signal) => posixTree.signalTree(pgid, signal),
};
