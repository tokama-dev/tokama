import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { posixTree } from "./posix.js";
import { manualClock, type Clock } from "../clock/index.js";
import { createProcessRunner, type ChildInput, type RunFinished, type RunResult } from "./runner.js";

// Process cases ported from ai-pipeline tests/test_claude_call.py (run_claude, run_claude_stream,
// env allowlist), plus the tree-kill cases the issue asks for. Fixtures are Node scripts run with
// `node -e`, so they behave the same on macOS and Linux. Every fixture ends itself after 20 s and
// every pid a test learns is killed in afterEach, so a failing test leaves nothing behind.

// Process tests get 20 s each: CI machines start Node slowly under load.
const SLOW = { timeout: 20_000 };
const LIFETIME = "setTimeout(() => {}, 20000);";
const node = (script: string): [string, ...string[]] => [process.execPath, "-e", script];

const tracked: number[] = [];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-process-"));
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

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Gone, not merely signalled: a zombie still answers kill(pid, 0) until it is reaped. */
const waitGone = (pid: number) => waitFor(() => !isAlive(pid), `pid ${pid} to exit`);

/** The kernel's manual clock, plus the delays of the timers the runner set, so a test can wait for one. */
function testClock(startMs = 1_000) {
  const clock = manualClock(startMs);
  const delays: number[] = [];
  const setTimeout: Clock["setTimeout"] = (callback, ms) => {
    delays.push(ms);
    return clock.setTimeout(callback, ms);
  };
  return { clock: { ...clock, setTimeout }, advance: (ms: number) => clock.advance(ms), delays };
}

function finished(result: RunResult): RunFinished {
  if (result.kind !== "finished") throw new Error(`expected a finished run, got ${JSON.stringify(result)}`);
  return result;
}

/** Collects lines and resolves `ready` on the first line that starts with `prefix`. */
function lineWaiter(prefix: string) {
  const lines: string[] = [];
  let resolveReady!: (line: string) => void;
  const ready = new Promise<string>((resolve) => (resolveReady = resolve));
  return {
    lines,
    ready,
    onLine(line: string) {
      lines.push(line);
      if (line.startsWith(prefix)) resolveReady(line);
    },
  };
}

/** A child that starts a `sleep` grandchild, which stays in the child's process group, and prints both pids. */
const TREE = `
  const { spawn } = require("node:child_process");
  const grandchild = spawn("sleep", ["20"], { stdio: "ignore" });
  console.log("pids " + process.pid + " " + grandchild.pid);
  ${LIFETIME}`;

function pids(line: string): [number, number] {
  const [, child, grandchild] = line.split(" ").map(Number);
  if (child === undefined || grandchild === undefined) throw new Error(`bad pids line: ${line}`);
  tracked.push(child, grandchild);
  return [child, grandchild];
}

describe("process runner: exit and signals", SLOW, () => {
  it("reports the exit code", async () => {
    const result = finished(
      await createProcessRunner().run({ command: { argv: node("process.exit(3)") }, cwd: dir }),
    );
    expect(result).toMatchObject({ exitCode: 3, signal: null, timedOut: false, aborted: false });
    expect(result.pid).toBeGreaterThan(1);
  });

  it("reports the signal that ended the child", async () => {
    const result = finished(
      await createProcessRunner().run({ command: { argv: node("process.kill(process.pid, 'SIGKILL')") }, cwd: dir }),
    );
    expect(result).toMatchObject({ exitCode: null, signal: "SIGKILL", timedOut: false });
  });

  it("measures durations with the injected clock", async () => {
    const time = testClock();
    const result = finished(
      await createProcessRunner({ clock: time.clock }).run({
        command: { argv: node(`console.log("tick"); setTimeout(() => {}, 50);`) },
        cwd: dir,
        stdout: { onLine: () => time.advance(250) },
      }),
    );
    expect(result).toMatchObject({ startedAt: 1_000, endedAt: 1_250, durationMs: 250 });
  });

  it("returns spawn errors as values", async () => {
    const runner = createProcessRunner();
    expect(await runner.run({ command: { argv: ["tokama-no-such-command"] }, cwd: dir })).toMatchObject({
      kind: "not-started",
      reason: "spawn-error",
      code: "ENOENT",
    });
    expect(await runner.run({ command: { argv: node("") }, cwd: join(dir, "missing") })).toMatchObject({
      kind: "not-started",
      reason: "spawn-error",
    });
  });

  it("returns spawn errors that Node throws as values", async () => {
    const runner = createProcessRunner();
    const file = join(dir, "out.txt");
    writeFileSync(file, "");
    expect(await runner.run({ command: { argv: node("") }, cwd: file })).toMatchObject({
      kind: "not-started",
      reason: "spawn-error",
      code: "ENOTDIR",
    });
    // A single argument far above the OS limit (about 128 KiB on Linux, 1 MiB in total on macOS).
    expect(await runner.run({ command: { argv: [...node(""), "x".repeat(3_000_000)] }, cwd: dir })).toMatchObject({
      kind: "not-started",
      reason: "spawn-error",
      code: "E2BIG",
    });
  });

  it("rejects when an output file cannot be created", async () => {
    await expect(
      createProcessRunner().run({ command: { argv: node("") }, cwd: dir, stdout: { file: join(dir, "no", "x.txt") } }),
    ).rejects.toThrow(/ENOENT/);
  });
});

describe("process runner: command and environment", SLOW, () => {
  it("passes argv without a shell", async () => {
    const out = lineWaiter("");
    await createProcessRunner().run({
      command: { argv: [...node("console.log(process.argv[1])"), "$HOME; echo injected"] },
      cwd: dir,
      stdout: out,
    });
    expect(out.lines).toEqual(["$HOME; echo injected"]);
  });

  it("writes stdin to the child and closes it", async () => {
    const out = lineWaiter("");
    const script = 'let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => console.log(JSON.stringify(s)));';
    finished(await createProcessRunner().run({ command: { argv: node(script) }, cwd: dir, stdin: "a b\nc", stdout: out }));
    expect(out.lines).toEqual([JSON.stringify("a b\nc")]);
  });

  it("keeps the stdin open for a conversation: each answer can lead to the next write", async () => {
    const script = 'process.stdin.on("data", (c) => { for (const l of String(c).split("\\n").filter(Boolean)) console.log("echo:" + l); }); process.stdin.on("end", () => console.log("eof"));';
    const lines: string[] = [];
    const controller = new AbortController();
    let input: ChildInput | undefined;
    const result = await createProcessRunner().run({
      command: { argv: node(script) },
      cwd: dir,
      signal: controller.signal,
      interactive: (child) => {
        input = child;
        child.write("one\n");
      },
      stdout: {
        onLine: (line) => {
          lines.push(line);
          if (line === "echo:one") input?.write("two\n");
          if (line === "echo:two") input?.end();
        },
      },
    });
    finished(result);
    expect(lines).toEqual(["echo:one", "echo:two", "eof"]);
  });

  it("refuses stdin together with interactive, and starts nothing", async () => {
    const marker = join(dir, "started");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");`;
    await expect(createProcessRunner().run({ command: { argv: node(script) }, cwd: dir, stdin: "text", interactive: () => {} })).rejects.toThrow(/stdin and interactive/);
    expect(existsSync(marker)).toBe(false);
  });

  it("returns false from write once the stdin is closed", async () => {
    let input: ChildInput | undefined;
    await createProcessRunner().run({
      command: { argv: node("process.stdin.resume(); process.stdin.on('end', () => {});") },
      cwd: dir,
      interactive: (child) => {
        input = child;
        child.end();
      },
    });
    expect(input?.write("late\n")).toBe(false);
  });

  it("gives the child an empty stdin by default", async () => {
    const out = lineWaiter("");
    await createProcessRunner().run({
      command: { argv: node('process.stdin.on("data", () => {}); process.stdin.on("end", () => console.log("eof"));') },
      cwd: dir,
      stdout: out,
    });
    expect(out.lines).toEqual(["eof"]);
  });

  it("reports the child's pid at start, which leads the child's process group", async () => {
    const spawned: number[] = [];
    const out = lineWaiter("");
    const script = 'console.log(require("node:child_process").execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).toString().trim());';
    const result = finished(
      await createProcessRunner().run({ command: { argv: node(script) }, cwd: dir, stdout: out, onSpawn: (pid) => spawned.push(pid) }),
    );
    expect(spawned).toEqual([result.pid]);
    expect(out.lines).toEqual([String(result.pid)]);
  });

  it("stops the child and rejects when the spawn callback throws", async () => {
    let child = 0;
    const run = createProcessRunner().run({
      command: { argv: node(LIFETIME) },
      cwd: dir,
      onSpawn: (pid) => {
        child = pid;
        tracked.push(pid);
        throw new Error("callback bug");
      },
    });
    await expect(run).rejects.toThrow("callback bug");
    await waitGone(child);
  });

  it("reports the exit of a child that does not read its stdin", async () => {
    // 1 MiB fills the pipe, so the write fails with EPIPE once the child is gone.
    const result = finished(
      await createProcessRunner().run({ command: { argv: node("process.exit(5)") }, cwd: dir, stdin: "x".repeat(1 << 20) }),
    );
    expect(result.exitCode).toBe(5);
  });

  it("runs a shell only when asked, in the given cwd", async () => {
    const out = lineWaiter("");
    const result = finished(
      await createProcessRunner().run({ command: { shell: "echo a && pwd && exit 4" }, cwd: dir, stdout: out }),
    );
    expect(out.lines[0]).toBe("a");
    // macOS temp dirs sit behind the /var -> /private/var link.
    expect(out.lines[1]?.endsWith(dir.split("/").pop() ?? "")).toBe(true);
    expect(result.exitCode).toBe(4);
  });

  it("drops parent variables outside the allowlist and adds explicit ones", async () => {
    // Ported from test_env_is_allowlisted, end to end through a real child.
    const out = lineWaiter("");
    await createProcessRunner({
      parentEnv: {
        PATH: "/usr/bin:/bin:relative/bin",
        HOME: "/home/parent",
        LEAK_TOKEN: "secret",
        SSH_AUTH_SOCK: "/a",
        CLAUDECODE: "1",
        ANTHROPIC_API_KEY: "k",
      },
    }).run({
      command: { argv: node("console.log(JSON.stringify(process.env))") },
      cwd: dir,
      env: { HOME: "/home/override", EXTRA: "1" },
      stdout: out,
    });
    const env = JSON.parse(out.lines.join("")) as Record<string, string>;
    for (const name of ["LEAK_TOKEN", "SSH_AUTH_SOCK", "CLAUDECODE", "ANTHROPIC_API_KEY"]) {
      expect(env).not.toHaveProperty(name);
    }
    // Asserted per name, not as an exact set: macOS adds __CF_USER_TEXT_ENCODING to every process.
    expect(env).toMatchObject({ PATH: "/usr/bin:/bin", HOME: "/home/override", EXTRA: "1" });
  });
});

describe("process runner: output streaming", SLOW, () => {
  it("streams stdout and stderr lines to callbacks and files", async () => {
    const out = lineWaiter("");
    const err = lineWaiter("");
    const stdoutFile = join(dir, "out.txt");
    const stderrFile = join(dir, "err.txt");
    await createProcessRunner().run({
      command: {
        argv: node(`
          process.stdout.write("one\\r\\ntw");
          setTimeout(() => { process.stdout.write("o\\nlast-without-break"); process.stderr.write("oops\\n"); }, 20);`),
      },
      cwd: dir,
      stdout: { file: stdoutFile, onLine: out.onLine },
      stderr: { file: stderrFile, onLine: err.onLine },
    });
    expect(out.lines).toEqual(["one", "two", "last-without-break"]);
    expect(err.lines).toEqual(["oops"]);
    expect(readFileSync(stdoutFile, "utf8")).toBe("one\r\ntwo\nlast-without-break");
    expect(readFileSync(stderrFile, "utf8")).toBe("oops\n");
  });

  it("writes stdout and stderr to one file when both name the same path", async () => {
    const file = join(dir, "both.txt");
    await createProcessRunner().run({
      command: {
        argv: node(`process.stdout.write("out1\\n"); process.stderr.write("err1\\n");
          setTimeout(() => process.stdout.write("out2\\n"), 20);`),
      },
      cwd: dir,
      stdout: { file },
      stderr: { file: join(dir, ".", "both.txt") },
    });
    // One fd for both streams: nothing is overwritten.
    expect(readFileSync(file, "utf8").split("\n").sort()).toEqual(["", "err1", "out1", "out2"]);
  });

  it("keeps the start and the real end of a file over the cap, and says so", async () => {
    const file = join(dir, "big.log");
    const cap = 64 * 1024;
    // About 10 MB in 100 writes, then a last line.
    const result = await createProcessRunner({ maxFileBytes: cap }).run({
      command: {
        argv: node(`
          const line = (i) => String(i).padStart(7, "0") + " " + "x".repeat(92) + "\\n";
          let n = 0;
          for (let w = 0; w < 100; w++) { let s = ""; for (let i = 0; i < 1000; i++) s += line(n++); process.stdout.write(s); }
          process.stdout.write("THE END\\n");`),
      },
      cwd: dir,
      stdout: { file, capFile: true },
    });
    expect(result).toMatchObject({ kind: "finished", exitCode: 0, outputFileCut: true });
    // The cap, one chunk (64 KiB) of room for the tail, and the mark.
    expect(statSync(file).size).toBeLessThanOrEqual(cap + 64 * 1024 + 100);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("0000000 x")).toBe(true);
    expect(text).toMatch(/\n\[\.\.\. \d+ bytes of output cut by Tokama \.\.\.\]\n/);
    expect(text.endsWith("0099999 " + "x".repeat(92) + "\nTHE END\n")).toBe(true);
  });

  it("leaves a file under the cap when a command prints without stopping", async () => {
    const file = join(dir, "endless.log");
    const cap = 256 * 1024;
    const result = await createProcessRunner({ maxFileBytes: cap }).run({
      command: { argv: node(`setInterval(() => process.stdout.write("y".repeat(31) + "\\n".repeat(1) + "z".repeat(32 * 1024) + "\\n"), 1);`) },
      cwd: dir,
      timeoutMs: 1_500,
      stdout: { file, capFile: true },
    });
    expect(result).toMatchObject({ kind: "finished", timedOut: true, outputFileCut: true });
    expect(statSync(file).size).toBeLessThanOrEqual(cap + 64 * 1024 + 100);
  });

  it("cuts one file once when stdout and stderr share it above the cap", async () => {
    const file = join(dir, "both.log");
    const cap = 64 * 1024;
    const result = await createProcessRunner({ maxFileBytes: cap }).run({
      command: {
        argv: node(`
          const out = "o".repeat(99) + "\\n", err = "e".repeat(99) + "\\n";
          for (let w = 0; w < 200; w++) { process.stdout.write(out.repeat(500)); process.stderr.write(err.repeat(500)); }
          setTimeout(() => process.stdout.write("LAST\\n"), 300);`),
      },
      cwd: dir,
      stdout: { file, capFile: true },
      stderr: { file, capFile: true },
    });
    expect(result).toMatchObject({ kind: "finished", outputFileCut: true });
    expect(statSync(file).size).toBeLessThanOrEqual(cap + 64 * 1024 + 100);
    const text = readFileSync(file, "utf8");
    expect(text.match(/bytes of output cut by Tokama/g)).toHaveLength(1);
    // Two pipes have no common order, so only the stream that stayed quiet is sure to end the file.
    expect(text.endsWith("LAST\n")).toBe(true);
  });

  it("keeps the whole file when the sink does not ask for the cap", async () => {
    const file = join(dir, "whole.log");
    const result = await createProcessRunner({ maxFileBytes: 1024 }).run({
      command: { argv: node(`process.stdout.write("x".repeat(100000) + "\\n")`) },
      cwd: dir,
      stdout: { file },
    });
    expect(result).not.toHaveProperty("outputFileCut");
    expect(statSync(file).size).toBe(100001);
  });

  it("does not set outputFileCut for a file under the cap", async () => {
    const result = await createProcessRunner({ maxFileBytes: 1024 }).run({
      command: { argv: node(`process.stdout.write("small\\n")`) },
      cwd: dir,
      stdout: { file: join(dir, "small.log"), capFile: true },
    });
    expect(result).not.toHaveProperty("outputFileCut");
  });

  it("rejects a file cap too small to split", () => {
    expect(() => createProcessRunner({ maxFileBytes: 3 })).toThrow(RangeError);
  });

  it("creates output files readable by the owner only, also when the file existed", async () => {
    const file = join(dir, "out.txt");
    writeFileSync(file, "old", { mode: 0o644 });
    await createProcessRunner().run({ command: { argv: node("console.log('new')") }, cwd: dir, stdout: { file } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  it("refuses a symlink at an output path", async () => {
    const target = join(dir, "target.txt");
    writeFileSync(target, "keep");
    const link = join(dir, "link.txt");
    symlinkSync(target, link);
    await expect(
      createProcessRunner().run({ command: { argv: node("console.log('x')") }, cwd: dir, stdout: { file: link } }),
    ).rejects.toThrow(/ELOOP|EFTYPE/);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("decodes a UTF-8 character split across chunks", async () => {
    const out = lineWaiter("");
    await createProcessRunner().run({
      command: {
        argv: node(`
          const bytes = Buffer.from("گکو\\n");
          process.stdout.write(bytes.subarray(0, 1));
          setTimeout(() => process.stdout.write(bytes.subarray(1)), 20);`),
      },
      cwd: dir,
      stdout: out,
    });
    expect(out.lines).toEqual(["گکو"]);
  });

  it("keeps the transcript of a killed call", async () => {
    const file = join(dir, "out.txt");
    const controller = new AbortController();
    const result = finished(
      await createProcessRunner().run({
        command: { argv: node(`console.log("one"); console.log("two"); ${LIFETIME}`) },
        cwd: dir,
        signal: controller.signal,
        stdout: {
          file,
          onLine: (line) => {
            if (line === "two") controller.abort();
          },
        },
      }),
    );
    expect(result).toMatchObject({ aborted: true, signal: "SIGTERM", exitCode: null });
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
  });

  it("stops the child and rejects when a line callback throws", async () => {
    let pidLine = "";
    const run = createProcessRunner().run({
      command: { argv: node(TREE) },
      cwd: dir,
      stdout: {
        onLine: (line) => {
          pidLine = line;
          throw new Error("callback bug");
        },
      },
    });
    await expect(run).rejects.toThrow("callback bug");
    const [child, grandchild] = pids(pidLine);
    await waitGone(child);
    await waitGone(grandchild);
  });
});

describe("process runner: stop and timeout", SLOW, () => {
  it("does not start when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const file = join(dir, "never.txt");
    expect(
      await createProcessRunner().run({
        command: { argv: node("") },
        cwd: dir,
        signal: controller.signal,
        stdout: { file },
      }),
    ).toMatchObject({ kind: "not-started", reason: "aborted" });
    expect(() => readFileSync(file)).toThrow();
  });

  it("times out and kills the whole tree", async () => {
    const timers = testClock();
    const out = lineWaiter("pids ");
    const run = createProcessRunner({ clock: timers.clock }).run({
      command: { argv: node(TREE) },
      cwd: dir,
      timeoutMs: 60_000,
      stdout: out,
    });
    const [child, grandchild] = pids(await out.ready);
    timers.advance(60_000);
    const result = finished(await run);
    expect(result).toMatchObject({ timedOut: true, aborted: false, exitCode: null, signal: "SIGTERM" });
    await waitGone(child);
    await waitGone(grandchild);
  });

  it("times out on real timers with an empty transcript", async () => {
    // Ported from test_timeout_drains_with_bounded_wait and the timeout half of
    // test_stream_result_queued_at_deadline_counts_as_completed.
    const file = join(dir, "out.txt");
    const started = Date.now();
    const result = finished(
      await createProcessRunner().run({
        command: { argv: node(LIFETIME) },
        cwd: dir,
        timeoutMs: 300,
        stdout: { file },
      }),
    );
    expect(result.timedOut).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("aborts and kills the whole tree", async () => {
    const controller = new AbortController();
    const out = lineWaiter("pids ");
    const run = createProcessRunner().run({
      command: { argv: node(TREE) },
      cwd: dir,
      signal: controller.signal,
      stdout: out,
    });
    const [child, grandchild] = pids(await out.ready);
    controller.abort();
    expect(finished(await run)).toMatchObject({ aborted: true, timedOut: false, signal: "SIGTERM" });
    await waitGone(child);
    await waitGone(grandchild);
  });

  it("does not report a stop that did not end the child", async () => {
    // The race: the child exits with a code while the stop is processed. A tree whose signals
    // do nothing makes it deterministic: the abort is sent, the child then exits 0 by itself.
    const controller = new AbortController();
    const out = lineWaiter("ready");
    const sent: string[] = [];
    const result = finished(
      await createProcessRunner({ tree: { ...posixTree, signalTree: (_pid, signal) => void sent.push(signal) } }).run({
        command: { argv: node(`console.log("ready"); setTimeout(() => process.exit(0), 100);`) },
        cwd: dir,
        signal: controller.signal,
        stdout: {
          onLine: (line) => {
            out.onLine(line);
            controller.abort();
          },
        },
      }),
    );
    expect(sent[0]).toBe("SIGTERM");
    expect(result).toMatchObject({ exitCode: 0, signal: null, aborted: false, timedOut: false });
  });

  it("reports a stop that a child trapping SIGTERM ends with exit code 143", async () => {
    const controller = new AbortController();
    const out = lineWaiter("ready");
    const run = createProcessRunner().run({
      command: { argv: node(`process.on("SIGTERM", () => process.exit(143)); console.log("ready"); ${LIFETIME}`) },
      cwd: dir,
      signal: controller.signal,
      stdout: out,
    });
    await out.ready;
    controller.abort();
    expect(finished(await run)).toMatchObject({ exitCode: 143, signal: null, aborted: true, timedOut: false });
  });

  it("sends SIGKILL after the grace period when the child ignores SIGTERM", async () => {
    const timers = testClock();
    const controller = new AbortController();
    const out = lineWaiter("ready");
    const run = createProcessRunner({ clock: timers.clock, killGraceMs: 5_000 }).run({
      command: { argv: node(`process.on("SIGTERM", () => {}); console.log("ready " + process.pid); ${LIFETIME}`) },
      cwd: dir,
      signal: controller.signal,
      stdout: out,
    });
    tracked.push(Number((await out.ready).split(" ")[1]));
    controller.abort();
    expect(timers.delays).toContain(5_000);
    timers.advance(5_000);
    expect(finished(await run)).toMatchObject({ aborted: true, signal: "SIGKILL" });
  });

  it("kills a descendant that ignores SIGTERM once the leader exits", async () => {
    const controller = new AbortController();
    const out = lineWaiter("pids ");
    const run = createProcessRunner({ killGraceMs: 60_000 }).run({
      command: {
        argv: node(`
          const { spawn } = require("node:child_process");
          const grandchild = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("up"); ${LIFETIME}'], { stdio: ["ignore", "pipe", "ignore"] });
          grandchild.stdout.once("data", () => console.log("pids " + process.pid + " " + grandchild.pid));
          ${LIFETIME}`),
      },
      cwd: dir,
      signal: controller.signal,
      stdout: out,
    });
    const [child, grandchild] = pids(await out.ready);
    controller.abort();
    expect(finished(await run)).toMatchObject({ aborted: true, signal: "SIGTERM" });
    await waitGone(child);
    await waitGone(grandchild);
  });
});

describe("process runner: exit while descendants run", SLOW, () => {
  it("returns at EOF without waiting for the drain timeout", async () => {
    // Ported from test_stream_eof_returns_without_drain_wait.
    const started = Date.now();
    const result = finished(
      await createProcessRunner({ drainMs: 10_000 }).run({ command: { argv: node("console.log('done')") }, cwd: dir }),
    );
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills background tools in the tree when the leader exits", async () => {
    // The grandchild holds stdout open; killing the group closes it, so no drain wait either.
    const out = lineWaiter("pid ");
    const started = Date.now();
    const result = finished(
      await createProcessRunner({ drainMs: 10_000 }).run({
        command: {
          argv: node(`
            const { spawn } = require("node:child_process");
            const grandchild = spawn("sleep", ["20"], { stdio: ["ignore", "inherit", "inherit"] });
            grandchild.unref();
            console.log("pid " + grandchild.pid);`),
        },
        cwd: dir,
        stdout: out,
      }),
    );
    const grandchild = Number((await out.ready).split(" ")[1]);
    tracked.push(grandchild);
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    await waitGone(grandchild);
  });

  it("stops waiting for output after the drain period when an escaped process holds the pipe", async () => {
    // Ported from the bounded-wait part of test_timeout_drains_with_bounded_wait. A descendant in
    // its own group is outside the tree; the run still ends, with the output read so far.
    const timers = testClock();
    const out = lineWaiter("pid ");
    const run = createProcessRunner({ clock: timers.clock, drainMs: 3_000 }).run({
      command: {
        argv: node(`
          const { spawn } = require("node:child_process");
          const escaped = spawn("sleep", ["20"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
          escaped.unref();
          console.log("pid " + escaped.pid);`),
      },
      cwd: dir,
      stdout: out,
    });
    const escaped = Number((await out.ready).split(" ")[1]);
    tracked.push(escaped);
    await waitFor(() => timers.delays.includes(3_000), "the drain timer");
    expect(isAlive(escaped)).toBe(true);
    timers.advance(3_000);
    expect(finished(await run)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(out.lines).toEqual([`pid ${escaped}`]);
  });
});

describe("process runner: line limit", SLOW, () => {
  const collect = () => {
    const seen: Array<{ line: string; cut: boolean }> = [];
    return { seen, onLine: (line: string, cut?: boolean) => void seen.push({ line, cut: cut === true }) };
  };

  it("cuts a line over the limit, drops the rest of it and goes on with the next line", async () => {
    const out = collect();
    const result = finished(
      await createProcessRunner({ maxLineChars: 10 }).run({
        command: { argv: node(`process.stdout.write("short\\n" + "x".repeat(25) + "\\nexact-ten!\\nlast\\n");`) },
        cwd: dir,
        stdout: { onLine: out.onLine },
      }),
    );
    expect(out.seen).toEqual([
      { line: "short", cut: false },
      { line: "xxxxxxxxxx", cut: true },
      { line: "exact-ten!", cut: false },
      { line: "last", cut: false },
    ]);
    expect(result).toMatchObject({ exitCode: 0, stdoutCut: true });
    expect(result).not.toHaveProperty("stderrCut");
  });

  it("keeps memory bounded for one endless line and reads the line after it", async () => {
    const out = collect();
    const file = join(dir, "out.txt");
    // 6 MB without a line break, in 64 KB chunks, then a normal line.
    const script = `const chunk = "a".repeat(65536); for (let i = 0; i < 96; i++) process.stdout.write(chunk); process.stdout.write("\\nafter\\n");`;
    const result = finished(
      await createProcessRunner({ maxLineChars: 1_000 }).run({
        command: { argv: node(script) },
        cwd: dir,
        stdout: { file, onLine: out.onLine },
      }),
    );
    expect(out.seen).toEqual([
      { line: "a".repeat(1_000), cut: true },
      { line: "after", cut: false },
    ]);
    expect(result).toMatchObject({ exitCode: 0, stdoutCut: true });
    // The file keeps every raw byte; only the lines handed to the callback are cut.
    expect(statSync(file).size).toBe(96 * 65536 + "\nafter\n".length);
  });

  it("cuts an unterminated last line and reports it on stderr separately", async () => {
    const out = collect();
    const err = collect();
    const result = finished(
      await createProcessRunner({ maxLineChars: 5 }).run({
        command: { argv: node(`process.stderr.write("abcdefghij");`) },
        cwd: dir,
        stdout: { onLine: out.onLine },
        stderr: { onLine: err.onLine },
      }),
    );
    expect(err.seen).toEqual([{ line: "abcde", cut: true }]);
    expect(result).toMatchObject({ stderrCut: true });
    expect(result).not.toHaveProperty("stdoutCut");
  });

  it("cuts a line that grows over several chunks and resumes after its line break in a later chunk", async () => {
    const out = collect();
    // Each write is its own chunk: the pause lets the pipe deliver them separately.
    const script = `
      const parts = ["abc", "defgh", "ijkl", "mn\\nne", "xt\\r\\n"];
      let i = 0;
      const next = () => { process.stdout.write(parts[i++]); if (i < parts.length) setTimeout(next, 60); };
      next();`;
    const result = finished(
      await createProcessRunner({ maxLineChars: 6 }).run({
        command: { argv: node(script) },
        cwd: dir,
        stdout: { onLine: out.onLine },
      }),
    );
    expect(out.seen).toEqual([
      { line: "abcdef", cut: true },
      { line: "next", cut: false },
    ]);
    expect(result).toMatchObject({ stdoutCut: true });
  });

  it("releases the cut line while the child still runs and has written no line break", async () => {
    const controller = new AbortController();
    const out = collect();
    // 3000 characters with no line break, then the child stays alive: the runner must not wait for a break.
    const result = finished(
      await createProcessRunner({ maxLineChars: 1_000 }).run({
        command: { argv: node(`process.stdout.write("a".repeat(3000)); ${LIFETIME}`) },
        cwd: dir,
        signal: controller.signal,
        stdout: {
          onLine: (line, cut) => {
            out.onLine(line, cut);
            controller.abort();
          },
        },
      }),
    );
    expect(out.seen).toEqual([{ line: "a".repeat(1_000), cut: true }]);
    expect(result).toMatchObject({ aborted: true, stdoutCut: true });
  });

  it("decides a carriage return at the limit only when the next chunk shows what it is", async () => {
    const run = async (parts: string[]) => {
      const out = collect();
      const script = `
        const parts = ${JSON.stringify(parts)};
        let i = 0;
        const next = () => { process.stdout.write(parts[i++]); if (i < parts.length) setTimeout(next, 60); };
        next();`;
      const result = finished(await createProcessRunner({ maxLineChars: 4 }).run({ command: { argv: node(script) }, cwd: dir, stdout: { onLine: out.onLine } }));
      return { seen: out.seen, result };
    };
    const whole = await run(["abcd\r", "\nnext\n"]);
    expect(whole.seen).toEqual([{ line: "abcd", cut: false }, { line: "next", cut: false }]);
    expect(whole.result).not.toHaveProperty("stdoutCut");
    const longer = await run(["abcd\r", "efgh\nnext\n"]);
    expect(longer.seen).toEqual([{ line: "abcd", cut: true }, { line: "next", cut: false }]);
    expect(longer.result).toMatchObject({ stdoutCut: true });
  });

  it("reports a cut made while flushing the last partial line", async () => {
    const out = collect();
    // The last byte starts a multibyte character that never ends: the decoder gives a replacement character on flush.
    const result = finished(
      await createProcessRunner({ maxLineChars: 4 }).run({
        command: { argv: node(`process.stdout.write(Buffer.from([0x61, 0x62, 0x63, 0x64, 0xc3]));`) },
        cwd: dir,
        stdout: { onLine: out.onLine },
      }),
    );
    expect(out.seen).toEqual([{ line: "abcd", cut: true }]);
    expect(result).toMatchObject({ stdoutCut: true });
  });

  it("does not cut inside a surrogate pair", async () => {
    const out = collect();
    await createProcessRunner({ maxLineChars: 3 }).run({
      command: { argv: node(`process.stdout.write("ab\\u{1F600}cd\\n");`) },
      cwd: dir,
      stdout: { onLine: out.onLine },
    });
    expect(out.seen).toEqual([{ line: "ab", cut: true }]);
  });

  it("refuses a line limit that is not a positive number", () => {
    for (const bad of [Number.NaN, 0, -1]) expect(() => createProcessRunner({ maxLineChars: bad })).toThrow(RangeError);
  });

  it("does not count the carriage return of a line break against the limit", async () => {
    const out = collect();
    await createProcessRunner({ maxLineChars: 4 }).run({
      command: { argv: node(`process.stdout.write("abcd\\r\\n");`) },
      cwd: dir,
      stdout: { onLine: out.onLine },
    });
    expect(out.seen).toEqual([{ line: "abcd", cut: false }]);
  });

  it("does not cut lines under the default limit", async () => {
    const out = collect();
    const result = finished(
      await createProcessRunner().run({
        command: { argv: node(`process.stdout.write("a".repeat(100000) + "\\n");`) },
        cwd: dir,
        stdout: { onLine: out.onLine },
      }),
    );
    expect(out.seen).toEqual([{ line: "a".repeat(100000), cut: false }]);
    expect(result).not.toHaveProperty("stdoutCut");
  });
});

describe("posixTree", SLOW, () => {
  it("refuses pids that would signal our own group or every process", () => {
    for (const pid of [0, 1, -5, Number.NaN]) {
      expect(() => posixTree.signalTree(pid, "SIGTERM")).toThrow(RangeError);
    }
  });

  it("ignores a tree that is already gone", async () => {
    const result = finished(await createProcessRunner().run({ command: { argv: node("") }, cwd: dir }));
    expect(() => posixTree.signalTree(result.pid, "SIGKILL")).not.toThrow();
  });
});
