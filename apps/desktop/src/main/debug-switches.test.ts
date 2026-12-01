import { describe, expect, it } from "vitest";
import { refuseRemoteDebugging } from "./debug-switches.js";

function fakeApp(isPackaged: boolean, switches: readonly string[]) {
  const exits: number[] = [];
  return { exits, isPackaged, commandLine: { hasSwitch: (name: string) => switches.includes(name) }, exit: (code: number) => void exits.push(code) };
}

describe("refuseRemoteDebugging", () => {
  it.each(["remote-debugging-port", "remote-debugging-pipe"])("exits a packaged app with --%s", (name) => {
    const app = fakeApp(true, [name]);
    expect(refuseRemoteDebugging(app)).toBe(true);
    expect(app.exits).toEqual([1]);
  });

  it("lets a packaged app start with no debugging switch, or with other switches", () => {
    const app = fakeApp(true, ["disable-gpu", "user-data-dir"]);
    expect(refuseRemoteDebugging(app)).toBe(false);
    expect(app.exits).toEqual([]);
  });

  it("keeps the switches for a development app", () => {
    const app = fakeApp(false, ["remote-debugging-port"]);
    expect(refuseRemoteDebugging(app)).toBe(false);
    expect(app.exits).toEqual([]);
  });
});
