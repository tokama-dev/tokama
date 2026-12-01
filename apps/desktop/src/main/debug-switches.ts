/** The Chromium switches that let another program drive the app's window and so make main sign any command. */
const DEBUG_SWITCHES = ["remote-debugging-port", "remote-debugging-pipe"] as const;

/** The part of Electron's `app` this check uses. */
export interface DebugSwitchApp {
  readonly isPackaged: boolean;
  readonly commandLine: { hasSwitch(name: string): boolean };
  exit(code: number): void;
}

/**
 * Exits a packaged app that was started with a remote debugging switch, and says whether it did. A program that
 * debugs the window can send commands as the window, and main signs them with the approval key. Call it before
 * anything loads the key or opens a window. Development builds keep the switches, which tests and tools use.
 */
export function refuseRemoteDebugging(app: DebugSwitchApp): boolean {
  if (!app.isPackaged || !DEBUG_SWITCHES.some((name) => app.commandLine.hasSwitch(name))) return false;
  app.exit(1);
  return true;
}
