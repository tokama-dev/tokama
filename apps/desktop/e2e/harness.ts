// What every UI flow test shares: one Electron app per test, on its own sample engine in its own
// temp dir. The app starts the engine itself, as it does for a user, so a restart test sees the
// real reconnect path. Linux needs a display (CI uses xvfb-run). Nothing outside the temp dir is
// touched: HOME points into it in every mode, so the engine's Tokama home (items, repos.yaml) is
// `<home>/.tokama` of this test. The app, then the engine, are stopped at the end of every test.
import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { _electron, type ElectronApplication, type Locator, type Page } from "playwright-core";
import { it } from "vitest";
import type { ConnectionState, TokamaBridge } from "../src/shared/bridge.js";

const appDir = resolve(import.meta.dirname, "..");
// The electron package's main export is the path of its binary.
const electronPath = createRequire(import.meta.url)("electron") as string;

/** Where screenshots and failure files go; CI uploads this folder. */
export const outDir = process.env["TOKAMA_E2E_OUT"] ?? join(appDir, "e2e-output");
/** Playwright's wait for one element or action: shorter than the test's own timeout, so a miss names its locator. */
const ACTION_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
/** How long the window may take to be shown once the page has loaded. */
const WINDOW_SHOWN_TIMEOUT_MS = 10_000;
/** The app quits in well under a second; this is the margin for a slow CI runner. */
const CLOSE_TIMEOUT_MS = 3_000;

export interface Session {
  readonly app: ElectronApplication;
  readonly page: Page;
  /** The test's temp dir, removed after the test. */
  readonly tmp: string;
  /** HOME of the app and its engine, inside `tmp`. */
  readonly home: string;
  /** What the renderer gets through the preload bridge. */
  connection(): Promise<ConnectionState>;
  /** The running engine's id and pid, from its lock file; undefined while none runs. */
  engine(): { readonly engineId: string; readonly pid: number } | undefined;
  /** Stops the running engine; the app starts a new one by itself. */
  killEngine(): void;
  /** Sizes the window's content area, like a user dragging its edge. */
  resize(width: number, height: number): Promise<void>;
  /** A screenshot into `<outDir>/screenshots`: the window, or just `target` (a crop of one element). */
  screenshot(name: string, target?: Locator): Promise<void>;
  /**
   * Quits the app and starts it again on the same home folder, like a user restarting it; the
   * engine keeps running through it. Resolves to the new app's session; use that one from then on.
   * `whileClosed` runs after the app has quit and before it starts again, to change what it left on disk.
   */
  restart(whileClosed?: () => void): Promise<Session>;
}

/** One timed line per phase of a test, in `<outDir>/trace.log`: it shows where a hung test stood, also when CI cancels the run. */
function trace(name: string, phase: string): void {
  try {
    mkdirSync(outDir, { recursive: true });
    appendFileSync(join(outDir, "trace.log"), `${new Date().toISOString()} ${name}: ${phase}\n`);
  } catch {
    // Tracing never fails a test.
  }
}

/** When each app's main process exited (set by `launch`); a close that waits on the pipes rather than on the exit shows here. */
const exitedAt = new WeakMap<ChildProcess, number>();
/** Linux: what the app's stdout and stderr pointed at while it ran (`pipe:[n]` or `socket:[n]`), read at launch because the process is gone when a close hangs. */
const outputLinks = new WeakMap<ChildProcess, string[]>();

/**
 * Called when the app did not close in time, just before it is killed: says whether the main process
 * exited, which processes of its group are left, and which processes still hold its stdout or
 * stderr (the close waits for them all). Prints to `trace.log` and stderr; never throws.
 */
function diagnoseHungClose(name: string, app: Pick<ElectronApplication, "process">, tmp: string, closeStartedAt: number): void {
  const lines: string[] = [];
  try {
    const child = app.process();
    const exited = exitedAt.get(child);
    lines.push(exited === undefined ? `main ${child.pid} still alive ${Date.now() - closeStartedAt} ms after the close began` : `main ${child.pid} exited ${exited - closeStartedAt} ms after the close began`);
    // The app's group, and anything else of this test (the detached engine has `tmp` in its arguments).
    const ps = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,command="], { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
    const pids: string[] = [];
    lines.push("pid ppid command");
    for (const line of ps.split("\n")) {
      const [pid, ppid, pgid, ...words] = line.trim().split(/\s+/);
      const command = words.join(" ");
      if (pid === undefined || Number(pid) === process.pid || (Number(pgid) !== child.pid && !command.includes(tmp))) continue;
      pids.push(pid);
      if (pids.length <= 20) lines.push(`${pid} ${ppid} ${command.slice(0, 140)}`);
    }
    if (pids.length > 20) lines.push(`... and ${pids.length - 20} more`);
    if (process.platform === "linux") {
      const wanted = new Set(outputLinks.get(child) ?? []);
      const holders: string[] = [];
      for (const pid of readdirSync("/proc")) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
        try {
          if (!readdirSync(`/proc/${pid}/fd`).some((fd) => wanted.has(readlinkSync(`/proc/${pid}/fd/${fd}`)))) continue;
          holders.push(`${pid} ${readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 140)}`);
        } catch {
          // The process ended while it was read.
        }
      }
      lines.push(`holders of ${[...wanted].join(" ") || "(no link read)"}:`, ...(holders.length > 0 ? holders : ["none"]));
    } else if (pids.length > 0) {
      const lsof = spawnSync("lsof", ["-nP", "-a", "-p", pids.join(","), "-d", "1,2"], { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
      lines.push("lsof fd 1,2:", ...lsof.split("\n").filter((line) => line.trim() !== "").slice(0, 25).map((line) => line.slice(0, 160)));
    }
  } catch (error) {
    lines.push(`diagnostic failed: ${String(error)}`);
  }
  for (const line of lines) trace(name, `close hang: ${line}`);
  console.error(`${name}: close hang\n${lines.join("\n")}`);
}

/** The first paths still in a folder that could not be removed, to find what kept writing into it. */
function leftBehind(dir: string, limit = 20): string[] {
  const found: string[] = [];
  const walk = (folder: string) => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      if (found.length >= limit) return;
      found.push(join(folder, name));
      walk(join(folder, name));
    }
  };
  walk(dir);
  return found;
}

/** The line the app writes to stdout when its own quit is done (UI tests only). */
const QUIT_LINE = "tokama-e2e: quit";
/**
 * After the app's quit is done, the Electron process and its helpers may need this long to end on a
 * slow machine; the slowest of 12 quits of an empty Electron app on a machine at load 115 to 170
 * took 20.5 s. A test with two closes (restart) spends up to 2 x (3 s + this) = 56 s on them.
 */
const EXIT_TIMEOUT_MS = 25_000;
/** Resolves true when the app wrote the quit line; set by `launch`. */
export const quitSeen = new WeakMap<ChildProcess, Promise<true>>();

/** Ends the app and every process of its group (the helpers, anything that holds its pipes). */
function killGroup(child: ChildProcess): void {
  try {
    // Playwright starts the app as the leader of its own group on POSIX.
    if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Closes the app and kills its process group at a miss. Returns what failed, or undefined:
 * - the app's own quit (the quit line, or the close itself) did not come within `closeMs`;
 * - the quit is done, but the process did not end within `exitMs`: a process that holds the app's
 *   pipes, or an Electron that is stuck. The exit is allowed seconds because Electron needs them on
 *   a loaded machine, an empty app included, which says nothing about Tokama.
 * Both misses print `diagnoseHungClose` first.
 */
export async function closeApp(
  app: Pick<ElectronApplication, "close" | "process">,
  name: string,
  tmp: string,
  limits: { readonly closeMs: number; readonly exitMs: number } = { closeMs: CLOSE_TIMEOUT_MS, exitMs: EXIT_TIMEOUT_MS },
): Promise<string | undefined> {
  let child: ChildProcess;
  try {
    child = app.process();
  } catch {
    // A test that quit the app itself (a quit with an update ready): Playwright has dropped the app already, and it timed that quit.
    return undefined;
  }
  const startedAt = Date.now();
  const closing = app.close().catch(() => undefined).then((): true => true);
  const quitLine = quitSeen.get(child);
  const quit = await within(Promise.race([closing, quitLine ?? closing]), limits.closeMs);
  if (quit === undefined) {
    trace(name, "the app did not close; killing it");
    diagnoseHungClose(name, app, tmp, startedAt);
    killGroup(child);
    return `the app did not quit within ${limits.closeMs} ms`;
  }
  const quitAt = Date.now() - startedAt;
  const sawLine = quitLine !== undefined && (await Promise.race([quitLine, Promise.resolve(false)]));
  if ((await within(closing, limits.exitMs)) === undefined) {
    trace(name, `the app quit (line at +${quitAt} ms) but its process did not end; killing it`);
    diagnoseHungClose(name, app, tmp, startedAt);
    killGroup(child);
    return `the app quit, but its process did not end within ${limits.exitMs} ms`;
  }
  trace(name, `closed: ${sawLine ? "quit line" : "no quit line"} at +${quitAt} ms, process ended at +${Date.now() - startedAt} ms`);
  return undefined;
}

/** `promise`, or undefined after `ms`. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([promise, new Promise<undefined>((done) => setTimeout(done, ms, undefined))]);

/**
 * Which engine the app finds:
 * - `sample` (default): the sample engine, with its repos and items.
 * - `real`: the real engine on an empty home folder, so no repos and no items, as on a first launch.
 * - `unavailable`: no `node` on the app's PATH, so the engine cannot start and the connection fails.
 * - `older`: the sample engine, but `seed` starts an older engine first: the flow begins once the
 *   app has connected or stopped to ask.
 * - `history`: the sample engine with a long history of finished items (TOKAMA_SAMPLE_HISTORY).
 * - `history-only`: the same, without the sample's own items, so nothing is open and every
 *   finished item is from yesterday or earlier (TOKAMA_SAMPLE_ONLY_HISTORY).
 */
export type EngineMode = "sample" | "real" | "unavailable" | "older" | "history" | "history-only";

/** The finished items the `history` mode adds to the sample. */
export const HISTORY_ITEMS = 200;

/** A folder of release note fixtures in `e2e/fixtures/whats-new`: `none` is empty, `highlights` and `fixes` hold notes for the app's version. */
export const whatsNewFixture = (name: "none" | "highlights" | "fixes"): string => join(appDir, "e2e", "fixtures", "whats-new", name);

/** What a flow may set besides its engine mode. */
export interface FlowOptions {
  /**
   * Added to the app's environment at every start of the flow, a restart included. A function gets
   * the test's temp dir, for a value that points into it (a PATH with fake tools).
   */
  readonly env?: Readonly<Record<string, string>> | ((tmp: string) => Readonly<Record<string, string>>);
  /**
   * `ask`: the home has not answered the sharing question, so the app asks it at the start. By
   * default the flow starts with the answer Don't share written, so the question never covers a
   * flow that is about something else.
   */
  readonly sharing?: "ask";
  /**
   * `own`: the app starts without TOKAMA_SAMPLE_HOME, as `pnpm dev:sample` does, so the sample run keeps its
   * home and desktop files in its engine dir. By default the flow gives them the test's `<HOME>/.tokama`.
   */
  readonly sampleHome?: "own";
}

/**
 * Writes the diagnostics settings of a home that answered Don't share, unless the home has them
 * already (a flow's seed). Exactly the stored shape: a file the store cannot read turns collecting off.
 */
function answerNoSharing(diagnosticsParent: string): void {
  const file = join(diagnosticsParent, "diagnostics", "settings.json");
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const settings = {
    schemaVersion: 2,
    collect: true,
    crashSeenAt: null,
    sharing: { answer: "dont_share", listVersion: null, answeredAt: Date.now(), asked: 0 },
    supportId: null,
    sharingSince: null,
    idsMade: 0,
    pendingForget: [],
    codeSalt: "0".repeat(64),
    lastAppVersion: null,
  };
  writeFileSync(file, `${JSON.stringify(settings)}\n`, { mode: 0o600 });
}

/**
 * With TOKAMA_E2E_TIMEZONE set (an IANA name such as Etc/GMT+6), the window runs in that zone, so a
 * run can be made to start just after local midnight at any hour. The app and the engine get it as
 * TZ (see `launch`); the window gets it here, as macOS Electron's window ignores TZ.
 */
async function pinTimezone(page: Page): Promise<void> {
  const timezoneId = process.env["TOKAMA_E2E_TIMEZONE"];
  if (timezoneId === undefined || timezoneId === "") return;
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setTimezoneOverride", { timezoneId });
  // What the window already asked the engine for was asked in the old zone.
  await page.reload();
}

/**
 * Runs `fn` against a fresh app; on failure, prints the app and engine output and saves a screenshot.
 * `seed` runs before the app starts, with the test's HOME and temp dir, e.g. to write a Tokama home.
 * The app reads its release notes from an empty fixture folder unless `options.env` names another
 * with TOKAMA_E2E_WHATS_NEW_DIR, so a card never covers the flows that seed their own desktop.json.
 */
export function flow(name: string, fn: (session: Session) => Promise<void>, mode: EngineMode = "sample", seed?: (home: string, tmp: string) => void | Promise<void>, options: FlowOptions = {}): void {
  it(name, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tk-"));
    const output: string[] = [];
    // The app's engine dir is this plus "sample": the sample engine never shares a dir with a real one.
    const baseDir = join(tmp, "e");
    const engineDir = mode === "sample" || mode === "older" || mode === "history" || mode === "history-only" ? join(baseDir, "sample") : baseDir;
    let app: ElectronApplication | undefined;
    let page: Page | undefined;
    let closeFailure: string | undefined;
    try {
      if (seed !== undefined) {
        mkdirSync(homeOf(tmp), { recursive: true });
        await seed(homeOf(tmp), tmp);
      }
      // The engine's diagnostics folder: the sample engine's own dir, or the Tokama home of a real engine.
      if (options.sharing !== "ask" && mode !== "unavailable") answerNoSharing(mode === "real" ? join(homeOf(tmp), ".tokama") : engineDir);
      trace(name, "launching");
      app = await launch(tmp, baseDir, output, mode, options.env, options.sampleHome);
      trace(name, "launched");
      page = await app.firstWindow({ timeout: START_TIMEOUT_MS });
      page.setDefaultTimeout(ACTION_TIMEOUT_MS);
      await pinTimezone(page);
      await page.waitForLoadState("load");
      await waitShown(name, app, page);
      const restart = async (whileClosed?: () => void): Promise<Session> => {
        // A close that hangs fails the test here too: no silent fallback.
        const closeFailure = app === undefined ? undefined : await closeApp(app, name, tmp);
        if (closeFailure !== undefined) throw new Error(closeFailure);
        whileClosed?.();
        app = await launch(tmp, baseDir, output, mode, options.env, options.sampleHome);
        page = await app.firstWindow({ timeout: START_TIMEOUT_MS });
        page.setDefaultTimeout(ACTION_TIMEOUT_MS);
        await pinTimezone(page);
        await page.waitForLoadState("load");
        await waitShown(name, app, page);
        const next = sessionOf(app, page, engineDir, tmp, restart);
        await connected(next);
        return next;
      };
      const session = sessionOf(app, page, engineDir, tmp, restart);
      if (mode === "unavailable") await failed(session);
      else if (mode === "older") await settled(session);
      else await connected(session);
      trace(name, mode === "unavailable" ? "failed, as expected" : "connected");
      await fn(session);
      trace(name, "passed");
    } catch (error) {
      trace(name, `failed: ${String(error).split("\n")[0]}`);
      await report(name, tmp, engineDir, output, page);
      throw error;
    } finally {
      trace(name, "closing the app");
      // A close that hangs fails the test on every OS; the process group is ended only so it cannot outlive the run.
      if (app !== undefined) closeFailure = await closeApp(app, name, tmp);
      trace(name, "stopping the engine");
      await stopEngine(engineDir, lockOf(engineDir, tmp));
      // The engine may still be writing into a repo folder as it stops: retry a busy folder.
      try {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        // A temp folder left behind is not a test failure; the log says what kept it busy.
        const message = `cleanup failed (${(error as NodeJS.ErrnoException).code ?? "error"}), left behind: ${leftBehind(tmp).join(", ")}`;
        trace(name, message);
        console.error(`${name}: ${message}`);
      }
      trace(name, "done");
    }
    // Reached only when the flow passed: a failed one has thrown already.
    if (closeFailure !== undefined) throw new Error(closeFailure);
  });
}

/**
 * Waits until the app has ordered its window in, then records once per launched app how it stands, in the main
 * process and in the page. The page can finish loading before the window is shown (`ready-to-show`), and a window
 * that is not shown yet gets no frames: a screenshot, and Playwright's "stable" check before a click, wait for one.
 * A test that started in that gap timed out after 15 s on the macOS runner. Locally, 19 of 50 launches still had a
 * hidden window when the page had loaded.
 */
async function waitShown(name: string, app: ElectronApplication, page: Page): Promise<void> {
  const started = Date.now();
  let shown: boolean | undefined;
  for (;;) {
    shown = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible());
    if (shown === true || Date.now() - started > WINDOW_SHOWN_TIMEOUT_MS) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  const seen = await page.evaluate(() => ({ visibilityState: document.visibilityState, hidden: document.hidden }));
  trace(name, `window isVisible=${String(shown)} after ${Date.now() - started} ms visibilityState=${seen.visibilityState} hidden=${String(seen.hidden)}`);
  if (shown !== true) throw new Error(`the window was still not shown ${WINDOW_SHOWN_TIMEOUT_MS} ms after the page loaded`);
}

async function launch(tmp: string, baseDir: string, output: string[], mode: EngineMode, extraEnv: FlowOptions["env"], sampleHome: FlowOptions["sampleHome"]): Promise<ElectronApplication> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  // Never inherited from the developer's shell: a test asks for it.
  delete env["TOKAMA_E2E_UPDATE"];
  // The developer's own editor must never open from a test; a flow that needs one sets these itself.
  delete env["VISUAL"];
  delete env["EDITOR"];
  delete env["TOKAMA_SAMPLE_TICK_MS"];
  env["TOKAMA_ENGINE_DIR"] = baseDir;
  if (process.env["TOKAMA_E2E_TIMEZONE"]) env["TZ"] = process.env["TOKAMA_E2E_TIMEZONE"];
  // No Dock icon, no focus: the app stays in the background while the developer works.
  env["TOKAMA_E2E"] = "1";
  // No release notes unless the flow names a folder of them.
  env["TOKAMA_E2E_WHATS_NEW_DIR"] = whatsNewFixture("none");
  // The engine runs its health checks at every ask, not once per 5 s: a click on Check again sees what a test just changed.
  env["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"] = "0";
  Object.assign(env, typeof extraEnv === "function" ? extraEnv(tmp) : extraEnv);
  // The engine keeps its items, its lock and repos.yaml in `~/.tokama`: that is a folder of this test.
  env["HOME"] = homeOf(tmp);
  mkdirSync(env["HOME"], { recursive: true });
  // The sample run has its home and desktop files in its engine dir unless told: by default the test's home folder keeps its repos.yaml and seeds.
  if (sampleHome === "own") delete env["TOKAMA_SAMPLE_HOME"];
  else env["TOKAMA_SAMPLE_HOME"] = join(env["HOME"], ".tokama");
  if (mode === "real") delete env["TOKAMA_SAMPLE"];
  else env["TOKAMA_SAMPLE"] = "1";
  // An absolute folder with nothing in it: the app finds no node to start the engine with.
  if (mode === "unavailable") env["PATH"] = join(tmp, "no-bin");
  if (mode === "history" || mode === "history-only") env["TOKAMA_SAMPLE_HISTORY"] = String(HISTORY_ITEMS);
  else delete env["TOKAMA_SAMPLE_HISTORY"];
  if (mode === "history-only") env["TOKAMA_SAMPLE_ONLY_HISTORY"] = "1";
  else delete env["TOKAMA_SAMPLE_ONLY_HISTORY"];
  // Load the built renderer, never a dev server.
  delete env["ELECTRON_RENDERER_URL"];
  const app = await _electron.launch({
    executablePath: electronPath,
    // Playwright adds --no-sandbox on Linux unless told otherwise; the app runs sandboxed.
    chromiumSandbox: true,
    args: [appDir, `--user-data-dir=${join(tmp, "u")}`],
    env,
    timeout: START_TIMEOUT_MS,
  });
  const child = app.process();
  quitSeen.set(
    child,
    new Promise<true>((seen) => {
      // A tail of the last chunk, so a line split across two reads is found.
      let tail = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        tail = (tail + chunk.toString()).slice(-(QUIT_LINE.length + chunk.length));
        if (tail.includes(QUIT_LINE)) seen(true);
      });
    }),
  );
  child.once("exit", () => exitedAt.set(child, Date.now()));
  if (process.platform === "linux") {
    const links: string[] = [];
    for (const fd of [1, 2]) {
      try {
        links.push(readlinkSync(`/proc/${child.pid}/fd/${fd}`));
      } catch {
        // The process is gone already; the diagnostic then lists no holders.
      }
    }
    outputLinks.set(child, links);
  }
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  // Renderer errors go to the failure output, from the first one on.
  const watch = (page: Page) => {
    page.on("pageerror", (error) => output.push(`renderer error: ${error.message}\n`));
    page.on("console", (message) => {
      if (message.type() === "error") output.push(`renderer console: ${message.text()}\n`);
    });
  };
  app.on("window", watch);
  for (const page of app.windows()) watch(page);
  return app;
}

/** HOME of the app and its engine in a test. */
const homeOf = (tmp: string): string => join(tmp, "h");

/** The engine's lock: in the Tokama home of the test for a real engine, in the engine dir for the sample engine. */
const lockOf = (engineDir: string, tmp: string): string => (basename(engineDir) === "sample" ? join(engineDir, "engine.lock") : join(homeOf(tmp), ".tokama", "engine.lock"));

function sessionOf(app: ElectronApplication, page: Page, engineDir: string, tmp: string, restart: (whileClosed?: () => void) => Promise<Session>): Session {
  const engine = () => readEngine(lockOf(engineDir, tmp));
  return {
    app,
    page,
    tmp,
    home: homeOf(tmp),
    connection: () => page.evaluate(() => (globalThis as unknown as { tokama: TokamaBridge }).tokama.getConnection()),
    engine,
    killEngine: () => {
      const running = engine();
      if (running === undefined) throw new Error("no engine is running: engine.lock is missing");
      process.kill(running.pid, "SIGTERM");
    },
    resize: async (width, height) => {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height), { width, height });
      await page.waitForFunction((size) => window.innerWidth === size, width);
    },
    screenshot: async (name, target) => {
      const dir = join(outDir, "screenshots");
      mkdirSync(dir, { recursive: true });
      await (target ?? page).screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
    },
    restart,
  };
}

/** Waits until the renderer reports "connected"; a "failed" connection ends the wait with its reason. */
async function connected(session: Session): Promise<ConnectionState & { status: "connected" }> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const state = await session.connection();
    if (state.status === "connected") return state;
    if (state.status === "failed") throw new Error(`the renderer reports "failed": ${state.reason}\n${state.logTail.join("\n")}`);
    if (Date.now() > deadline) throw new Error(`the renderer still reports "${state.status}" after ${START_TIMEOUT_MS} ms`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Waits until the renderer reports "connected" or "failed". */
async function settled(session: Session): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const state = await session.connection();
    if (state.status === "connected" || state.status === "failed") return;
    if (Date.now() > deadline) throw new Error(`the renderer still reports "${state.status}" after ${START_TIMEOUT_MS} ms`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Waits until the renderer reports "failed" (the engine could not start). */
async function failed(session: Session): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const state = await session.connection();
    if (state.status === "failed") return;
    if (state.status === "connected") throw new Error('the renderer reports "connected", but no engine should start');
    if (Date.now() > deadline) throw new Error(`the renderer still reports "${state.status}" after ${START_TIMEOUT_MS} ms`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** The pid and engine id in the lock ("<pid> <engineId> <socket>"), when the file exists and the pid is alive. */
function readEngine(lockPath: string): { engineId: string; pid: number } | undefined {
  try {
    const [pidField, engineId] = readFileSync(lockPath, "utf8").trim().split(" ");
    const pid = Number.parseInt(pidField ?? "", 10);
    if (!Number.isInteger(pid) || pid <= 0 || engineId === undefined) return undefined;
    process.kill(pid, 0);
    return { engineId, pid };
  } catch {
    return undefined;
  }
}

/**
 * The pids of the engines of this test: the one in the lock and any started but not yet locked,
 * found by their `--dir` argument (a test can fail between the app starting the engine and the lock).
 */
function engineProcesses(engineDir: string, lockPath: string): number[] {
  const pids = new Set<number>();
  const locked = readEngine(lockPath);
  if (locked !== undefined) pids.add(locked.pid);
  try {
    const found = execFileSync("pgrep", ["-f", "--", `--dir ${engineDir}`], { encoding: "utf8" });
    for (const line of found.split("\n")) if (/^\d+$/.test(line.trim())) pids.add(Number.parseInt(line, 10));
  } catch {
    // pgrep exits with 1 when nothing matches.
  }
  pids.delete(process.pid);
  return [...pids];
}

/** Stops whichever engines the app started; the app is already closed, so none is started again. */
async function stopEngine(engineDir: string, lockPath: string): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const deadline = Date.now() + 5_000;
    for (let pids = engineProcesses(engineDir, lockPath); pids.length > 0 && Date.now() < deadline; pids = engineProcesses(engineDir, lockPath)) {
      for (const pid of pids) {
        try {
          process.kill(pid, signal);
        } catch {
          // Already gone.
        }
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    if (engineProcesses(engineDir, lockPath).length === 0) return;
  }
}

/** What a failed test prints: the app's output, the engine's log, and a screenshot of the window. */
async function report(name: string, tmp: string, engineDir: string, output: string[], page: Page | undefined): Promise<void> {
  const parts = [`--- e2e failure: ${name} ---`];
  if (output.length > 0) parts.push(`--- app output ---\n${output.join("")}`);
  try {
    parts.push(`--- engine.log ---\n${readFileSync(join(engineDir, "engine.log"), "utf8")}`);
  } catch {
    // No log: the app never started an engine.
  }
  if (page !== undefined && !page.isClosed()) {
    const dir = join(outDir, "failures");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`);
    try {
      await page.screenshot({ path, timeout: 5_000 });
      parts.push(`screenshot: ${path}`);
    } catch {
      parts.push("screenshot: not possible");
    }
    parts.push(`--- page text ---\n${await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "(none)")}`);
  }
  process.stderr.write(`${parts.join("\n")}\ntemp dir: ${tmp}\n`);
}

// Locators for the screens the flows use.

export const segment = (page: Page, label: string): Locator => page.locator(".filter-bar .segmented-option", { has: page.locator(".segmented-label", { hasText: new RegExp(`^${label}$`) }) });
export const row = (page: Page, title: string): Locator =>
  page.locator(".pl-row", { has: page.locator(".pl-title").getByText(title, { exact: true }) });
export const group = (page: Page, name: string): Locator => page.locator(`section.pl-group[aria-label="${name}"]`);
export const sidebarRow = (page: Page, name: string): Locator => page.locator(".sb-main", { has: page.getByText(name, { exact: true }) });
export const drawer = (page: Page): Locator => page.locator(".drawer");
/**
 * Opens the item's drawer by a click on its row and takes the pointer off the list. The open drawer
 * narrows the list and makes its rows taller, which puts another row's agent label under the pointer
 * left on the clicked row; that label's tooltip then opens, stays open while the pointer is on it,
 * covers the labels a test hovers next, and takes the first Escape instead of the drawer. The pointer
 * leaves before the list moves, and no tooltip is left open when this returns.
 */
export async function openRow(page: Page, title: string): Promise<void> {
  const target = row(page, title);
  const waiting = (await target.getAttribute("data-state")) === "needs_you";
  await target.click();
  if (waiting) {
    // A row that waits for you opens the full view, not the drawer. The drawer is what this opens: closing the full view brings it back on the item.
    const full = page.locator(".expanded");
    await full.getByRole("heading", { name: title, level: 1 }).waitFor();
    await full.getByRole("button", { name: /^Close full view/ }).click();
  }
  await page.mouse.move(0, 0);
  await drawer(page).getByRole("heading", { name: title }).waitFor();
  await noTooltip(page);
}
/**
 * Waits until no tooltip is open. Not `locator.waitFor({ state: "detached" })`: that throws "strict mode violation" the
 * moment two tooltips exist at once, and two can: a list that moves under a still pointer opens the tooltip of the row
 * it lands on (after 120 ms) while the one it left is still closing (after 200 ms).
 */
export async function noTooltip(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[role="tooltip"]') === null);
}
/**
 * Opens the item in the full view by a click on its row (a row that waits for you), and takes the pointer off the list.
 * No drawer comes before the view.
 */
export async function openFullRow(page: Page, title: string): Promise<void> {
  await row(page, title).click();
  await page.mouse.move(0, 0);
  await page.locator(".expanded").getByRole("heading", { name: title, level: 1 }).waitFor();
  await noTooltip(page);
}
/**
 * Presses Escape once the key can only reach the drawer or the full view: the pointer is off the page
 * and no tooltip is open (an open tooltip takes the first Escape, as `openRow` explains).
 */
export async function pressEscape(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await noTooltip(page);
  await page.keyboard.press("Escape");
}
/**
 * The question wizard opens by itself with the full view of an item that has open questions. Later (Escape) closes it and
 * the decision bar takes its place; this waits for both.
 */
export async function later(page: Page): Promise<void> {
  const wizard = page.locator(".wizard");
  await wizard.waitFor();
  await pressEscape(page);
  await wizard.waitFor({ state: "detached" });
}
/** The titles of all rows on screen, in order. */
export const titles = (page: Page): Promise<string[]> => page.locator(".pl-title").allTextContents();
