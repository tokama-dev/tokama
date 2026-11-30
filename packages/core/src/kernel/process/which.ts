import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { buildEnv } from "./env.js";

/** How much of a file's start is read to see whether it is an agent wrapper. */
const WRAPPER_PEEK_BYTES = 512;

/**
 * A script that a terminal app puts earlier on the PATH to start an AI CLI with flags of its own marks
 * itself in its first lines (`# Superset agent-wrapper v5`). Such a script may add a flag that Tokama
 * never passes, for example one that skips permission checks.
 */
export function isAgentWrapper(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(WRAPPER_PEEK_BYTES);
    const read = readSync(fd, buffer, 0, WRAPPER_PEEK_BYTES, 0);
    const head = buffer.toString("latin1", 0, read);
    if (!head.startsWith("#!")) return false;
    return /^#.*agent-wrapper/im.test(head.split("\n").slice(0, 3).join("\n"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * What to start for the AI CLI `name`: the first match on the PATH that is not an agent wrapper script.
 * When nothing is on the PATH the bare name comes back, so the start fails with the usual "missing" error.
 * When every match is a wrapper, a problem in plain words: the bare name would run the wrapper.
 */
export function findCli(name: string, parent: Readonly<Record<string, string | undefined>>): { readonly file: string } | { readonly problem: string } {
  const file = findOnPath(name, parent, { skipWrappers: true });
  if (file !== undefined) return { file };
  const wrapper = findOnPath(name, parent);
  if (wrapper === undefined) return { file: name };
  return { problem: `Every \`${name}\` on the PATH is an agent wrapper script (the first is ${wrapper}), which may add flags of its own, so Tokama does not start it. Put the real ${name} on the PATH, then retry the step.` };
}

/**
 * The file a child process would run for `name`: the first match on the PATH the runner passes
 * (`buildEnv` of `parent`), not on the parent's own PATH. Undefined when nothing runnable is there.
 * POSIX rules: a regular file with an execute bit. `name` is a bare command, never a path.
 * With `skipWrappers`, a script that marks itself as an agent wrapper is passed over for the next match.
 */
export function findOnPath(name: string, parent: Readonly<Record<string, string | undefined>>, options: { readonly skipWrappers?: boolean } = {}): string | undefined {
  if (name === "" || name.includes("/")) return undefined;
  const path = buildEnv(parent)["PATH"];
  if (path === undefined) return undefined;
  for (const dir of path.split(delimiter)) {
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      if (options.skipWrappers === true && isAgentWrapper(file)) continue;
      return file;
    } catch {
      // Not there, or not runnable: try the next folder.
    }
  }
  return undefined;
}
