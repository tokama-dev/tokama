import { describe, expect, it } from "vitest";
import { interruptTree, type InterruptSignal } from "./interrupt.js";
import type { ProcessInfo, ProcessTable } from "./leftover.js";

const START = Date.UTC(2026, 10, 24, 10, 0, 0);
const proc = (pid: number, ppid: number, pgid: number, startedAt = START): ProcessInfo => ({ pid, ppid, pgid, startedAt });

// The engine (900), an unrelated process (50), the CLI (100) with a helper in its group (101), and a
// sandboxed command in a group of its own (110) with a child (111).
const world = () => [proc(900, 1, 900), proc(50, 1, 50), proc(100, 900, 100), proc(101, 100, 100), proc(110, 100, 110), proc(111, 110, 110)];

/** A process table in memory. `onSignal` decides which processes a signal ends. */
function fakeWorld(processes: ProcessInfo[], onSignal: (pid: number, signal: InterruptSignal, live: ProcessInfo[]) => ProcessInfo[]) {
  let live = [...processes];
  const signals: Array<[number, InterruptSignal]> = [];
  const table: ProcessTable = { list: async () => [...live], bootTime: () => 0, signalGroup: () => undefined };
  return {
    table,
    signals,
    alive: () => live.map((p) => p.pid),
    signalPid: (pid: number, signal: InterruptSignal) => {
      signals.push([pid, signal]);
      live = onSignal(pid, signal, live);
    },
    replace: (next: ProcessInfo[]) => void (live = next),
  };
}

const options = { graceMs: 40, pollMs: 5, selfPid: 900 };

describe("interruptTree", () => {
  it("sends SIGINT to the root only, and sends nothing more when the tree ends by itself", async () => {
    const w = fakeWorld(world(), (pid, _signal, live) => (pid === 100 ? live.filter((p) => ![100, 101, 110, 111].includes(p.pid)) : live));
    expect(await interruptTree(100, { ...options, table: w.table, signalPid: w.signalPid })).toEqual({ kind: "stopped", forced: [] });
    expect(w.signals).toEqual([[100, "SIGINT"]]);
    expect(w.alive()).toEqual([900, 50]);
  });

  it("kills with SIGKILL each process of the tree that is still there after the grace time, and nothing else", async () => {
    // The CLI exits on SIGINT but leaves the command in its own group, as Codex CLI does on SIGTERM.
    const w = fakeWorld(world(), (pid, signal, live) => {
      if (signal === "SIGINT") return live.filter((p) => p.pid !== 100 && p.pid !== 101);
      return live.filter((p) => p.pid !== pid);
    });
    const outcome = await interruptTree(100, { ...options, table: w.table, signalPid: w.signalPid });
    expect(outcome).toEqual({ kind: "stopped", forced: [110, 111] });
    expect(w.signals).toEqual([[100, "SIGINT"], [110, "SIGKILL"], [111, "SIGKILL"]]);
    expect(w.alive()).toEqual([900, 50]);
  });

  it("leaves alone a process that took the pid of one in the tree meanwhile", async () => {
    const w = fakeWorld(world(), (pid, signal, live) => {
      if (signal === "SIGINT") return [...live.filter((p) => p.pid !== 110 && p.pid !== 111 && p.pid !== 100 && p.pid !== 101), proc(111, 1, 111, START + 5_000)];
      return live.filter((p) => p.pid !== pid);
    });
    const outcome = await interruptTree(100, { ...options, table: w.table, signalPid: w.signalPid });
    expect(outcome).toEqual({ kind: "stopped", forced: [] });
    expect(w.signals).toEqual([[100, "SIGINT"]]);
  });

  it("kills the tree at the end of the grace time when the process table can no longer be read", async () => {
    const w = fakeWorld(world(), (pid, signal, live) => (signal === "SIGKILL" ? live.filter((p) => p.pid !== pid) : live));
    let reads = 0;
    const table: ProcessTable = { ...w.table, list: async () => (++reads === 1 ? w.table.list() : Promise.reject(new Error("ps failed"))) };
    const outcome = await interruptTree(100, { ...options, table, signalPid: w.signalPid });
    expect(outcome).toEqual({ kind: "stopped", forced: [100, 101, 110, 111] });
    expect(w.signals).toEqual([[100, "SIGINT"], [100, "SIGKILL"], [101, "SIGKILL"], [110, "SIGKILL"], [111, "SIGKILL"]]);
  });

  it("does nothing for a root that is gone", async () => {
    const w = fakeWorld([proc(900, 1, 900)], (_pid, _signal, live) => live);
    expect(await interruptTree(100, { ...options, table: w.table, signalPid: w.signalPid })).toEqual({ kind: "gone" });
    expect(w.signals).toEqual([]);
  });

  it("refuses a pid that is no child: 0, 1, a negative or fractional one, and this process", async () => {
    const w = fakeWorld(world(), (_pid, _signal, live) => live);
    for (const pid of [0, 1, -5, 1.5, 900]) await expect(interruptTree(pid, { ...options, table: w.table, signalPid: w.signalPid })).rejects.toThrow(RangeError);
    expect(w.signals).toEqual([]);
  });
});
