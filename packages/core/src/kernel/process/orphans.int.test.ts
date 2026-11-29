import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { posixOrphanTable, RUN_ID_VARIABLE } from "./orphans.js";
import { createProcessRunner, type RunFinished, type RunResult } from "./runner.js";

// Real processes: a child that leaves its process group (a detached spawn, the same thing as
// setsid or a double fork) is not reached by the group kill. Fixtures are Node scripts, so they
// behave the same on macOS and Linux. Each fixture ends itself after 20 s and every pid a test
// learns is killed in afterEach, so a failing test leaves nothing behind.

const SLOW = { timeout: 30_000 };
const node = (script: string, ...args: string[]): [string, ...string[]] => [process.execPath, "-e", script, ...args];

const tracked: number[] = [];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-orphans-"));
});
afterEach(() => {
  for (const pid of tracked.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid now belongs to another user's process, so ours is gone.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH" && code !== "EPERM";
  }
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function finished(result: RunResult): RunFinished {
  if (result.kind !== "finished") throw new Error(`expected a finished run, got ${JSON.stringify(result)}`);
  return result;
}

/** What the "agent command" does to the worktree later: appends a byte to `file` every 50 ms. */
const WRITER = `const fs = require("fs"); setInterval(() => fs.appendFileSync(process.argv[1], "x"), 50); setTimeout(() => process.exit(), 20000);`;
/** The same as a shell loop: /bin/sh is a program whose environment macOS does not show. */
const SHELL_WRITER = `while :; do echo x >> "$1"; sleep 0.05; done`;

/**
 * The agent command: starts `program` as a detached child (its own session and group), waits
 * until the child has written, prints the child's pid and leaves it running. `lingerMs` keeps the
 * command alive after that, so the process table shows the child under it.
 */
function commandThatLeaves(program: "node" | "sh", file: string, options: { lingerMs?: number; env?: "none" } = {}): [string, ...string[]] {
  const spawnArgs = program === "node" ? `[process.execPath, ["-e", ${JSON.stringify(WRITER)}, file]]` : `["/bin/sh", ["-c", ${JSON.stringify(SHELL_WRITER)}, "sh", file]]`;
  return node(`
    const { spawn } = require("child_process");
    const fs = require("fs");
    const file = process.argv[1];
    const [program, args] = ${spawnArgs};
    const child = spawn(program, args, { detached: true, stdio: "ignore"${options.env === "none" ? `, env: { PATH: process.env.PATH }` : ""} });
    child.unref();
    const timer = setInterval(() => {
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) return;
      clearInterval(timer);
      console.log(child.pid);
      setTimeout(() => process.exit(0), ${options.lingerMs ?? 0});
    }, 10);
  `, file);
}

/** Runs the command and returns the grandchild's pid with the result. */
async function runLeaving(command: [string, ...string[]], file: string, extra: { runner?: ReturnType<typeof createProcessRunner>; signal?: AbortSignal } = {}) {
  const lines: string[] = [];
  const result = finished(
    await (extra.runner ?? createProcessRunner({ killGraceMs: 200, watchMs: 50 })).run({
      command: { argv: command },
      cwd: dir,
      sweepOrphans: true,
      stdout: { onLine: (line) => lines.push(line) },
      ...(extra.signal !== undefined && { signal: extra.signal }),
    }),
  );
  const grandchild = Number(lines[0]);
  if (Number.isInteger(grandchild)) tracked.push(grandchild);
  return { result, grandchild };
}

async function expectStopped(file: string, grandchild: number) {
  await waitFor(() => !isAlive(grandchild), `pid ${grandchild} to exit`);
  const size = statSync(file).size;
  await sleep(300);
  // The command would append to the worktree later; it does not.
  expect(statSync(file).size).toBe(size);
}

describe("process runner: sweepOrphans", SLOW, () => {
  it("stops a detached child of the command: it is gone and writes no more", async () => {
    const file = join(dir, "grew.txt");
    const { result, grandchild } = await runLeaving(commandThatLeaves("node", file), file);
    expect(Number.isInteger(grandchild)).toBe(true);
    expect(result.orphans).toMatchObject({ left: [] });
    expect(result.orphans!.stopped).toBeGreaterThanOrEqual(1);
    // The program's own file name, read from the real process table on this OS.
    expect(result.orphans!.stoppedNames).toContain("node");
    await expectStopped(file, grandchild);
  });

  it("stops a detached /bin/sh loop that the environment cannot show on macOS, seen under its parent while the call ran", async () => {
    // The parent stays for 500 ms, longer than the 50 ms between two reads of the process tree.
    const file = join(dir, "grew.txt");
    const { result, grandchild } = await runLeaving(commandThatLeaves("sh", file, { lingerMs: 500 }), file);
    expect(result.orphans).toMatchObject({ left: [] });
    expect(result.orphans!.stopped).toBeGreaterThanOrEqual(1);
    await expectStopped(file, grandchild);
  });

  it("stops the detached child when the call is aborted", async () => {
    const file = join(dir, "grew.txt");
    const controller = new AbortController();
    const running = runLeaving(
      node(`
        const { spawn } = require("child_process");
        const child = spawn(process.execPath, ["-e", ${JSON.stringify(WRITER)}, process.argv[1]], { detached: true, stdio: "ignore" });
        child.unref();
        console.log(child.pid);
        setTimeout(() => {}, 20000);
      `, file),
      file,
      { runner: createProcessRunner({ killGraceMs: 200, watchMs: 50 }), signal: controller.signal },
    );
    await waitFor(() => {
      try {
        return statSync(file).size > 0;
      } catch {
        return false;
      }
    }, "the child to write");
    controller.abort();
    const { result, grandchild } = await running;
    expect(result.aborted).toBe(true);
    expect(result.orphans).toMatchObject({ left: [] });
    await expectStopped(file, grandchild);
  });

  it("reports a process that survives the sweep, and the run still resolves", async () => {
    const file = join(dir, "grew.txt");
    // A table whose signals do nothing: the leftover cannot be stopped.
    const runner = createProcessRunner({ killGraceMs: 100, watchMs: 50, orphans: { ...posixOrphanTable, signalPid: () => {} } });
    const { result, grandchild } = await runLeaving(commandThatLeaves("node", file), file, { runner });
    expect(result.orphans).toEqual({ stopped: 0, stoppedNames: [], left: [grandchild] });
    expect(isAlive(grandchild)).toBe(true);
  });

  it("leaves a child that removed the variable alone (the stated limit)", async () => {
    const file = join(dir, "grew.txt");
    // The tree is read once, at the start, so the child that started later is not known by parentage either.
    const runner = createProcessRunner({ killGraceMs: 200, watchMs: 60_000 });
    const { result, grandchild } = await runLeaving(commandThatLeaves("node", file, { env: "none" }), file, { runner });
    expect(result.orphans).toEqual({ stopped: 0, stoppedNames: [], left: [] });
    expect(isAlive(grandchild)).toBe(true);
  });

  it("gives the call a marker the caller cannot replace, and a call without a sweep none", async () => {
    const printMarker = node(`console.log(process.env.${RUN_ID_VARIABLE} ?? "none")`);
    const lines: string[] = [];
    const onLine = (line: string) => lines.push(line);
    const runner = createProcessRunner();
    const swept = finished(await runner.run({ command: { argv: printMarker }, cwd: dir, env: { [RUN_ID_VARIABLE]: "mine" }, sweepOrphans: true, stdout: { onLine } }));
    const plain = finished(await runner.run({ command: { argv: printMarker }, cwd: dir, stdout: { onLine } }));
    expect(lines[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(lines[1]).toBe("none");
    expect(swept.orphans).toEqual({ stopped: 0, stoppedNames: [], left: [] });
    expect(plain).not.toHaveProperty("orphans");
  });

  it("does not touch a normal run: output, exit code and an empty sweep", async () => {
    const lines: string[] = [];
    const result = finished(
      await createProcessRunner().run({
        command: { argv: node(`console.log("hello"); process.exit(3)`) },
        cwd: dir,
        sweepOrphans: true,
        stdout: { onLine: (line) => lines.push(line) },
      }),
    );
    expect(lines).toEqual(["hello"]);
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, aborted: false, orphans: { stopped: 0, stoppedNames: [], left: [] } });
  });

  it("still sweeps when a callback fails and the run rejects", async () => {
    const file = join(dir, "grew.txt");
    let pid = 0;
    await expect(
      createProcessRunner({ killGraceMs: 200, watchMs: 50 }).run({
        command: { argv: commandThatLeaves("node", file) },
        cwd: dir,
        sweepOrphans: true,
        stdout: {
          onLine: (line) => {
            pid = Number(line);
            tracked.push(pid);
            throw new Error("callback failed");
          },
        },
      }),
    ).rejects.toThrow("callback failed");
    await expectStopped(file, pid);
  });
});
