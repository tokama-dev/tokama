// A stop signal (SIGTERM from a logout, a reboot or `kill`; SIGINT from Ctrl-C) ends an Electron
// main process at once, without `before-quit`: the run marker would stay and the next start would
// look like a crash. This turns the signal into the normal quit.
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/**
 * The first stop signal quits the app the normal way. A second one means the quit is stuck (an
 * update install that holds it, a window that does not close): the process ends at once, and the
 * next start counts that as a crash, as for SIGKILL.
 */
export function quitOnSignals(source: SignalSource, quit: () => void, exit: () => void): void {
  let asked = false;
  const onSignal = () => {
    if (asked) exit();
    else {
      asked = true;
      quit();
    }
  };
  source.on("SIGTERM", onSignal);
  source.on("SIGINT", onSignal);
}
