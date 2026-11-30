// Starts a program the user's session keeps, such as their editor, and reports whether it started.
import { spawn } from "node:child_process";
import { err, ok, type Result } from "../result/index.js";

export interface Launch {
  /** The program, found by the caller. Never a shell command line. */
  readonly command: string;
  /** Passed as they are: no shell reads them. */
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** How long a program may take to fail before it counts as started. A program that stays up this long is the editor itself. */
export const LAUNCH_GRACE_MS = 1500;

/**
 * Spawns the program detached, with no input or output, and unreferenced, so it outlives this
 * process and is never waited for or killed (a GUI editor stays in the foreground of its own
 * process until the user closes it). It fails when the program cannot start (`error`, e.g. not
 * found) or ends with a non-zero code within `graceMs`; a program that is still running then, or
 * ended with 0, has started. Never throws.
 */
export function launchDetached(launch: Launch, graceMs: number = LAUNCH_GRACE_MS): Promise<Result<null, { readonly message: string }>> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const settle = (result: Result<null, { readonly message: string }>) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    try {
      const child = spawn(launch.command, [...launch.args], { detached: true, stdio: "ignore", env: launch.env, shell: false });
      child.once("error", (error: NodeJS.ErrnoException) => settle(err({ message: error.code === "ENOENT" ? "command not found" : error.message })));
      child.once("exit", (code, signal) => settle(code === 0 ? ok(null) : err({ message: code === null ? `ended by ${signal ?? "a signal"}` : `exited with code ${code}` })));
      child.unref();
      timer = setTimeout(() => settle(ok(null)), graceMs);
    } catch (error) {
      settle(err({ message: String(error) }));
    }
  });
}
