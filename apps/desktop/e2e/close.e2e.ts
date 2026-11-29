// The harness's close: the app's own quit is timed with the short limit, the end of the Electron
// process with a longer one, and a miss of either fails and kills the process group.
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { closeApp, quitSeen } from "./harness.js";

const after = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const limits = { closeMs: 300, exitMs: 800 };

/** An app whose `close` settles after `endsAfter` ms; its quit line arrives after `quitAfter` ms, or never. */
function fakeApp(endsAfter: number, quitAfter: number | undefined) {
  const kill = vi.fn();
  // No pid: the harness then kills through `kill` and never signals a process group of this machine.
  const child = { kill } as unknown as ChildProcess;
  if (quitAfter !== undefined) quitSeen.set(child, after(quitAfter).then((): true => true));
  return { kill, app: { close: () => after(endsAfter), process: () => child } };
}

describe("the harness close", () => {
  it("passes when the app quit in time, however late the process ends within the exit limit, and does not kill it", async () => {
    const { app, kill } = fakeApp(600, 50);
    expect(await closeApp(app, "close.e2e quit in time", "fake-tmp", limits)).toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });

  it("passes when the close ends in time without a quit line", async () => {
    const { app, kill } = fakeApp(50, undefined);
    expect(await closeApp(app, "close.e2e no line", "fake-tmp", limits)).toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });

  it("fails and kills when the app's own quit is slower than the limit", async () => {
    const { app, kill } = fakeApp(600, 500);
    expect(await closeApp(app, "close.e2e slow quit", "fake-tmp", limits)).toMatch(/did not quit within 300 ms/);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("fails and kills when there is no quit line and the close is late", async () => {
    const { app, kill } = fakeApp(600, undefined);
    expect(await closeApp(app, "close.e2e no line, late", "fake-tmp", limits)).toMatch(/did not quit within 300 ms/);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("fails and kills when the quit is done but the process does not end within the exit limit", async () => {
    const { app, kill } = fakeApp(2_000, 50);
    expect(await closeApp(app, "close.e2e stuck process", "fake-tmp", limits)).toMatch(/process did not end within 800 ms/);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });
});
