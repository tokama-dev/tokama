// The harness's close: the app's own quit is timed, the slow exit of the Electron process is not.
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { closeApp, quitSeen } from "./harness.js";

const after = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** An app whose `close` settles after `endsAfter` ms; its quit line arrives after `quitAfter` ms, or never. */
function fakeApp(endsAfter: number, quitAfter: number | undefined) {
  const kill = vi.fn();
  const child = { kill } as unknown as ChildProcess;
  if (quitAfter !== undefined) quitSeen.set(child, after(quitAfter).then((): true => true));
  return { kill, app: { close: () => after(endsAfter), process: () => child } };
}

describe("the harness close", () => {
  it("passes when the app quit in time, however long the process takes to end, and does not kill it", async () => {
    const { app, kill } = fakeApp(4_500, 100);
    expect(await closeApp(app, "close.e2e quit in time")).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  it("reports a hang and kills the process when the app's own quit is slower than the limit", async () => {
    const { app, kill } = fakeApp(4_500, 3_800);
    expect(await closeApp(app, "close.e2e slow quit")).toBe(false);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });
});
