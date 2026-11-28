import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { interruptTree } from "./interrupt.js";
import { posixProcessTable } from "./leftover.js";

const spawned: ChildProcess[] = [];
const pids: number[] = [];
afterEach(() => {
  // Anything a test left running is one of its own pids.
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  spawned.length = 0;
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean, ms = 5_000) => {
  for (const start = Date.now(); !check() && Date.now() - start < ms; ) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
};

/** A stand-in CLI: starts a command in its own group (as Codex CLI does for a sandboxed command) and prints its pid. */
function standIn(onInterrupt: "exit-and-leave-command" | "ignore"): Promise<{ root: ChildProcess; command: number }> {
  const script = `
    const { spawn } = require("node:child_process");
    const command = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    process.stdout.write(command.pid + "\\n");
    process.on("SIGINT", () => { ${onInterrupt === "exit-and-leave-command" ? "process.exit(0)" : ""} });
    setInterval(() => {}, 1000);
  `;
  const root = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  spawned.push(root);
  if (root.pid !== undefined) pids.push(root.pid);
  return new Promise((resolve) => {
    root.stdout.once("data", (chunk: Buffer) => {
      const command = Number(chunk.toString().trim());
      pids.push(command);
      resolve({ root, command });
    });
  });
}

describe("interruptTree against real processes", () => {
  it("ends a CLI that exits on SIGINT and the command it left in a group of its own", async () => {
    const { root, command } = await standIn("exit-and-leave-command");
    const exited = new Promise<void>((resolve) => root.once("exit", () => resolve()));
    const outcome = await interruptTree(root.pid ?? 0, { table: posixProcessTable, graceMs: 400, pollMs: 20 });
    await exited;
    expect(outcome.kind).toBe("stopped");
    expect(await until(() => !alive(command))).toBe(true);
  });

  it("kills a CLI that ignores SIGINT, and its command, after the grace time", async () => {
    const { root, command } = await standIn("ignore");
    const exited = new Promise<void>((resolve) => root.once("exit", () => resolve()));
    const outcome = await interruptTree(root.pid ?? 0, { table: posixProcessTable, graceMs: 300, pollMs: 20 });
    await exited;
    expect(outcome).toMatchObject({ kind: "stopped", forced: expect.arrayContaining([root.pid, command]) });
    expect(await until(() => !alive(command))).toBe(true);
  });
});
