// How the desktop app starts the engine service: absolute node and entry paths and an explicit
// engine dir. Its reduced environment comes from core's buildEnv.
import { accessSync, closeSync, constants, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { EngineCommand } from "@tokama/client";
import { buildEnv, err, ok, type Result, sampleHomeOf, type ToolsPath } from "@tokama/core";
import type { ToolsPathInfo } from "../shared/bridge.js";

/** The first executable file `name` in the absolute entries of `path`. POSIX only for now. */
export function findExecutable(name: string, path: string | undefined): string | undefined {
  for (const dir of absoluteEntries(path ?? "")) {
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Missing or not executable: try the next entry.
    }
  }
  return undefined;
}

export interface EngineRuntimeInput {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  /** `app.getAppPath()`: `apps/desktop` in development, `<resources>/app.asar` when packaged. */
  readonly appPath: string;
  /** `process.resourcesPath`. */
  readonly resourcesPath: string;
  /** The PATH of this process; searched for node in development only. */
  readonly path: string | undefined;
}

export interface EngineRuntime {
  readonly node: string | undefined;
  readonly entry: string;
}

/**
 * The node binary and the engine entry to start: the checkout's built engine on the node found on
 * PATH in development; the app's own Node and engine bundle when packaged, where PATH is never searched.
 */
export function engineRuntime(input: EngineRuntimeInput): EngineRuntime {
  if (!input.isPackaged) return { node: findExecutable("node", input.path), entry: resolve(input.appPath, "..", "engine", "dist", "main.js") };
  const engine = join(input.resourcesPath, "engine");
  return { node: join(engine, input.platform === "win32" ? "tokama-engine.exe" : "tokama-engine"), entry: join(engine, "dist", "main.js") };
}

/** The built folders a dev engine runs from, given its entry `<checkout>/apps/engine/dist/main.js`: its own, and core's. */
export function devEngineBuildDirs(entry: string): string[] {
  const engineDist = dirname(entry);
  return [engineDist, resolve(engineDist, "..", "..", "..", "packages", "core", "dist")];
}

/**
 * The newest modification time (ms since the Unix epoch) of a `.js` file under `dirs`, which a dev
 * app takes for when the engine's code was last built; undefined when there is none or a folder
 * cannot be read. A dev engine that started before it runs older code.
 */
export function newestBuildAt(dirs: readonly string[]): number | undefined {
  let newest: number | undefined;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith(".js")) newest = Math.max(newest ?? 0, statSync(path).mtimeMs);
    }
  };
  try {
    for (const dir of dirs) visit(dir);
  } catch {
    return undefined;
  }
  return newest;
}

/**
 * The folders of a sample run, which are never below `~/.tokama`: `home` is the sample engine's home
 * (the folder the app shows as the Tokama home), `state` holds the app's own desktop.json and
 * desktop.running. Both are the folder of the engine dir, unless a UI test run
 * (TOKAMA_E2E=1) names an absolute TOKAMA_SAMPLE_HOME, which holds both and lasts across restarts.
 */
export function sampleFolders(env: Readonly<Record<string, string | undefined>>, engineDir: string): { readonly home: string; readonly state: string } {
  const named = env["TOKAMA_E2E"] === "1" ? env["TOKAMA_SAMPLE_HOME"] : undefined;
  if (named !== undefined && isAbsolute(named)) return { home: named, state: named };
  return { home: sampleHomeOf(engineDir), state: engineDir };
}

/**
 * The environment the engine starts with: the allowlisted variables of `parent`, with the PATH of
 * `toolsPath` when there is one. The SSH agent socket reaches the engine for Open PR's push to an
 * SSH remote; the engine's process runner drops it again for every agent, check and other git call.
 * In sample mode, TOKAMA_SAMPLE_HISTORY reaches the engine too (a long history for trying the work
 * list), and so do TOKAMA_SAMPLE_ONLY_HISTORY (the history without the sample's own items) and
 * TOKAMA_SAMPLE_TICK_MS (how often the sample's working items move on). In a UI test run
 * (TOKAMA_E2E=1), TOKAMA_ENGINE_CHECKS_MAX_AGE_MS and TZ reach it as well, in any mode: a test
 * can then run the engine in the time zone it sets for the window. TOKAMA_SAMPLE_HOME (the sample
 * engine's home folder, which otherwise is `sample-home` in its engine dir) reaches the sample engine in
 * such a run only.
 */
export function engineEnv(parent: Readonly<Record<string, string | undefined>>, toolsPath: ToolsPath | undefined, sample: boolean): Record<string, string> {
  return buildEnv(parent, {
    ...(toolsPath?.path !== undefined && { PATH: toolsPath.path }),
    ...(parent["SSH_AUTH_SOCK"] !== undefined && { SSH_AUTH_SOCK: parent["SSH_AUTH_SOCK"] }),
    ...(sample && parent["TOKAMA_SAMPLE_HISTORY"] !== undefined && { TOKAMA_SAMPLE_HISTORY: parent["TOKAMA_SAMPLE_HISTORY"] }),
    ...(sample && parent["TOKAMA_SAMPLE_ONLY_HISTORY"] !== undefined && { TOKAMA_SAMPLE_ONLY_HISTORY: parent["TOKAMA_SAMPLE_ONLY_HISTORY"] }),
    ...(sample && parent["TOKAMA_SAMPLE_TICK_MS"] !== undefined && { TOKAMA_SAMPLE_TICK_MS: parent["TOKAMA_SAMPLE_TICK_MS"] }),
    ...(sample && parent["TOKAMA_E2E"] === "1" && parent["TOKAMA_SAMPLE_HOME"] !== undefined && { TOKAMA_SAMPLE_HOME: parent["TOKAMA_SAMPLE_HOME"] }),
    ...(parent["TOKAMA_E2E"] === "1" && parent["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"] !== undefined && { TOKAMA_ENGINE_CHECKS_MAX_AGE_MS: parent["TOKAMA_ENGINE_CHECKS_MAX_AGE_MS"] }),
    ...(parent["TOKAMA_E2E"] === "1" && parent["TZ"] !== undefined && { TZ: parent["TZ"] }),
  });
}

/**
 * Whether the engine this app run is connected to was already running when the app came, and so
 * has a PATH the app did not give it. Told at each connect whether a live engine holds the lock:
 * once this run has had to start an engine (none was alive, as after an older one was replaced
 * or a crashed one went), a live engine is its own.
 */
export function attachTracker(): { connecting(engineAlive: boolean): void; attached(): boolean } {
  let started = false;
  let attached = false;
  return {
    connecting(engineAlive) {
      if (!engineAlive) started = true;
      attached = engineAlive && !started;
    },
    attached: () => attached,
  };
}

/**
 * What the window may know about the tools PATH: where it came from, never the PATH itself. An
 * engine that was already running when the app attached keeps the PATH it started with, so what
 * this app run read says nothing about it.
 */
export function toolsPathInfo(toolsPath: ToolsPath, attached = false): ToolsPathInfo {
  if (attached) return { source: "engine-running" };
  return { source: toolsPath.source, ...(toolsPath.shell !== undefined && { shell: toolsPath.shell }), ...(toolsPath.problem !== undefined && { problem: toolsPath.problem }), ...(toolsPath.slow === true && { slow: true as const }) };
}

export interface EngineCommandInput {
  /** Absolute path of the node binary. */
  readonly node: string | undefined;
  /** Absolute path of the engine entry (`apps/engine/dist/main.js`). */
  readonly entry: string;
  /** Engine dir, passed as `--dir` so the engine and the client agree on it. */
  readonly dir: string;
  /** Tokama's home folder, passed as `--home`: the real engine keeps its lock and items there. Absent for the sample engine. */
  readonly home?: string;
  readonly env: Readonly<Record<string, string>>;
  /** Start the fake engine mode with sample data (`--sample`); dev only. Default false. */
  readonly sample?: boolean;
}

export function engineCommand(input: EngineCommandInput): Result<EngineCommand, string> {
  if (input.node === undefined) return err("cannot start the engine: node was not found on PATH");
  for (const [what, path] of [
    ["node binary", input.node],
    ["engine entry", input.entry],
    ["engine dir", input.dir],
    ...(input.home === undefined ? [] : ([["home folder", input.home]] as const)),
  ] as const) {
    if (!isAbsolute(path)) return err(`cannot start the engine: the ${what} path is not absolute: ${path}`);
  }
  const args = [input.entry, "--dir", input.dir, ...(input.home === undefined ? [] : ["--home", input.home]), ...(input.sample === true ? ["--sample"] : [])];
  return ok({ command: input.node, args, env: { ...input.env } });
}

/** The last `maxLines` non-empty lines of a regular file, read from its last `maxBytes`; [] on any error. */
export function readLogTail(path: string, maxLines = 8, maxBytes = 4096): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    const size = stat.size;
    if (!stat.isFile() || size === 0) return [];
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    // Reading from the middle of the file: the first line is partial.
    if (size > length) lines.shift();
    return lines.filter((line) => line.trim() !== "").slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function absoluteEntries(path: string): string[] {
  return path.split(delimiter).filter((entry) => isAbsolute(entry));
}
