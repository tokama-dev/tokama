import { manualClock } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { watchPaths } from "./self-check.js";

/** A stat that finds the paths in `present`, and throws the error `fail` names for the others. */
function fakeStat(present: Set<string>, fail: Record<string, string> = {}) {
  return (path: string) => {
    if (present.has(path)) return {};
    throw Object.assign(new Error(`stat ${path}`), { code: fail[path] ?? "ENOENT" });
  };
}

function setup(paths: string[], present: Set<string>, fail: Record<string, string> = {}) {
  const clock = manualClock();
  const gone: string[] = [];
  const stop = watchPaths({ paths, intervalMs: 20_000, clock, onGone: (path) => gone.push(path), stat: fakeStat(present, fail) });
  return { clock, gone, stop };
}

describe("watchPaths", () => {
  it("reports nothing while every path exists", () => {
    const { clock, gone } = setup(["/app/node", "/app/main.js"], new Set(["/app/node", "/app/main.js"]));
    clock.advance(10 * 60_000);
    expect(gone).toEqual([]);
  });

  it("reports a path that is gone at the second check, 40 s after the start of the check", () => {
    const present = new Set(["/app/node", "/app/main.js"]);
    const { clock, gone } = setup(["/app/node", "/app/main.js"], present);
    present.delete("/app/main.js");
    clock.advance(20_000);
    expect(gone).toEqual([]);
    clock.advance(20_000);
    expect(gone).toEqual(["/app/main.js"]);
    clock.advance(10 * 60_000);
    expect(gone).toEqual(["/app/main.js"]);
  });

  it("does not report a path that is back at the next check, as after an update that swaps the app", () => {
    const present = new Set(["/app/node"]);
    const { clock, gone } = setup(["/app/node"], present);
    present.delete("/app/node");
    clock.advance(20_000);
    present.add("/app/node");
    clock.advance(20_000);
    present.delete("/app/node");
    clock.advance(20_000);
    expect(gone).toEqual([]);
    clock.advance(20_000);
    expect(gone).toEqual(["/app/node"]);
  });

  it("counts a path under a file (ENOTDIR) as gone", () => {
    const present = new Set(["/app/node"]);
    const { clock, gone } = setup(["/app/node"], present, { "/app/node": "ENOTDIR" });
    present.delete("/app/node");
    clock.advance(40_000);
    expect(gone).toEqual(["/app/node"]);
  });

  it("counts any other error as present, so a path it cannot tell about never stops the engine", () => {
    const present = new Set(["/app/node"]);
    const { clock, gone } = setup(["/app/node"], present, { "/app/node": "EACCES" });
    present.delete("/app/node");
    clock.advance(10 * 60_000);
    expect(gone).toEqual([]);
  });

  it("does not watch a path that is missing at the start", () => {
    const { clock, gone } = setup(["/home/never-made"], new Set());
    clock.advance(10 * 60_000);
    expect(gone).toEqual([]);
  });

  it("ends the check when stopped", () => {
    const present = new Set(["/app/node"]);
    const { clock, gone, stop } = setup(["/app/node"], present);
    present.delete("/app/node");
    stop();
    clock.advance(10 * 60_000);
    expect(gone).toEqual([]);
  });
});
