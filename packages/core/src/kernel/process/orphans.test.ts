import { describe, expect, it } from "vitest";
import { manualClock } from "../clock/index.js";
import type { ProcessInfo } from "./leftover.js";
import { environHasMarker, pidsWithMarker, sweepMarked, watchTree, type OrphanTable } from "./orphans.js";
import type { TreeSignal } from "./runner.js";

const START = Date.UTC(2026, 10, 24, 10, 0, 0);
const MARKER = "0123456789abcdef0123456789abcdef";
const proc = (pid: number, ppid = 1, startedAt = START): ProcessInfo => ({ pid, ppid, pgid: pid, startedAt });

/** A process table in memory. `marked` names the pids that carry the marker; a signalled process dies unless `immune` holds it for that signal. */
function fakeTable(processes: ProcessInfo[], marked: number[], immune: Record<number, TreeSignal[]> = {}) {
  let live = [...processes];
  const signals: Array<[number, TreeSignal]> = [];
  const table: OrphanTable = {
    hidesEnvironment: false,
    list: async () => [...live],
    bootTime: () => 0,
    signalGroup: () => {
      throw new Error("a sweep signals single processes, never groups");
    },
    marked: async () => live.filter((p) => marked.includes(p.pid)),
    signalPid(pid, signal) {
      signals.push([pid, signal]);
      if (!immune[pid]?.includes(signal)) live = live.filter((p) => p.pid !== pid);
    },
  };
  return { table, signals };
}

/** Runs the sweep while the manual clock moves in steps, as the real one does. */
async function sweep(table: OrphanTable, options: { seen?: Set<string>; graceMs?: number; deadlineMs?: number } = {}) {
  const clock = manualClock(START);
  const done = sweepMarked(MARKER, { table, clock, pollMs: 100, selfPid: 900, ...options });
  let settled = false;
  void done.then(() => (settled = true));
  for (let step = 0; step < 100 && !settled; step++) {
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(100);
  }
  return done;
}

describe("sweepMarked", () => {
  it("does nothing when no process carries the marker", async () => {
    const { table, signals } = fakeTable([proc(50), proc(60)], []);
    expect(await sweep(table)).toEqual({ stopped: 0, stoppedNames: [], left: [] });
    expect(signals).toEqual([]);
  });

  it("sends SIGTERM to a marked process and leaves the others alone", async () => {
    const { table, signals } = fakeTable([proc(50), proc(60)], [60]);
    expect(await sweep(table)).toEqual({ stopped: 1, stoppedNames: [], left: [] });
    expect(signals).toEqual([[60, "SIGTERM"]]);
  });

  it("sends SIGKILL after the grace time to a process that ignores SIGTERM", async () => {
    const { table, signals } = fakeTable([proc(60)], [60], { 60: ["SIGTERM"] });
    expect(await sweep(table, { graceMs: 500 })).toEqual({ stopped: 1, stoppedNames: [], left: [] });
    expect(signals[0]).toEqual([60, "SIGTERM"]);
    expect(signals.at(-1)).toEqual([60, "SIGKILL"]);
    // SIGTERM once, not on every read.
    expect(signals.filter(([, signal]) => signal === "SIGTERM")).toHaveLength(1);
  });

  it("names the stopped processes: each name once, in the order found, none for a process whose name could not be read", async () => {
    const named = (pid: number, name?: string): ProcessInfo => ({ ...proc(pid), ...(name !== undefined && { name }) });
    const { table } = fakeTable([named(60, "java"), named(61), named(62, "node"), named(63, "java")], [60, 61, 62, 63]);
    expect(await sweep(table)).toEqual({ stopped: 4, stoppedNames: ["java", "node"], left: [] });
  });

  it("names at most five, and none of a process that is still running", async () => {
    const named = (pid: number, name: string): ProcessInfo => ({ ...proc(pid), name });
    const six = ["a", "b", "c", "d", "e", "f"].map((name, at) => named(60 + at, name));
    const { table } = fakeTable(six, six.map((p) => p.pid));
    expect((await sweep(table)).stoppedNames).toEqual(["a", "b", "c", "d", "e"]);
    const stuck = fakeTable([named(60, "node"), named(61, "java")], [60, 61], { 61: ["SIGTERM", "SIGKILL"] });
    expect(await sweep(stuck.table, { graceMs: 500, deadlineMs: 1_500 })).toEqual({ stopped: 1, stoppedNames: ["node"], left: [61] });
  });

  it("reports a process that survives both signals once the deadline passes", async () => {
    const { table } = fakeTable([proc(60), proc(61)], [60, 61], { 61: ["SIGTERM", "SIGKILL"] });
    expect(await sweep(table, { graceMs: 500, deadlineMs: 1_500 })).toEqual({ stopped: 1, stoppedNames: [], left: [61] });
  });

  it("stops a process that a stopped one started meanwhile", async () => {
    const { table } = fakeTable([proc(60)], [60]);
    const original = table.signalPid;
    const born = proc(70);
    let live = true;
    // The first SIGTERM makes the process start a replacement that carries the marker too.
    const spawning: OrphanTable = {
      ...table,
      marked: async (marker) => [...(await table.marked(marker)), ...(live ? [] : [born])],
      signalPid(pid, signal) {
        original(pid, signal);
        if (pid === 60) live = false;
        if (pid === 70) live = true;
      },
    };
    const result = await sweep(spawning);
    expect(result.left).toEqual([]);
  });

  it("counts a process seen under the call by pid and start time, and leaves a reused pid alone", async () => {
    const seen = new Set([`60@${START}`, `70@${START}`]);
    // 60 is the process that was seen; 70's pid was reused later, so its start time differs.
    const { table, signals } = fakeTable([proc(60), proc(70, 1, START + 60_000)], []);
    expect(await sweep(table, { seen })).toEqual({ stopped: 1, stoppedNames: [], left: [] });
    expect(signals).toEqual([[60, "SIGTERM"]]);
  });

  it("reads again once when the table fails to read, and goes on", async () => {
    const { table, signals } = fakeTable([proc(60)], [60]);
    let failures = 1;
    const flaky: OrphanTable = {
      ...table,
      marked: async (marker) => {
        if (failures-- > 0) throw new Error("ps: fork failed");
        return table.marked(marker);
      },
    };
    expect(await sweep(flaky)).toEqual({ stopped: 1, stoppedNames: [], left: [] });
    expect(signals).toEqual([[60, "SIGTERM"]]);
  });

  it("reports the sweep as unread, not clean, when the table cannot be read twice", async () => {
    const { table, signals } = fakeTable([proc(60)], [60]);
    const broken: OrphanTable = { ...table, marked: async () => Promise.reject(new Error("ps: fork failed")) };
    expect(await sweep(broken)).toEqual({ stopped: 0, stoppedNames: [], left: [], unread: "ps: fork failed" });
    expect(signals).toEqual([]);
  });

  it("keeps what it knew when the table fails after the first signals", async () => {
    const { table } = fakeTable([proc(60)], [60], { 60: ["SIGTERM", "SIGKILL"] });
    let reads = 0;
    const dying: OrphanTable = {
      ...table,
      marked: async (marker) => {
        if (reads++ >= 1) throw new Error("ps: timed out");
        return table.marked(marker);
      },
    };
    expect(await sweep(dying)).toEqual({ stopped: 0, stoppedNames: [], left: [60], unread: "ps: timed out" });
  });

  it("never signals init, itself or a pid below 2", async () => {
    const { table, signals } = fakeTable([proc(1, 0), proc(900), proc(60)], [1, 900, 60]);
    expect(await sweep(table)).toEqual({ stopped: 1, stoppedNames: [], left: [] });
    expect(signals).toEqual([[60, "SIGTERM"]]);
  });
});

describe("watchTree", () => {
  it("remembers a descendant after it was reparented to init", async () => {
    const clock = manualClock(START);
    let snapshot = [proc(100), proc(101, 100), proc(102, 101)];
    const table = { list: async () => snapshot } as unknown as OrphanTable;
    const watch = watchTree(table, 100, clock, 500);
    await new Promise((resolve) => setImmediate(resolve));
    // The command's own shell is gone and 102 has been adopted by init.
    snapshot = [proc(102, 1)];
    clock.advance(500);
    await new Promise((resolve) => setImmediate(resolve));
    expect([...watch.stop()].sort()).toEqual([`101@${START}`, `102@${START}`]);
  });

  it("ignores a process that took the root's pid after the root exited", async () => {
    const clock = manualClock(START);
    let snapshot = [proc(100), proc(101, 100)];
    const table = { list: async () => snapshot } as unknown as OrphanTable;
    const watch = watchTree(table, 100, clock, 500);
    await new Promise((resolve) => setImmediate(resolve));
    // The root is gone; a stranger got pid 100 a minute later, with a child.
    snapshot = [proc(100, 1, START + 60_000), proc(555, 100, START + 60_000)];
    clock.advance(500);
    await new Promise((resolve) => setImmediate(resolve));
    expect([...watch.stop()]).toEqual([`101@${START}`]);
  });

  it("stops reading after stop", async () => {
    const clock = manualClock(START);
    let reads = 0;
    const table = { list: async () => (reads++, [proc(100)]) } as unknown as OrphanTable;
    const watch = watchTree(table, 100, clock, 500);
    await new Promise((resolve) => setImmediate(resolve));
    watch.stop();
    clock.advance(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
  });
});

describe("marker matching", () => {
  it("environHasMarker matches the exact entry only", () => {
    expect(environHasMarker(`A=1\0TOKAMA_RUN_ID=${MARKER}\0B=2\0`, MARKER)).toBe(true);
    expect(environHasMarker(`TOKAMA_RUN_ID=${MARKER}0\0`, MARKER)).toBe(false);
    expect(environHasMarker(`XTOKAMA_RUN_ID=${MARKER}\0`, MARKER)).toBe(false);
    expect(environHasMarker("", MARKER)).toBe(false);
  });

  it("pidsWithMarker reads the pids of the ps lines whose environment has the entry", () => {
    const output = [
      `  101 /usr/bin/node server.js PATH=/usr/bin TOKAMA_RUN_ID=${MARKER} HOME=/Users/x`,
      `  102 /usr/bin/node other.js TOKAMA_RUN_ID=${MARKER}`,
      `  103 /usr/bin/node other.js TOKAMA_RUN_ID=${MARKER}0 HOME=/Users/x`,
      `  104 /usr/bin/node other.js XTOKAMA_RUN_ID=${MARKER}`,
      `  105 /usr/bin/node other.js PATH=/usr/bin`,
    ].join("\n");
    expect(pidsWithMarker(output, MARKER)).toEqual([101, 102]);
  });
});
