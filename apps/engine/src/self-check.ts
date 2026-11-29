// Tells an engine that the files it runs from or works in are gone, for instance after its app was
// uninstalled or moved to the Trash. Only a path that exists when the check starts is watched, so a
// folder that was never made is not "gone". A path counts as gone after two checks in a row that
// find nothing there: an app update swaps the bundle and must not stop the engine.
import { statSync } from "node:fs";
import { basename } from "node:path";
import { type Clock, hasCode } from "@tokama/core";

export interface SelfCheckOptions {
  /** The files and folders to watch: the engine's executable and entry, its engine dir and its home. */
  readonly paths: readonly string[];
  /** Time between two checks. Default 20 s, so a removed path stops the engine within 40 s. */
  readonly intervalMs?: number;
}

export const SELF_CHECK_INTERVAL_MS = 20_000;

/**
 * What an engine watches: its own executable, the file that holds its code, its engine dir and, unless it is a sample
 * engine, its home. A plain `node` (a development run) is a shared runtime that an upgrade replaces, so it is not watched.
 */
export function selfCheckPaths(where: { readonly execPath: string; readonly entry: string | undefined; readonly dir: string; readonly home: string; readonly sample: boolean }): string[] {
  const shared = /^node(?:\.exe)?$/.test(basename(where.execPath));
  return [...(shared ? [] : [where.execPath]), ...(where.entry === undefined ? [] : [where.entry]), where.dir, ...(where.sample ? [] : [where.home])];
}

type Presence = "present" | "gone" | "unknown";

/** ENOENT and ENOTDIR mean gone. Any other error (a permission, an I/O error) means "cannot tell", which counts as present. */
function presenceOf(path: string, stat: (path: string) => unknown): Presence {
  try {
    stat(path);
    return "present";
  } catch (error) {
    return hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR") ? "gone" : "unknown";
  }
}

/** Calls `onGone` once, with the first path that is gone twice in a row. Returns a function that ends the check. */
export function watchPaths(options: SelfCheckOptions & { readonly clock: Clock; readonly onGone: (path: string) => void; readonly stat?: (path: string) => unknown }): () => void {
  const stat = options.stat ?? ((path: string) => statSync(path));
  const watched = options.paths.filter((path) => presenceOf(path, stat) === "present");
  const missed = new Set<string>();
  let timer: ReturnType<Clock["setTimeout"]> | undefined;
  let ended = false;

  const check = () => {
    for (const path of watched) {
      const presence = presenceOf(path, stat);
      if (presence === "gone" && missed.has(path)) {
        ended = true;
        return options.onGone(path);
      }
      if (presence === "gone") missed.add(path);
      else missed.delete(path);
    }
    timer = options.clock.setTimeout(check, options.intervalMs ?? SELF_CHECK_INTERVAL_MS);
  };
  timer = options.clock.setTimeout(check, options.intervalMs ?? SELF_CHECK_INTERVAL_MS);

  return () => {
    if (ended) return;
    ended = true;
    if (timer !== undefined) options.clock.clearTimeout(timer);
  };
}
