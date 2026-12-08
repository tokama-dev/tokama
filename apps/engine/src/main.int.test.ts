// The engine as a real background process, started on demand by the client. Runs the built
// entry (dist/main.js): Node cannot run the TypeScript sources directly, because they import
// `./x.js`. `pnpm build` runs before `pnpm test` in CI.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ClientEvent, connect, type EngineClient } from "@tokama/client";
import { createApprover, generateApproverKey, markStoppedByApp, readEngineLock, sampleEngineDir, sampleHomeOf, STOPPED_BY_APP_FILE, tokenPathOf } from "@tokama/core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { tempEngineDir, waitFor } from "./testing/helpers.js";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

let cleanups: (() => unknown)[] = [];

/** Tokama's home folder for a test engine: next to its engine dir, never the real `~/.tokama`. */
const homeOf = (dir: string) => join(dirname(dir), "home");
/** A real engine's lock is in its home folder. */
const lockOf = (dir: string) => join(homeOf(dir), "engine.lock");

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

beforeAll(() => {
  if (!existsSync(MAIN)) throw new Error(`${MAIN} is missing: run \`pnpm build\` first`);
});

const lockPid = (dir: string): number | undefined => {
  try {
    return Number.parseInt(readFileSync(lockOf(dir), "utf8"), 10);
  } catch {
    return undefined;
  }
};

/** Kills whatever engine owns `dir` when the test ends, even if the test failed. */
function killEngineAfter(dir: string): void {
  cleanups.push(async () => {
    const pid = lockPid(dir);
    if (pid === undefined) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
}

/**
 * The engine runs the real health checks, and a test kills it with SIGKILL while one may still run. Its temp folder is
 * a folder of the test's own, so what a killed check leaves behind goes away with the test and not into the system's.
 */
function command(dir: string, ...extra: string[]) {
  const temp = join(dirname(dir), "tmp");
  mkdirSync(temp, { recursive: true });
  return { command: process.execPath, args: [MAIN, "--dir", dir, "--home", homeOf(dir), ...extra], env: { ...process.env, TMPDIR: temp } };
}

async function connectStarting(dir: string): Promise<EngineClient> {
  const connected = await connect({ dir, lockPath: lockOf(dir), start: command(dir), startTimeoutMs: 15_000 });
  if (!connected.ok) throw new Error(`${connected.error.code}: ${connected.error.message}`);
  cleanups.push(() => connected.value.close());
  return connected.value;
}

describe("engine process", () => {
  it("is started on demand, stops on SIGTERM, and the client reconnects to a restarted engine", { timeout: 40_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const engineClient = await connectStarting(dir);
    const events: ClientEvent[] = [];
    void (async () => {
      for await (const event of engineClient.events()) events.push(event);
    })();

    expect(await engineClient.query({ type: "board" })).toEqual({ ok: true, data: { items: [], counts: [] } });
    expect(await engineClient.query({ type: "diagnostics_settings" })).toMatchObject({ ok: true, data: { crashWaiting: false } });
    // Item storage is open in the home folder.
    for (const file of ["host.json", "items", "tokama.db"]) expect(existsSync(join(homeOf(dir), file))).toBe(true);
    const firstPid = lockPid(dir);
    const firstEngine = engineClient.engineId;
    expect(firstPid).toBeGreaterThan(0);

    // SIGTERM: graceful shutdown. The client then starts a new engine and reconnects.
    process.kill(firstPid ?? 0, "SIGTERM");
    await waitFor(() => events.some((event) => event.kind === "disconnected"), 15_000, "disconnected");
    await waitFor(() => events.some((event) => event.kind === "reconnected"), 20_000, "reconnected");

    expect(engineClient.engineId).not.toBe(firstEngine);
    expect(lockPid(dir)).not.toBe(firstPid);
    expect(await engineClient.query({ type: "board" })).toEqual({ ok: true, data: { items: [], counts: [] } });
  });

  it("records a crash after it was killed, and flags it on the next start: the next engine takes over the dead engine's lock", { timeout: 40_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const first = await connect({ dir, lockPath: lockOf(dir), start: command(dir), startTimeoutMs: 15_000, reconnect: false });
    if (!first.ok) throw new Error(first.error.message);
    expect(await first.value.query({ type: "diagnostics_settings" })).toMatchObject({ ok: true, data: { collect: true, crashWaiting: false } });
    const dead = readEngineLock(lockOf(dir));
    process.kill(lockPid(dir) ?? 0, "SIGKILL");
    await first.value.close();
    // Killed: its lock and socket file stay behind.
    expect(readEngineLock(lockOf(dir))?.engineId).toBe(dead?.engineId);

    const second = await connectStarting(dir);
    expect(readEngineLock(lockOf(dir))?.engineId).not.toBe(dead?.engineId);
    // The new engine sweeps the dead one's socket once it is up; a client may connect before that.
    await waitFor(() => !existsSync(dead?.socketPath ?? ""), 10_000, "the dead engine's socket swept");
    const crashes = await second.query({ type: "diagnostics_list", types: ["crash"] });
    expect(crashes).toMatchObject({ ok: true, data: { entries: [{ type: "crash", source: "engine", kind: "unclean_exit", engineVersion: "0.0.0" }] } });
    const setup = await second.query({ type: "setup" });
    expect(setup.ok && setup.data.health.crashWaiting).toBe(true);
  });

  it("records no crash for an engine the app killed and left a note for, and honours that note once", { timeout: 40_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const first = await connect({ dir, lockPath: lockOf(dir), start: command(dir), startTimeoutMs: 15_000, reconnect: false });
    if (!first.ok) throw new Error(first.error.message);
    const dead = readEngineLock(lockOf(dir));
    const pid = lockPid(dir) ?? 0;
    // What the desktop app does right before SIGKILL, and what survives an app relaunch.
    expect(markStoppedByApp(join(homeOf(dir), "diagnostics"), pid, Date.now())).toBe(true);
    process.kill(pid, "SIGKILL");
    await first.value.close();

    const second = await connectStarting(dir);
    await waitFor(() => !existsSync(dead?.socketPath ?? ""), 10_000, "the dead engine's socket swept");
    expect(await second.query({ type: "diagnostics_list", types: ["crash"] })).toMatchObject({ ok: true, data: { entries: [] } });
    const setup = await second.query({ type: "setup" });
    expect(setup.ok && setup.data.health.crashWaiting).toBe(false);
    expect(existsSync(join(homeOf(dir), "diagnostics", STOPPED_BY_APP_FILE))).toBe(false);

    // Killed again with no note: a crash.
    process.kill(lockPid(dir) ?? 0, "SIGKILL");
    await second.close();
    const third = await connectStarting(dir);
    expect(await third.query({ type: "diagnostics_list", types: ["crash"] })).toMatchObject({ ok: true, data: { entries: [{ kind: "unclean_exit" }] } });
  });

  it.each(["SIGTERM", "SIGINT"] as const)("counts a stop by %s as clean: the next start has no crash flag and no crash entry", { timeout: 40_000 }, async (signal) => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const first = await connect({ dir, lockPath: lockOf(dir), start: command(dir), startTimeoutMs: 15_000, reconnect: false });
    if (!first.ok) throw new Error(first.error.message);
    const pid = lockPid(dir) ?? 0;
    process.kill(pid, signal);
    await waitFor(() => !existsSync(lockOf(dir)), 15_000, "engine stopped");
    await first.value.close();

    const second = await connectStarting(dir);
    expect(await second.query({ type: "diagnostics_list", types: ["crash"] })).toMatchObject({ ok: true, data: { entries: [] } });
    const setup = await second.query({ type: "setup" });
    expect(setup.ok && setup.data.health.crashWaiting).toBe(false);
  });

  it("removes its files on SIGTERM", { timeout: 30_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const connected = await connect({ dir, lockPath: lockOf(dir), start: command(dir), startTimeoutMs: 15_000, reconnect: false });
    if (!connected.ok) throw new Error(connected.error.message);
    cleanups.push(() => connected.value.close());
    const lock = readEngineLock(lockOf(dir));
    if (lock === undefined) throw new Error("no lock");

    process.kill(lock.pid, "SIGTERM");
    const files = [lock.socketPath, tokenPathOf(lock.socketPath), lockOf(dir)];
    await waitFor(() => files.every((file) => !existsSync(file)), 15_000, "engine files removed");
  });

  it("exits with code 3 when an engine already runs on the home, and leaves its files alone", { timeout: 30_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    await connectStarting(dir);
    const lock = readEngineLock(lockOf(dir));
    if (lock === undefined) throw new Error("no lock");
    const token = readFileSync(tokenPathOf(lock.socketPath), "utf8");

    const started = command(dir);
    const second = spawnSync(process.execPath, started.args, { encoding: "utf8", timeout: 15_000, env: started.env });
    expect(second.status).toBe(3);
    expect(second.stderr).toContain("already running");
    expect(readFileSync(tokenPathOf(lock.socketPath), "utf8")).toBe(token);
    expect(readEngineLock(lockOf(dir))?.text).toBe(lock.text);
  });

  it("lets only one of two engine processes that start at once on a stale lock run", { timeout: 60_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const dir = tempEngineDir(cleanups);
      killEngineAfter(dir);
      // A crashed engine's lock names a socket nobody listens on.
      mkdirSync(homeOf(dir), { recursive: true, mode: 0o700 });
      writeFileSync(lockOf(dir), `${process.pid} e-crashed ${join(dir, "s-deadbeef.sock")}\n`, { mode: 0o600 });
      const exited: boolean[] = [];
      const run = () =>
        new Promise<{ code: number | null; child: ChildProcess }>((resolve) => {
          const index = exited.push(false) - 1;
          const started = command(dir);
          const child = spawn(process.execPath, started.args, { stdio: "ignore", env: started.env });
          cleanups.push(() => child.kill("SIGKILL"));
          child.once("exit", (code) => {
            exited[index] = true;
            resolve({ code, child });
          });
        });
      const runs = [run(), run()];
      // Settled: at least one has exited with 3 (an engine that yields exits at once).
      const early = await Promise.race([...runs, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000))]);
      expect(early?.code, `round ${round}`).toBe(3);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Never two engines at once. (Two starters that cross each other may both yield; the next start takes the lock.)
      const running = runs.length - runs.filter((_, index) => exited[index]).length;
      expect(running, `round ${round}`).toBeLessThanOrEqual(1);
      const lock = readEngineLock(lockOf(dir));
      if (running === 1 && lock !== undefined) process.kill(lock.pid, "SIGTERM");
      const done = await Promise.all(runs);
      expect(done.every((result) => result.code === 3 || result.code === 0), `round ${round}`).toBe(true);
    }
  });

  it("takes the app's approval key as --approver=<key>, also a key that starts with a dash, and refuses a malformed one with exit 2", { timeout: 40_000 }, async () => {
    // One key in 64 starts with `-`, which a parser would take for a flag when it stands alone.
    let dashed = createApprover(generateApproverKey());
    while (!dashed.publicKey.startsWith("-")) dashed = createApprover(generateApproverKey());
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    const connected = await connect({ dir, lockPath: lockOf(dir), start: command(dir), approver: dashed, startTimeoutMs: 15_000 });
    if (!connected.ok) throw new Error(`${connected.error.code}: ${connected.error.message}`);
    cleanups.push(() => connected.value.close());
    expect(connected.value.approval).toBe("ready");

    const bad = command(tempEngineDir(cleanups), "--approver=short");
    expect(spawnSync(process.execPath, bad.args, { encoding: "utf8", timeout: 15_000, env: bad.env }).status).toBe(2);
  });

  it("serves the sample data set with --sample", { timeout: 30_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    // The sample engine keeps its lock in its own dir; the home is not touched.
    const connected = await connect({ dir, lockPath: join(dir, "engine.lock"), start: command(dir, "--sample"), startTimeoutMs: 15_000 });
    if (!connected.ok) throw new Error(connected.error.message);
    cleanups.push(() => connected.value.close());
    expect(existsSync(lockOf(dir))).toBe(false);

    const setup = await connected.value.query({ type: "setup" });
    expect(setup.ok && setup.data.repos.map((repo) => repo.id)).toEqual(["orders-api", "checkout-web", "inventory-service", "payments-api", "ledger", "archive-api"]);
    const board = await connected.value.query({ type: "board" });
    expect(board.ok && board.data.items.length).toBeGreaterThan(0);
    cleanups.push(() => {
      try {
        process.kill(Number.parseInt(readFileSync(join(dir, "engine.lock"), "utf8"), 10), "SIGKILL");
      } catch {
        // Already gone.
      }
    });
  });

  it("keeps a sample engine without --dir and --home out of the user's home: its dir and home are its own, and the home is emptied at start", { timeout: 40_000 }, async () => {
    const root = dirname(tempEngineDir(cleanups));
    const fakeHome = join(root, "fake-home");
    mkdirSync(fakeHome, { recursive: true });
    // The temp folder is the test's own; with no --dir, the engine puts its dir there, never in `<HOME>/.tokama`.
    const dir = sampleEngineDir({}, root, process.getuid?.() ?? "user");
    const home = sampleHomeOf(dir);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "stale.txt"), "left by an earlier run");
    const signer = createApprover(generateApproverKey());
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "TOKAMA_ENGINE_DIR" && name !== "TOKAMA_SAMPLE_HOME"));
    const start = { command: process.execPath, args: [MAIN, "--sample", `--approver=${signer.publicKey}`], env: { ...env, HOME: fakeHome, USERPROFILE: fakeHome, TMPDIR: root } };
    const lockPath = join(dir, "engine.lock");
    cleanups.push(() => {
      try {
        process.kill(Number.parseInt(readFileSync(lockPath, "utf8"), 10), "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    const connected = await connect({ dir, lockPath, start, approver: signer, startTimeoutMs: 15_000 });
    if (!connected.ok) throw new Error(`${connected.error.code}: ${connected.error.message}`);
    cleanups.push(() => connected.value.close());
    const pid = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
    expect(existsSync(join(home, "stale.txt"))).toBe(false);
    const server = { transport: "http", url: "https://mcp.example.com/orders" } as const;
    expect(await connected.value.command({ type: "add_connection", id: "orders-db", name: "Orders DB", server, secretNames: [] })).toMatchObject({ ok: true });
    expect(existsSync(join(home, "connections.yaml"))).toBe(true);

    // A second sample engine in the same dir is refused, and it does not empty the home of the one that runs.
    const second = spawnSync(start.command, start.args, { encoding: "utf8", timeout: 15_000, env: start.env });
    expect(second.status).toBe(3);
    expect(existsSync(join(home, "connections.yaml"))).toBe(true);

    process.kill(pid, "SIGTERM");
    await waitFor(() => !existsSync(lockPath), 10_000);
    // Nothing of the run is in the user's home, and the engine's files are in its own dir.
    expect(readdirSync(fakeHome)).toEqual([]);
    expect(existsSync(join(dir, "engine.log")) || existsSync(join(dir, "diagnostics"))).toBe(true);
  });

  it("refuses to start a sample engine in a per-user temp folder that other users can reach", () => {
    const root = dirname(tempEngineDir(cleanups));
    const base = join(root, `tokama-sample-${process.getuid?.() ?? "user"}`);
    mkdirSync(base);
    chmodSync(base, 0o777);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "TOKAMA_ENGINE_DIR"));
    const started = spawnSync(process.execPath, [MAIN, "--sample"], { encoding: "utf8", timeout: 15_000, env: { ...env, TMPDIR: root } });
    expect(started.status).toBe(1);
    expect(started.stderr).toContain("accessible to other users");
    expect(existsSync(join(base, "sample"))).toBe(false);
  });

  it("stops itself, with exit 0 and no files left, when the file it runs from is deleted, and not before", { timeout: 30_000 }, async () => {
    const dir = tempEngineDir(cleanups);
    killEngineAfter(dir);
    // A stand-in entry that loads the real one, so the test can delete the file the engine reports as its entry.
    const entry = join(dirname(dir), "entry.mjs");
    writeFileSync(entry, `await import(${JSON.stringify(pathToFileURL(MAIN).href)});\n`);
    mkdirSync(join(dirname(dir), "tmp"), { recursive: true });
    const env = { ...process.env, TMPDIR: join(dirname(dir), "tmp"), TOKAMA_ENGINE_SELF_CHECK_MS: "100" };
    const child = spawn(process.execPath, [entry, "--dir", dir, "--home", homeOf(dir)], { stdio: "ignore", env });
    cleanups.push(() => child.kill("SIGKILL"));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await waitFor(() => existsSync(lockOf(dir)), 15_000, "engine started");

    // Several checks go by with everything in place.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(existsSync(lockOf(dir))).toBe(true);

    rmSync(entry);
    expect(await exited).toBe(0);
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  describe("--stop", () => {
    const stop = (dir: string) => {
      const started = command(dir, "--stop");
      return spawnSync(process.execPath, started.args, { encoding: "utf8", timeout: 30_000, env: started.env });
    };

    it("stops a running engine with the app's token-checked request, and exits 0", { timeout: 40_000 }, async () => {
      const dir = tempEngineDir(cleanups);
      killEngineAfter(dir);
      await connectStarting(dir);
      const lock = readEngineLock(lockOf(dir));
      if (lock === undefined) throw new Error("no lock");

      expect(stop(dir).status).toBe(0);
      await waitFor(() => !existsSync(lockOf(dir)) && !existsSync(lock.socketPath), 15_000, "engine stopped");
    });

    it("exits 0 when no engine runs", () => {
      const dir = tempEngineDir(cleanups);
      expect(stop(dir).status).toBe(0);
    });

    it("exits 2 with --sample", () => {
      const dir = tempEngineDir(cleanups);
      const started = command(dir, "--stop", "--sample");
      expect(spawnSync(process.execPath, started.args, { encoding: "utf8", timeout: 15_000, env: started.env }).status).toBe(2);
    });
  });

  it("reports start_failed when the engine command cannot run", async () => {
    const dir = tempEngineDir(cleanups);
    const connected = await connect({ dir, lockPath: lockOf(dir), start: { command: `${dir}/no-such-engine`, args: [] }, startTimeoutMs: 5_000 });
    expect(connected).toMatchObject({ ok: false, error: { code: "start_failed" } });
  });
});
