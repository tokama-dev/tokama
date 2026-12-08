// Electron main process: one hardened window, and the connection to the engine service through
// @tokama/client. The engine runs detached and keeps running when the app quits.
import { readFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { connect, type EngineInfo, stopEngine, type StopResult } from "@tokama/client";
import { API_VERSION, SHARING_LIST_VERSION, createProcessRunner, launchDetached, defaultEngineDir, ensureSampleBase, engineEndpoint, engineLockPath, err, diagnosticsDirOf, findOnPath, markStoppedByApp, pidAlive, posixEngineProcesses, probeSocket, readEngineLock, resolveToolsPath, sampleEngineDir, type ToolsPath, unmarkStoppedByApp } from "@tokama/core";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, safeStorage, screen, session, shell } from "electron";
import { loadApprover } from "./approver.js";
import { type BridgeEvent, CHANNELS, type NotificationStatus } from "../shared/bridge.js";
import { buildInfoText } from "../shared/build-info.js";
import { applyLayoutPatch, applyNotificationsPatch, type NoteKind } from "../shared/desktop-state.js";
import { aboutInfo, noticesPath } from "./about.js";
import { engineApi, mainQuery } from "./api.js";
import { createAway } from "./away.js";
import { openAttemptFile } from "./attempt-file.js";
import { openReadCopy } from "./read-copy-folder.js";
import { type ConnectionWatch, watchConnection } from "./connection.js";
import { type DesktopStore, desktopStore } from "./desktop-store.js";
import { refuseRemoteDebugging } from "./debug-switches.js";
import { diagnosticsService, saveToFile } from "./diagnostics-send.js";
import { TELEMETRY_URLS } from "./event-batches.js";
import { createReporter, mainErrorReport, rateLimit, rendererErrorReport, rendererGoneKind, rendererUsageReport, type Reporter, runMarker } from "./diagnostics.js";
import { attachTracker, devEngineBuildDirs, engineCommand, engineEnv, engineRuntime, newestBuildAt, readLogTail, sampleFolders, toolsPathInfo } from "./engine.js";
import { showMainWindow } from "./main-window.js";
import { menuTemplate } from "./menu.js";
import { itemsRunningIn, offerMove, shouldOfferMove } from "./move-to-applications.js";
import { fakeUpdateEngine, fakeUpdateMode } from "./testing/update.js";
import { createUpdateController } from "./update/controller.js";
import { linuxUpdateEngine, macUpdateEngine } from "./update/electron-updater.js";
import { checksEnabled, linuxPackageKind } from "./update/gate.js";
import { createInstaller } from "./update/install.js";
import { updateNotesUrl } from "./update/notes.js";
import type { UpdateEngine } from "./update/port.js";
import { createQuitHandler } from "./update/quit.js";
import { runningNow } from "./update/running.js";
import { realTimers, startSchedule } from "./update/schedule.js";
import { bakedFeedUrl, lockDownUpdaterSession } from "./update/session.js";
import { pickRepoFolder } from "./folder.js";
import { BANNER_SOUND, createNotifier } from "./notifier.js";
import { runSoundCheck } from "./sound-check.js";
import { createFocusProbe } from "./sound/focus.js";
import { fileUnder, soundFileName, soundsDir } from "./sound/files.js";
import { playRequestHandler } from "./sound/play-request.js";
import { playerFor, recordingPlayer, type SoundPlayer } from "./sound/player.js";
import { appIcons, LINUX_DEV_DESKTOP_NAME } from "./icon.js";
import { recordingShow, systemNotifications } from "./system-notification.js";
import { openWorkflowFile, showWorkflowFile } from "./workflow-file.js";
import { editorService } from "./editor/open-in-editor.js";
import { editorPlatformFor, resolveEditorProgram, systemEditorFiles } from "./editor/platform.js";
import { notesDir, pathExists, whatsNewService } from "./whats-new.js";
import { fitBounds, trackWindow } from "./window-state.js";
import { backgroundModeEnabled, DOCS_URL, devServerUrl, e2eEnabled, guardedHandler, isAppUrl, isDevToolsUrl, notificationSettingsUrl, sampleEngineEnabled, secureWebPreferences, telemetryEnabled, telemetryUrls, websiteHref } from "./policy.js";
import { quitOnSignals } from "./quit-signals.js";
import { sharingSender } from "./sharing-send.js";
import type { UpdateState } from "../shared/update.js";

const rendererDir = join(import.meta.dirname, "..", "renderer");
const preloadPath = join(import.meta.dirname, "..", "preload", "index.cjs");
const devServer = devServerUrl(process.env["ELECTRON_RENDERER_URL"], app.isPackaged);
const isAppPage = (url: string) => isAppUrl(url, rendererDir, devServer);
// Dev only: `pnpm dev:sample` sets TOKAMA_SAMPLE=1 to start the engine's fake mode with sample data;
// `pnpm dev` runs the real engine on ~/.tokama.
const sample = sampleEngineEnabled(process.env["TOKAMA_SAMPLE"], app.isPackaged);
// UI tests only: the harness sets TOKAMA_E2E=1 so the app never takes focus from the developer.
const background = backgroundModeEnabled(process.env["TOKAMA_E2E"], app.isPackaged, process.platform);
// UI tests, on every platform: notifications go to a list the test reads, never to the system.
const recordNotifications = e2eEnabled(process.env["TOKAMA_E2E"], app.isPackaged);
// UI tests only: a stand-in for the updater, so a test can walk through an update without a feed.
const fakeUpdate = e2eEnabled(process.env["TOKAMA_E2E"], app.isPackaged) ? fakeUpdateMode(process.env["TOKAMA_E2E_UPDATE"]) : undefined;

// UI tests only: says on stdout that the app's own quit is done. The Electron process needs more
// time to end on a loaded machine (seconds, also for an empty app), so the harness times the quit and not the exit.
if (recordNotifications) {
  // A harness that is gone must not turn the write into an error of the main process.
  process.stdout.on("error", () => undefined);
  app.on("quit", () => process.stdout.write("tokama-e2e: quit\n"));
}

/** Registers a bridge channel; it answers app pages only. */
function handle(channel: string, fn: (...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, guardedHandler(isAppPage, fn));
}

app.enableSandbox();

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  // No window opens. A link to the product site or one of its docs pages goes to the system browser.
  contents.setWindowOpenHandler(({ url }) => {
    const href = websiteHref(url);
    if (href !== undefined) void shell.openExternal(href);
    return { action: "deny" };
  });
});

function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !(isAppPage(details.url) || isDevToolsUrl(details.url)) }));
}

/** Pushes a message to every window; each loads only the app's own pages. */
function send(channel: string, message: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, message);
}

// The PATH the engine starts with, read once per app run. A packaged app started from the Finder
// has only the system folders on its PATH, so it asks the user's login shell; development keeps
// the PATH it was started with, and starts no shell.
let toolsPathRead: Promise<ToolsPath> | undefined;
// The answer once it is in, for callers that must not wait for it.
let toolsPathValue: ToolsPath | undefined;
function toolsPath(): Promise<ToolsPath> {
  toolsPathRead ??= (
    app.isPackaged
      ? resolveToolsPath({ platform: process.platform, shell: userShell(), inheritedPath: process.env["PATH"], home: homedir() })
      : Promise.resolve<ToolsPath>({ path: process.env["PATH"], source: "inherited" })
  ).then((read) => (toolsPathValue = read));
  return toolsPathRead;
}
// Whether the connected engine was already running, which then has its own PATH; told at every connect.
const attach = attachTracker();

/** The login shell of this account; `os.userInfo` throws on some systems, then $SHELL is used. */
function userShell(): string | undefined {
  try {
    const shell = userInfo().shell;
    if (shell) return shell;
  } catch {
    // Fall through to $SHELL.
  }
  return process.env["SHELL"];
}

// A sample run owns its engine dir, its home and its desktop files: none is below the real ~/.tokama,
// so a killed sample app cannot make the installed app record a crash, and cannot change its settings.
const sampleDir = sampleEngineDir(process.env, tmpdir(), process.getuid?.() ?? "user");
const sampleOwn = sampleFolders(process.env, sampleDir);
const tokamaHome = sample ? sampleOwn.home : join(homedir(), ".tokama");
/** The folder of desktop.json and desktop.running. */
const desktopStateDir = sample ? sampleOwn.state : tokamaHome;

/** Where this app's engine lives: one dir for both sides, its lock file (in the home for the real engine), and its log. */
function engineLocation() {
  const dir = sample ? sampleDir : defaultEngineDir(process.env, homedir());
  const endpoint = engineEndpoint(dir);
  return { dir, lockPath: engineLockPath({ dir, home: tokamaHome, sample }), logPath: endpoint.ok ? endpoint.value.logPath : join(dir, "engine.log") };
}

/**
 * Stops this app's own engine (the older one found, or the one an update replaces); the engine of
 * another home is left alone. Always allowed to signal it after it was asked: `ifIdle` decides
 * whether that may interrupt running items.
 */
function stopAppEngine(request: { readonly engineId: string | undefined; readonly engine: EngineInfo | undefined; readonly ifIdle: boolean }): Promise<StopResult> {
  return stopEngine({
    lockPath: engineLocation().lockPath,
    ...(request.engineId !== undefined && { expectedEngineId: request.engineId }),
    ...(request.engine !== undefined && { engine: request.engine }),
    ifIdle: request.ifIdle,
    force: true,
    signal: posixEngineProcesses.signal,
    // A killed engine cannot end cleanly; the note tells the next engine, also after an update restarts the app, that this was no crash.
    beforeKill: (pid) => {
      // A note that cannot be written must not stop the update: the kill goes ahead and is recorded as a crash.
      try {
        const dir = diagnosticsDirOf(sample ? engineLocation().dir : tokamaHome);
        if (!markStoppedByApp(dir, pid, Date.now())) console.warn("the stopped-by-app note could not be written");
        return () => unmarkStoppedByApp(dir);
      } catch (error) {
        console.warn("the stopped-by-app note failed:", error);
        return undefined;
      }
    },
  });
}

function startWatch(onConnected: () => void, onItemEvent: (event: BridgeEvent["event"]) => void): ConnectionWatch {
  // One dir for both sides: the client gets it directly, the engine as `--dir`, since the
  // engine's reduced env has no TOKAMA_ENGINE_DIR to find it by itself.
  const { dir, lockPath, logPath } = engineLocation();
  // In development the engine is the checkout's built apps/engine/dist on the node found on PATH;
  // a packaged app runs the Node and the engine bundle it ships.
  const runtime = engineRuntime({ platform: process.platform, isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath, path: process.env["PATH"] });
  // The shell is asked now, while the window loads; the first connect waits for the answer.
  const start = toolsPath().then((tools) => engineCommand({ ...runtime, dir, ...(!sample && { home: tokamaHome }), env: engineEnv(process.env, tools, sample), sample }));
  // The key that signs approvals and Finish actions; its public half goes to each engine this app starts.
  const approver = loadApprover({ userData: app.getPath("userData"), store: safeStorage, platform: process.platform, isPackaged: app.isPackaged, log: (message) => console.warn(message) });
  return watchConnection({
    connect: async () => {
      const command = await start;
      if (!command.ok) return err({ code: "start_failed" as const, message: command.error });
      const lock = readEngineLock(lockPath);
      attach.connecting(lock !== undefined && (await probeSocket(lock.socketPath)) === "alive");
      return connect({ dir, lockPath, start: command.value, approver: await approver });
    },
    apiVersion: API_VERSION,
    // A packaged app compares releases. A dev app (0.0.0) compares when the engine's files were built,
    // with a dev engine only; the sample engine is built from the same files.
    ...(app.isPackaged ? { appVersion: app.getVersion() } : { newestBuildAt: () => newestBuildAt(devEngineBuildDirs(runtime.entry)) }),
    // Only this app's own engine for this dir is stopped.
    stopEngine: stopAppEngine,
    olderLock: () => {
      const lock = readEngineLock(lockPath);
      return { lockPath, ...(lock !== undefined && { pid: lock.pid, engineId: lock.engineId }) };
    },
    logPath,
    readLogTail: (path) => readLogTail(path),
    onState: (state) => {
      send(CHANNELS.connectionChanged, state);
      if (state.status === "connected") onConnected();
    },
    onEvent: (event) => {
      send(CHANNELS.event, event);
      onItemEvent(event.event);
    },
  });
}

// A dev run is Electron's own binary with no installed entry; its own name keeps it apart from an installed Tokama.
if (process.platform === "linux" && !app.isPackaged) app.setDesktopName(LINUX_DEV_DESKTOP_NAME);
const icons = appIcons(process.platform, app.getAppPath(), app.isPackaged, process.resourcesPath);

const WINDOW = { width: 1200, height: 800, minWidth: 720, minHeight: 480 } as const;

function createWindow(store: DesktopStore, reporter: Reporter): BrowserWindow {
  const saved = store.get().window;
  // The remembered place, moved onto a display that is there now.
  const placement = fitBounds(saved.bounds, screen.getAllDisplays().map((display) => display.workArea), screen.getPrimaryDisplay().workArea, WINDOW);
  const window = new BrowserWindow({
    ...placement,
    minWidth: WINDOW.minWidth,
    minHeight: WINDOW.minHeight,
    title: "Tokama",
    backgroundColor: "#0B0F17",
    show: false,
    ...(icons.window === undefined ? {} : { icon: icons.window }),
    webPreferences: { ...secureWebPreferences(preloadPath), ...(background ? { backgroundThrottling: false } : {}) },
  });
  trackWindow(window, store);
  window.on("unresponsive", () => reporter.report({ type: "warning", source: "renderer", code: "renderer_unresponsive" }));
  if (background) {
    // A background test run never takes focus and shows nothing: the window is on screen but almost fully transparent
    // and click-through, and never active. Not exactly 0: a fully transparent window may count as hidden to the
    // occlusion tracking, which stops its animations. A window that was never ordered in seems to get no frames on the macOS
    // runner at times: animations and screenshots stalled for seconds. Maximizing or full-screening would show
    // it for real, so they are left out.
    window.setOpacity(0.01);
    window.setIgnoreMouseEvents(true);
    window.once("ready-to-show", () => window.showInactive());
  } else {
    window.once("ready-to-show", () => {
      // Maximizing shows a window at once, so it waits until the page is ready.
      if (saved.maximized) window.maximize();
      if (saved.fullscreen) window.setFullScreen(true);
      window.show();
    });
  }
  if (devServer !== undefined) void window.loadURL(devServer.href);
  else void window.loadFile(join(rendererDir, "index.html"));
  return window;
}

/** Brings a window to the front, restoring it when minimized. A background test run never takes focus. */
function showWindow(window: BrowserWindow): void {
  if (background) return;
  if (window.isMinimized()) window.restore();
  window.show();
  app.focus({ steal: true });
  window.focus();
}

// One app process per user when packaged, so two windows never run two updaters. Development and the UI tests start many.
// A sound check starts no engine and takes no lock, so it runs beside an app that is already open.
const soundCheck = app.isPackaged && process.argv.includes("--sound-check");
const primary = !refuseRemoteDebugging(app) && (!app.isPackaged || soundCheck || app.requestSingleInstanceLock());
if (!primary) app.quit();
// Set once the app is ready: shows the main window, making it again when it was closed.
let showMain: (() => void) | undefined;
app.on("second-instance", () => showMain?.());

/** Unfinished items of the engine that runs in this engine dir: 0 when there is none, undefined when that could not be told. */
function itemsRunningInApplications(): Promise<number | undefined> {
  const { dir, lockPath } = engineLocation();
  // No start: this only asks an engine that already runs.
  return itemsRunningIn({ connect: () => connect({ dir, lockPath }) });
}

const readOrUndefined = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * The updater this run uses: a test's stand-in when a UI test asks, the real one for a packaged
 * Mac in Applications or an installed Linux .deb or .rpm, none otherwise (`reason` then says why, for About). The real one gets its
 * network session locked down before anything is asked of it.
 */
function updateSetup(): { readonly engine?: UpdateEngine; readonly reason: Extract<UpdateState, { status: "unavailable" }>["reason"] } {
  if (fakeUpdate !== undefined) return { engine: fakeUpdateEngine(fakeUpdate, { outDir: app.getPath("userData"), quit: () => app.quit() }), reason: "development" };
  const linuxPackage = process.platform === "linux" ? linuxPackageKind(readOrUndefined(join(process.resourcesPath, "package-type"))) : undefined;
  const gate = checksEnabled({ platform: process.platform, isPackaged: app.isPackaged, inApplications: () => app.isInApplicationsFolder(), linuxPackage: () => linuxPackage });
  if (!gate.ok) return { reason: gate.reason };
  try {
    const feedUrl = bakedFeedUrl(join(process.resourcesPath, "app-update.yml"));
    // The Linux check needs the feed's address to fetch the signed feed file from.
    if (linuxPackage !== undefined && feedUrl === undefined) return { reason: "development" };
    const real = linuxPackage !== undefined && feedUrl !== undefined ? linuxUpdateEngine(linuxPackage, feedUrl) : macUpdateEngine();
    lockDownUpdaterSession(real.session(), feedUrl);
    return { engine: real.engine, reason: "development" };
  } catch (error) {
    // An updater that cannot start must not take the app with it.
    console.error("updates are off:", error);
    return { reason: "development" };
  }
}

/** The folder of the sound files and the player that plays them; the player is silent on Windows. */
function soundPlayer(): SoundPlayer {
  const packaged = app.isPackaged;
  const soundsFolder = soundsDir({ packaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() });
  return playerFor(process.platform, {
    makeRunner: () => createProcessRunner(),
    findProgram: (name) => findOnPath(name, process.env),
    themeFile: (path) => fileUnder("/usr/share/sounds", path),
    audioEnv: Object.fromEntries(["XDG_RUNTIME_DIR", "PULSE_SERVER"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
    soundsDir: soundsFolder,
    beep: () => shell.beep(),
  });
}

/** The name of the bundled sound file of a kind, for a packaged Mac; the system plays it from the app bundle. */
const bundledSoundName = (kind: NoteKind): string => soundFileName(kind);

void app.whenReady().then(async () => {
  if (!primary) return;
  if (soundCheck) {
    app.dock?.hide();
    const player = soundPlayer();
    await runSoundCheck({
      show: systemNotifications().show,
      play: (kind) => player.play(kind, "tokama"),
      bundledName: bundledSoundName,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.log(line),
    });
    app.exit(0);
    return;
  }
  // Before anything starts an engine: a packaged app outside Applications asks to move there, and quits either way.
  if (shouldOfferMove({ platform: process.platform, isPackaged: app.isPackaged, inApplications: () => app.isInApplicationsFolder() })) {
    await offerMove({
      ask: async (question) => (await dialog.showMessageBox({ type: "question", ...question, defaultId: 0, cancelId: 1 })).response,
      askSync: (question) => dialog.showMessageBoxSync({ type: "question", ...question, defaultId: 0, cancelId: 1 }),
      moveToApplicationsFolder: (options) => app.moveToApplicationsFolder(options),
      showErrorBox: (title, content) => dialog.showErrorBox(title, content),
      itemsRunningInApplications,
    });
    app.quit();
    return;
  }
  if (background) app.dock?.hide();
  if (icons.dock !== undefined) app.dock?.setIcon(icons.dock);
  hardenSession();
  // Before the first write below: the per-user folder of a sample run in the temp folder must be this user's private folder.
  const sampleBase = sample ? ensureSampleBase(process.env, tmpdir(), process.getuid?.() ?? "user") : undefined;
  if (sampleBase !== undefined && !sampleBase.ok) {
    dialog.showErrorBox("Tokama sample mode", sampleBase.error.message);
    app.quit();
    return;
  }
  const desktopFile = join(desktopStateDir, "desktop.json");
  // Asked before the store reads the file: without a file this is a first install, not an update.
  const desktopExisted = pathExists(desktopFile);
  const store = desktopStore(desktopFile, { onError: (error) => console.error("could not save desktop.json:", error) });
  handle(CHANNELS.getDesktopState, () => store.get());
  handle(CHANNELS.saveLayout, (patch) => store.update((state) => applyLayoutPatch(state, patch)));
  // Release notes: read once now; the window asks for them when it has loaded.
  const whatsNew = whatsNewService({
    store,
    dir: notesDir({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), e2e: process.env["TOKAMA_E2E"], override: process.env["TOKAMA_E2E_WHATS_NEW_DIR"] }),
    appVersion: app.getVersion(),
    fileExisted: desktopExisted,
    log: (message) => console.error(message),
  });
  handle(CHANNELS.getWhatsNew, () => whatsNew.info());
  handle(CHANNELS.closeWhatsNew, (version, what) => whatsNew.close(version, what));
  // Away: the window losing the front, a lock or a sleep starts it, and the way back ends it. Unlocking
  // or waking counts as back only when the window is in front, since the user may be in another app.
  const away = createAway({ store, now: () => Date.now(), onChange: (info) => send(CHANNELS.awayChanged, info) });
  away.start();
  const windowInFront = () => BrowserWindow.getAllWindows().some((window) => window.isFocused());
  const backIfInFront = () => {
    if (windowInFront()) away.back();
  };
  app.on("browser-window-blur", () => away.left());
  app.on("browser-window-focus", () => away.back());
  powerMonitor.on("suspend", () => away.left());
  powerMonitor.on("lock-screen", () => away.left());
  powerMonitor.on("resume", backIfInFront);
  powerMonitor.on("unlock-screen", backIfInFront);
  handle(CHANNELS.getAway, () => away.info());
  handle(CHANNELS.closeAway, () => away.close());
  // Diagnostics: reports wait for the engine, and go out once it answers. An engine that does not
  // know the command (an older one still running) refuses it, and the report is dropped.
  let engineClient: () => ReturnType<ConnectionWatch["client"]> = () => undefined;
  const reporter = createReporter(async (report) => {
    const client = engineClient();
    if (client === undefined) return "retry";
    const reply = await client.command({ type: "report_diagnostic", report, appVersion: app.getVersion() });
    return reply.ok ? "sent" : reply.error.code === "disconnected" ? "retry" : "dropped";
  });
  process.on("uncaughtExceptionMonitor", (error, origin) => reporter.report(mainErrorReport(error, origin === "unhandledRejection" ? "unhandled_rejection" : "uncaught")));
  const marker = runMarker(join(desktopStateDir, "desktop.running"), process.pid, pidAlive);
  if (marker.crashedBefore) reporter.report({ type: "crash", source: "desktop", kind: "unclean_exit" });
  app.on("render-process-gone", (_event, _contents, details) => {
    const kind = rendererGoneKind(details.reason);
    if (kind !== undefined) reporter.report({ type: "crash", source: "renderer", kind });
  });
  const rendererReports = rateLimit(20, 60_000);
  handle(CHANNELS.reportError, (input) => {
    const report = rendererErrorReport(input);
    if (report !== undefined && rendererReports()) reporter.report(report);
  });
  const rendererUsage = rateLimit(120, 60_000);
  handle(CHANNELS.countUsage, (input) => {
    const report = rendererUsageReport(input);
    if (report !== undefined && rendererUsage()) reporter.report(report);
  });
  // Sounds: a test run records what it would play, and never makes a sound.
  const player = recordNotifications ? recordingPlayer() : soundPlayer();
  const focusProbe = createFocusProbe({ idleState: () => powerMonitor.getSystemIdleState(1) });
  handle(CHANNELS.playSound, playRequestHandler(player, rateLimit(20, 10_000)));
  // Notifications: told about every item update, and it learns the open items again on each connect.
  const system = recordNotifications ? undefined : systemNotifications();
  const notifier = createNotifier({
    play: (kind, set) => player.play(kind, set),
    // macOS and Linux have a player; elsewhere the system's own banner sound is the only sound there is.
    bannerSound: process.platform === "darwin" || process.platform === "linux" ? BANNER_SOUND : "bundled",
    bundledSound: (kind, set) => (app.isPackaged && process.platform === "darwin" && set === "tokama" ? bundledSoundName(kind) : undefined),
    // A test run has no screen to lock, and the real probe would make its result depend on the machine.
    focus: recordNotifications ? async () => "unknown" : () => focusProbe.state(),
    hint: { shown: () => store.get().notificationHintShown, markShown: () => store.update((state) => ({ ...state, notificationHintShown: true })) },
    settings: () => store.get().notifications,
    windowFocused: () => BrowserWindow.getAllWindows().some((window) => window.isFocused()),
    board: async () => {
      const reply = await engineClient()?.query({ type: "board" });
      return reply?.ok ? reply.data.items : undefined;
    },
    setup: async () => {
      const reply = await engineClient()?.query({ type: "setup" });
      return reply?.ok ? reply.data : undefined;
    },
    show: system?.show ?? recordingShow(),
    open: (itemId) => openItem(itemId),
    now: () => Date.now(),
    platform: process.platform,
  });
  handle(CHANNELS.notificationStatus, (): NotificationStatus => ({
    blocked: system?.blocked() ?? false,
    canOpenSettings: notificationSettingsUrl(process.platform) !== undefined,
    soundPlayerMissing: player.playerMissing(),
  }));
  const testAllowed = rateLimit(5, 10_000);
  handle(CHANNELS.sendTestNotification, () => (testAllowed() ? notifier.sendTest() : undefined));
  handle(CHANNELS.openNotificationSettings, async () => {
    const url = notificationSettingsUrl(process.platform);
    if (url !== undefined && !recordNotifications) await shell.openExternal(url);
  });
  // A click on a notification or on Help > Get started: the window comes to the front (made again
  // if it was closed, as on macOS) and is told what to open. The renderer is told once its page has loaded.
  const tellWindow = (channel: string, ...message: unknown[]) => {
    const existing = BrowserWindow.getAllWindows()[0];
    const window = existing ?? createWindow(store, reporter);
    showWindow(window);
    const tell = () => window.webContents.send(channel, ...message);
    // A window made just now is told once its page has loaded, whatever its loading state says yet.
    if (existing === undefined || window.webContents.isLoading()) window.webContents.once("did-finish-load", tell);
    else tell();
  };
  const openItem = (itemId: string) => tellWindow(CHANNELS.openItem, itemId);
  handle(CHANNELS.saveNotifications, (patch) => store.update((state) => applyNotificationsPatch(state, patch)));
  handle(CHANNELS.viewedItem, (itemId) => notifier.setViewedItem(typeof itemId === "string" && itemId.length <= 200 ? itemId : undefined));
  // Usage sharing: where this run may post (the packaged app's addresses, or a loopback test server
  // in a development build), and the sender that posts by itself while the answer is Share.
  const telemetry = { enabled: telemetryEnabled(process.env["TOKAMA_TELEMETRY"]), urls: telemetryUrls(process.env["TOKAMA_TELEMETRY_URL"], app.isPackaged, TELEMETRY_URLS) };
  const sharing = sharingSender({
    client: () => engineClient(),
    urls: telemetry.urls,
    enabled: telemetry.enabled,
    log: (message) => console.warn(message),
  });
  const watch = startWatch(() => {
    // At every connect, so a restarted engine learns the client and the app version too; the engine counts nothing for it.
    reporter.report({ type: "usage", action: "app_start" });
    void reporter.flush();
    void notifier.resync();
    sharing.connected();
  }, (event) => notifier.onEvent(event));
  engineClient = () => watch.client();
  handle(CHANNELS.getConnection, () => watch.state());
  handle(CHANNELS.retryConnection, () => watch.retry());
  handle(CHANNELS.restartEngine, () => watch.restartEngine());
  const api = engineApi(() => watch.client(), undefined, (work) => sharing.deleting(work));
  handle(CHANNELS.query, (query) => api.query(query));
  handle(CHANNELS.command, (command) => api.command(command));
  // The Diagnostics page. Send all posts to the app's own address; a development build posts nowhere
  // unless a local test server is named. The save dialog is looked up on each call, so the UI flow tests can stand in for it.
  const diagnostics = diagnosticsService({
    client: () => watch.client(),
    // TOKAMA_TELEMETRY=0 means nothing is posted, Send all included.
    urls: telemetry.enabled ? telemetry.urls : undefined,
    saveFile: (text) => saveToFile(text, (options) => {
      const window = BrowserWindow.getFocusedWindow();
      return window === null ? dialog.showSaveDialog(options) : dialog.showSaveDialog(window, options);
    }, new Date()),
  });
  handle(CHANNELS.loadDiagnostics, () => diagnostics.load());
  handle(CHANNELS.sendDiagnostics, (ids) => diagnostics.send(ids));
  handle(CHANNELS.saveDiagnostics, (ids) => diagnostics.save(ids));
  handle(CHANNELS.getSharing, () => ({ available: telemetry.enabled, listVersion: SHARING_LIST_VERSION }));
  handle(CHANNELS.setSharing, (answer, options) => {
    const forget = typeof options === "object" && options !== null && (options as { forget?: unknown }).forget === true;
    return answer === "share" || answer === "dont_share" ? sharing.setAnswer(answer, { forget }) : { ok: false, reason: "failed" };
  });
  handle(CHANNELS.sendSharingNow, () => sharing.sendNow());
  handle(CHANNELS.resetSupportId, () => sharing.resetSupportId());
  handle(CHANNELS.includeEarlier, () => sharing.includeEarlier());
  handle(CHANNELS.getSharingStatus, () => sharing.status());
  handle(CHANNELS.stopCrashPrompt, () => store.update((state) => ({ ...state, askAfterCrash: false })));
  // Looked up on each call, so the UI flow tests can stand in for the native picker.
  handle(CHANNELS.pickFolder, () => pickRepoFolder((options) => {
    const window = BrowserWindow.getFocusedWindow();
    return window === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(window, options);
  }, store));
  // shell.openPath is looked up on each call too, so the UI flow tests can stand in for the editor.
  const ownQuery = mainQuery(() => watch.client());
  // The editor of Open in your editor. The dialog, shell.openPath and the launcher are looked up on each call, so the UI flow tests can stand in for them.
  const editors = editorService({
    platform: editorPlatformFor(process.platform, systemEditorFiles(homedir())),
    store,
    env: async () => ({ ...process.env, PATH: (await toolsPath()).path }),
    resolveProgram: (program, path) => resolveEditorProgram(program, path),
    query: ownQuery,
    launch: (launch) => launchDetached(launch),
    openPath: (path) => shell.openPath(path),
    reveal: (path) => shell.showItemInFolder(path),
    chooseApp: async (chooser) => {
      const options = { title: "Choose an app", properties: ["openFile" as const], defaultPath: chooser.folder, ...(chooser.extensions === undefined ? {} : { filters: [{ name: "Apps", extensions: [...chooser.extensions] }] }) };
      const window = BrowserWindow.getFocusedWindow();
      const result = await (window === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(window, options));
      return result.canceled ? undefined : result.filePaths[0];
    },
  });
  handle(CHANNELS.getEditors, () => editors.choices());
  handle(CHANNELS.openInEditor, (request) => editors.open(request));
  handle(CHANNELS.openWorkflowFile, (name) => openWorkflowFile(name, { api, tokamaHome, openPath: (path) => editors.openFile(path) }));
  handle(CHANNELS.showWorkflowFile, (name) => showWorkflowFile(name, { api, tokamaHome, showItemInFolder: (path) => shell.showItemInFolder(path) }));
  handle(CHANNELS.openAttemptFile, (name) => openAttemptFile(name, { query: ownQuery, tokamaHome, openPath: (path) => shell.openPath(path) }));
  handle(CHANNELS.openReadCopy, (name) => openReadCopy(name, { query: ownQuery, openPath: (path) => shell.openPath(path) }));
  const about = () => {
    return aboutInfo({
      version: app.getVersion(),
      build: __BUILD__,
      apiVersion: API_VERSION,
      tokamaHome,
      lockPath: engineLocation().lockPath,
      platform: process.platform,
      arch: process.arch,
      versions: process.versions,
    });
  };
  handle(CHANNELS.getAboutInfo, about);
  handle(CHANNELS.getToolsPath, async () => toolsPathInfo(await toolsPath(), attach.attached()));
  // Without the Tools PATH line while the shell is still being read: the copy does not wait for it.
  handle(CHANNELS.copyBuildInfo, () => clipboard.writeText(buildInfoText(about(), watch.state().status, toolsPathValue === undefined ? undefined : toolsPathInfo(toolsPathValue, attach.attached()))));
  handle(CHANNELS.showDataFolder, async () => {
    const message = await shell.openPath(tokamaHome);
    return message === "" ? { ok: true } : { ok: false, message };
  });
  handle(CHANNELS.openNotices, async () => {
    const message = await shell.openPath(noticesPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() }));
    return message === "" ? { ok: true } : { ok: false, message };
  });
  // Updates. The engine of the updater is the real one when this run may check, a test's stand-in
  // when a UI test asks, and none otherwise. Nothing installs by itself: the install runs on a
  // click on Restart now, or when the user quits and nothing runs.
  const updater = updateSetup();
  const updateEngine = updater.engine;
  const updates =
    updateEngine === undefined
      ? undefined
      : createUpdateController({
          engine: updateEngine,
          initial: { status: "idle" },
          now: () => Date.now(),
          // A test's stand-in pretends to be an older release, so it can be told to be below the minimum.
          appVersion: fakeUpdate === undefined ? app.getVersion() : "0.1.0",
          onChange: (state) => send(CHANNELS.updateChanged, state),
          report: (code) => reporter.report({ type: "warning", source: "desktop", code }),
        });
  const engineRunningNow = () =>
    runningNow({
      // No start: this only asks an engine that already runs.
      connect: () => {
        const { dir, lockPath } = engineLocation();
        return connect({ dir, lockPath });
      },
    });
  const updateState = (): UpdateState => updates?.state() ?? { status: "unavailable", reason: updater.reason };
  handle(CHANNELS.getUpdate, updateState);
  handle(CHANNELS.checkForUpdates, () => updates?.check());
  // The address is built from the update's own version; the window sends nothing.
  handle(CHANNELS.openUpdateNotes, async () => {
    const url = updateNotesUrl(updateState());
    if (url !== undefined) await shell.openExternal(url);
  });
  const installUpdate =
    updates === undefined || updateEngine === undefined
      ? undefined
      : createInstaller({
          state: updates.state,
          dispatch: updates.dispatch,
          runningNow: engineRunningNow,
          suspendWatch: () => watch.suspend(),
          resumeWatch: () => watch.resume(),
          // Only an idle engine is stopped: it refuses if an item started since the count.
          stopEngine: (request) => stopAppEngine({ ...request, ifIdle: true }),
          quitAndInstall: (relaunch) => updateEngine.quitAndInstall(relaunch),
          quitApp: () => app.quit(),
          watchInstallError: updates.watchInstallError,
          reportFailure: () => updates.warn("update_install_failed"),
          now: () => Date.now(),
          after: realTimers.after,
        });
  handle(CHANNELS.installUpdate, () => installUpdate?.({ relaunch: true }) ?? { ok: false, reason: "not_ready" });
  let stopSchedule: () => void = () => undefined;
  if (updates !== undefined) {
    // A test's stand-in has no feed to wait for: it checks at once.
    if (fakeUpdate === undefined) stopSchedule = startSchedule(() => updates.check());
    else setTimeout(() => void updates.check(), 0);
  }
  const onBeforeQuit = createQuitHandler({
    state: updateState,
    // On Linux the install asks for the system password, which only a click on Restart now may start.
    installOnQuit: process.platform !== "linux",
    install: (options) => installUpdate?.(options) ?? Promise.resolve({ ok: false, reason: "not_ready" }),
    quit: () => app.quit(),
    teardown: () => {
      // First, so that a kill that comes during the rest of the teardown does not look like a crash.
      marker.clear();
      stopSchedule();
      // Quitting is leaving: the next start measures the time away from here.
      away.left();
      store.flush();
      void sharing.stop();
      void watch.close();
    },
  });
  app.on("before-quit", (event) => onBeforeQuit(event));
  // After ready on purpose: Electron installs its own signal handler during start-up, and this one must replace it.
  quitOnSignals(process, () => app.quit());
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(process.platform, { openGetStarted: () => tellWindow(CHANNELS.openGetStarted), openDocs: () => void shell.openExternal(DOCS_URL) })));
  createWindow(store, reporter);
  showMain =() => showMainWindow({ windows: () => BrowserWindow.getAllWindows(), create: () => createWindow(store, reporter), show: showWindow });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(store, reporter);
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
