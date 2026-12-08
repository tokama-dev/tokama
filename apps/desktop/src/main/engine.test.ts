import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { sampleEngineDir } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { desktopStore } from "./desktop-store.js";
import { runMarker } from "./diagnostics.js";
import { attachTracker, devEngineBuildDirs, engineCommand, engineEnv, engineRuntime, findExecutable, newestBuildAt, readLogTail, sampleFolders, toolsPathInfo } from "./engine.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-desktop-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("devEngineBuildDirs", () => {
  it("names the engine's dist and core's dist of the same checkout", () => {
    expect(devEngineBuildDirs("/work/tokama/apps/engine/dist/main.js")).toEqual(["/work/tokama/apps/engine/dist", "/work/tokama/packages/core/dist"]);
  });
});

describe("newestBuildAt", () => {
  const touch = (path: string, seconds: number) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    utimesSync(path, seconds, seconds);
  };

  it("is the newest .js file under all the folders, however deep, and ignores other files", () => {
    touch(join(dir, "engine", "main.js"), 100);
    touch(join(dir, "engine", "deep", "er", "x.js"), 300);
    touch(join(dir, "core", "index.js"), 200);
    touch(join(dir, "core", "index.d.ts"), 900);
    touch(join(dir, "core", "tsconfig.tsbuildinfo"), 900);
    expect(newestBuildAt([join(dir, "engine"), join(dir, "core")])).toBe(300_000);
  });

  it("is undefined with no .js file, and when a folder cannot be read", () => {
    touch(join(dir, "core", "index.d.ts"), 900);
    expect(newestBuildAt([join(dir, "core")])).toBeUndefined();
    expect(newestBuildAt([join(dir, "missing")])).toBeUndefined();
    touch(join(dir, "engine", "main.js"), 100);
    expect(newestBuildAt([join(dir, "engine"), join(dir, "missing")])).toBeUndefined();
  });
});

describe("findExecutable", () => {
  it("returns the first executable file in an absolute PATH entry", () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, "node"), "not executable");
    writeFileSync(join(b, "node"), "#!/bin/sh\n");
    chmodSync(join(b, "node"), 0o755);
    expect(findExecutable("node", [a, b].join(delimiter))).toBe(join(b, "node"));
  });

  it("skips relative entries and directories, and returns undefined when nothing fits", () => {
    mkdirSync(join(dir, "node"));
    expect(findExecutable("node", [".", "bin", dir].join(delimiter))).toBeUndefined();
    expect(findExecutable("node", undefined)).toBeUndefined();
  });
});

describe("engineEnv", () => {
  const parent = { PATH: "/usr/bin:/bin", HOME: "/Users/a", SSH_AUTH_SOCK: "/tmp/agent", ANTHROPIC_API_KEY: "sk-secret", TOKAMA_SAMPLE_HISTORY: "200", ELECTRON_RUN_AS_NODE: "1" };
  const login = { path: "/opt/homebrew/bin:/Users/a/.local/bin:/usr/bin", source: "login-shell" as const, shell: "zsh" };

  it("gives the engine the tools PATH in place of the inherited one", () => {
    expect(engineEnv(parent, login, false)).toEqual({ PATH: login.path, HOME: "/Users/a", SSH_AUTH_SOCK: "/tmp/agent" });
  });

  it("keeps the inherited PATH without a tools PATH, or when it has none", () => {
    const today = { PATH: "/usr/bin:/bin", HOME: "/Users/a", SSH_AUTH_SOCK: "/tmp/agent" };
    expect(engineEnv(parent, undefined, false)).toEqual(today);
    expect(engineEnv(parent, { path: undefined, source: "inherited" }, false)).toEqual(today);
  });

  it("still drops relative entries and tool folders from the tools PATH", () => {
    const env = engineEnv(parent, { path: "/opt/bin:bin:.:/repo/node_modules/.bin:/usr/bin", source: "login-shell" }, false);
    expect(env["PATH"]).toBe("/opt/bin:/usr/bin");
  });

  it("adds the sample history only in sample mode, and no other variable", () => {
    expect(engineEnv(parent, login, true)["TOKAMA_SAMPLE_HISTORY"]).toBe("200");
    expect(Object.keys(engineEnv(parent, login, true)).sort()).toEqual(["HOME", "PATH", "SSH_AUTH_SOCK", "TOKAMA_SAMPLE_HISTORY"]);
  });

  it("passes the history-only switch in sample mode only", () => {
    const only = { ...parent, TOKAMA_SAMPLE_ONLY_HISTORY: "1" };
    expect(engineEnv(only, login, true)["TOKAMA_SAMPLE_ONLY_HISTORY"]).toBe("1");
    expect(engineEnv(only, login, false)["TOKAMA_SAMPLE_ONLY_HISTORY"]).toBeUndefined();
  });

  it("passes the sample tick in sample mode only", () => {
    const fast = { ...parent, TOKAMA_SAMPLE_TICK_MS: "2000" };
    expect(engineEnv(fast, login, true)["TOKAMA_SAMPLE_TICK_MS"]).toBe("2000");
    expect(engineEnv(fast, login, false)["TOKAMA_SAMPLE_TICK_MS"]).toBeUndefined();
  });

  it("passes the sample engine's home folder in a sample UI test run only", () => {
    const home = { ...parent, TOKAMA_SAMPLE_HOME: "/tmp/t/.tokama" };
    expect(engineEnv({ ...home, TOKAMA_E2E: "1" }, login, true)["TOKAMA_SAMPLE_HOME"]).toBe("/tmp/t/.tokama");
    expect(engineEnv({ ...home, TOKAMA_E2E: "1" }, login, false)["TOKAMA_SAMPLE_HOME"]).toBeUndefined();
    expect(engineEnv(home, login, true)["TOKAMA_SAMPLE_HOME"]).toBeUndefined();
  });

  it("passes the health check cache age in a UI test run only", () => {
    const fresh = { ...parent, TOKAMA_ENGINE_CHECKS_MAX_AGE_MS: "0" };
    expect(engineEnv({ ...fresh, TOKAMA_E2E: "1" }, login, false)["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"]).toBe("0");
    expect(engineEnv(fresh, login, false)["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"]).toBeUndefined();
  });

  it("passes the time zone in a UI test run only", () => {
    const zoned = { ...parent, TZ: "Etc/GMT+6" };
    expect(engineEnv({ ...zoned, TOKAMA_E2E: "1" }, login, false)["TZ"]).toBe("Etc/GMT+6");
    expect(engineEnv(zoned, login, false)["TZ"]).toBeUndefined();
  });
});

describe("attachTracker", () => {
  it("is attached when a live engine was there at the first connect", () => {
    const tracker = attachTracker();
    tracker.connecting(true);
    expect(tracker.attached()).toBe(true);
  });

  it("is not attached when this run starts the engine, also when it is found alive at a later connect", () => {
    const tracker = attachTracker();
    tracker.connecting(false);
    expect(tracker.attached()).toBe(false);
    tracker.connecting(true);
    expect(tracker.attached()).toBe(false);
  });

  it("is not attached after an older engine was replaced: the new one is this run's", () => {
    const tracker = attachTracker();
    tracker.connecting(true);
    tracker.connecting(false);
    tracker.connecting(true);
    expect(tracker.attached()).toBe(false);
  });
});

describe("toolsPathInfo", () => {
  it("keeps the source, shell and problem, and drops the PATH", () => {
    expect(toolsPathInfo({ path: "/Users/a/.local/bin:/usr/bin", source: "login-shell", shell: "zsh" })).toEqual({ source: "login-shell", shell: "zsh" });
    expect(toolsPathInfo({ path: "/Users/a/bin", source: "inherited", shell: "zsh", problem: "Your login shell (zsh) did not report a PATH." })).toEqual({
      source: "inherited",
      shell: "zsh",
      problem: "Your login shell (zsh) did not report a PATH.",
    });
    expect(toolsPathInfo({ path: undefined, source: "inherited" })).toEqual({ source: "inherited" });
    expect(toolsPathInfo({ path: "/x", source: "login-shell", shell: "zsh", slow: true })).toEqual({ source: "login-shell", shell: "zsh", slow: true });
  });

  it("says only that the engine was already running when the app attached to one", () => {
    expect(toolsPathInfo({ path: "/x", source: "inherited", shell: "zsh", problem: "Your login shell (zsh) did not report a PATH." }, true)).toEqual({ source: "engine-running" });
  });
});

describe("engineCommand", () => {
  const input = { node: "/usr/local/bin/node", entry: "/repo/apps/engine/dist/main.js", dir: "/run/tokama", env: { HOME: "/home/a" } };

  it("runs the entry with node and passes the engine dir", () => {
    expect(engineCommand(input)).toEqual({
      ok: true,
      value: { command: "/usr/local/bin/node", args: ["/repo/apps/engine/dist/main.js", "--dir", "/run/tokama"], env: { HOME: "/home/a" } },
    });
  });

  it("passes the home folder as --home for the real engine", () => {
    expect(engineCommand({ ...input, home: "/home/a/.tokama" })).toMatchObject({
      ok: true,
      value: { args: ["/repo/apps/engine/dist/main.js", "--dir", "/run/tokama", "--home", "/home/a/.tokama"] },
    });
  });

  it("adds --sample for the fake engine mode", () => {
    expect(engineCommand({ ...input, sample: true })).toMatchObject({
      ok: true,
      value: { args: ["/repo/apps/engine/dist/main.js", "--dir", "/run/tokama", "--sample"] },
    });
  });

  it("refuses a missing node and relative paths", () => {
    expect(engineCommand({ ...input, node: undefined })).toEqual({ ok: false, error: "cannot start the engine: node was not found on PATH" });
    expect(engineCommand({ ...input, node: "node" })).toMatchObject({ ok: false, error: expect.stringContaining("node binary") });
    expect(engineCommand({ ...input, entry: "dist/main.js" })).toMatchObject({ ok: false, error: expect.stringContaining("engine entry") });
    expect(engineCommand({ ...input, dir: "run" })).toMatchObject({ ok: false, error: expect.stringContaining("engine dir") });
    expect(engineCommand({ ...input, home: ".tokama" })).toMatchObject({ ok: false, error: expect.stringContaining("home folder") });
  });
});

describe("sampleFolders", () => {
  it("keeps the home and the desktop files of a sample run in its engine dir", () => {
    expect(sampleFolders({}, "/tmp/tokama-sample-501/sample")).toEqual({ home: "/tmp/tokama-sample-501/sample/sample-home", state: "/tmp/tokama-sample-501/sample" });
  });

  it("takes TOKAMA_SAMPLE_HOME in a UI test run only, and only an absolute one", () => {
    const named = { TOKAMA_SAMPLE_HOME: "/tmp/t/.tokama" };
    expect(sampleFolders({ ...named, TOKAMA_E2E: "1" }, "/tmp/x/sample")).toEqual({ home: "/tmp/t/.tokama", state: "/tmp/t/.tokama" });
    expect(sampleFolders(named, "/tmp/x/sample").state).toBe("/tmp/x/sample");
    expect(sampleFolders({ TOKAMA_SAMPLE_HOME: "rel", TOKAMA_E2E: "1" }, "/tmp/x/sample").state).toBe("/tmp/x/sample");
  });

  it("writes nothing under the real ~/.tokama: not the engine dir, the home, desktop.json or desktop.running", () => {
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome);
    const engineDir = sampleEngineDir({ HOME: fakeHome }, join(dir, "tmp"), 501);
    const { home, state } = sampleFolders({ HOME: fakeHome }, engineDir);
    // What the app does at start: its state file and its running marker, then a crash of the app (a kill leaves the marker).
    const store = desktopStore(join(state, "desktop.json"));
    store.update((current) => ({ ...current }));
    store.flush();
    runMarker(join(state, "desktop.running"), 4242, () => false);
    expect(existsSync(join(state, "desktop.json"))).toBe(true);
    expect(existsSync(join(state, "desktop.running"))).toBe(true);
    expect(readdirSync(fakeHome)).toEqual([]);
    for (const path of [engineDir, home, state]) expect(path.startsWith(join(fakeHome, ".tokama"))).toBe(false);
    // The installed app, with the same fake HOME, finds no marker of a sample app: no crash.
    expect(runMarker(join(fakeHome, ".tokama", "desktop.running"), 7, () => false).crashedBefore).toBe(false);
  });
});

describe("readLogTail", () => {
  it("returns the last non-empty lines", () => {
    const log = join(dir, "engine.log");
    writeFileSync(log, "one\n\ntwo\nthree\n");
    expect(readLogTail(log, 2)).toEqual(["two", "three"]);
  });

  it("drops the partial first line when it reads from the middle", () => {
    const log = join(dir, "engine.log");
    writeFileSync(log, `${"x".repeat(100)}\nlast line\n`);
    expect(readLogTail(log, 8, 16)).toEqual(["last line"]);
  });

  it("returns [] for a missing file, a folder or a symlink", () => {
    expect(readLogTail(join(dir, "missing.log"))).toEqual([]);
    expect(readLogTail(dir)).toEqual([]);
    writeFileSync(join(dir, "real.log"), "secret\n");
    symlinkSync(join(dir, "real.log"), join(dir, "link.log"));
    expect(readLogTail(join(dir, "link.log"))).toEqual([]);
  });
});

describe("engineRuntime", () => {
  const resourcesPath = "/Applications/Tokama.app/Contents/Resources";
  const appPath = `${resourcesPath}/app.asar`;
  const withNodeOnPath = () => {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\n");
    chmodSync(join(dir, "bin", "node"), 0o755);
    return join(dir, "bin");
  };

  it("in development: the node on PATH and the built engine of the checkout", () => {
    const path = withNodeOnPath();
    expect(engineRuntime({ platform: "darwin", isPackaged: false, appPath: "/src/tokama/apps/desktop", resourcesPath, path })).toEqual({ node: join(path, "node"), entry: "/src/tokama/apps/engine/dist/main.js" });
  });

  it("in development: no node when none is on PATH", () => {
    expect(engineRuntime({ platform: "darwin", isPackaged: false, appPath: "/src/tokama/apps/desktop", resourcesPath, path: dir }).node).toBeUndefined();
  });

  it("packaged: the app's own Node and engine bundle, whatever PATH holds", () => {
    const path = withNodeOnPath();
    expect(engineRuntime({ platform: "darwin", isPackaged: true, appPath, resourcesPath, path })).toEqual({ node: `${resourcesPath}/engine/tokama-engine`, entry: `${resourcesPath}/engine/dist/main.js` });
    expect(engineRuntime({ platform: "darwin", isPackaged: true, appPath, resourcesPath, path: undefined }).node).toBe(`${resourcesPath}/engine/tokama-engine`);
  });

  it("packaged on Windows: the Node binary is an .exe", () => {
    expect(engineRuntime({ platform: "win32", isPackaged: true, appPath, resourcesPath, path: undefined }).node).toBe(join(resourcesPath, "engine", "tokama-engine.exe"));
  });
});
