// Stops an agent CLI that shuts down cleanly on SIGINT, and everything it started.
//
// The runner's stop is SIGTERM to the child's process group. Codex CLI starts each sandboxed
// command in a group of its own and, on SIGTERM, exits and leaves that command running. On
// SIGINT it stops its commands first. So the stop is: read the tree while it is still whole,
// send SIGINT to the CLI, wait for the tree to end, then SIGKILL each process of that tree that
// is still there. The tree is found by parent id, never by name, and a process counts only while
// its pid and start time are those of the snapshot, so a pid reused meanwhile is left alone.
import { errnoCode } from "../errno/index.js";
import { sleep, systemClock, type Clock } from "../clock/index.js";
import { descendants, identity, type ProcessTable } from "./leftover.js";

export type InterruptSignal = "SIGINT" | "SIGKILL";

export interface InterruptOptions {
  readonly table: ProcessTable;
  readonly clock?: Clock;
  /** How long the tree has to end after SIGINT. Default: 3 s. */
  readonly graceMs?: number;
  /** How often the tree is read while waiting. Default: 100 ms. */
  readonly pollMs?: number;
  /** Signals one process, never a group. Default: `process.kill`. Must not throw for a process that is gone. */
  readonly signalPid?: (pid: number, signal: InterruptSignal) => void;
  /** This process; never signalled. */
  readonly selfPid?: number;
}

export type InterruptOutcome =
  | { readonly kind: "gone" }
  /** `forced`: the pids that needed SIGKILL. */
  | { readonly kind: "stopped"; readonly forced: readonly number[] };

/** Signals one process. A process that is gone (ESRCH) or not ours (EPERM, a zombie group on macOS) is not an error. */
export function signalPid(pid: number, signal: InterruptSignal): void {
  // 0 and 1 would signal our own group or init.
  if (!Number.isInteger(pid) || pid <= 1) throw new RangeError(`not a child pid: ${pid}`);
  try {
    process.kill(pid, signal);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

export async function interruptTree(rootPid: number, options: InterruptOptions): Promise<InterruptOutcome> {
  const clock = options.clock ?? systemClock;
  const send = options.signalPid ?? signalPid;
  const selfPid = options.selfPid ?? process.pid;
  const graceMs = options.graceMs ?? 3_000;
  const pollMs = options.pollMs ?? 100;
  if (!Number.isInteger(rootPid) || rootPid <= 1 || rootPid === selfPid) throw new RangeError(`not a child pid: ${rootPid}`);

  const snapshot = await options.table.list();
  const root = snapshot.find((p) => p.pid === rootPid);
  if (root === undefined) return { kind: "gone" };
  const tree = descendants(snapshot, root).filter((p) => p.pid !== selfPid);
  const members = new Set(tree.map(identity));
  // A process table that cannot be read leaves the tree as it was: it gets SIGKILL at the end of the grace time.
  const remaining = async () => (await options.table.list().then((all) => all.filter((p) => members.has(identity(p))), () => tree));

  send(rootPid, "SIGINT");
  const deadline = clock.now() + graceMs;
  let left = await remaining();
  while (left.length > 0 && clock.now() < deadline) {
    await sleep(clock, pollMs);
    left = await remaining();
  }
  for (const survivor of left) send(survivor.pid, "SIGKILL");
  return { kind: "stopped", forced: left.map((p) => p.pid) };
}
