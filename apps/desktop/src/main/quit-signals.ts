// Electron answers the first stop signal with the normal quit, and then restores the signal's
// default action: a second copy of the same signal ends the app before `before-quit` has cleared
// the run marker, and the next start looks like a crash. One stop often arrives twice (a terminal's
// Ctrl-C plus the dev server that forwards it). Listening to the signals replaces Electron's
// handler, so every signal after the first is ignored while the quit runs.
export type StopSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

export interface SignalSource {
  on(signal: StopSignal, listener: () => void): unknown;
}

export function quitOnSignals(source: SignalSource, quit: () => void): void {
  let asked = false;
  const onSignal = () => {
    if (asked) return;
    asked = true;
    quit();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) source.on(signal, onSignal);
}
