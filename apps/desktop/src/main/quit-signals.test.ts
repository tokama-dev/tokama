import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { quitOnSignals } from "./quit-signals.js";

function setup() {
  const source = new EventEmitter();
  const calls: string[] = [];
  quitOnSignals(source, () => calls.push("quit"));
  return { source, calls };
}

describe("quitOnSignals", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"])("%s quits the app the normal way", (signal) => {
    const { source, calls } = setup();
    source.emit(signal);
    expect(calls).toEqual(["quit"]);
  });

  it("does nothing until a signal comes", () => {
    expect(setup().calls).toEqual([]);
  });

  it("signals after the first, of any kind, are ignored: the quit runs once", () => {
    const { source, calls } = setup();
    source.emit("SIGINT");
    source.emit("SIGINT");
    source.emit("SIGTERM");
    source.emit("SIGHUP");
    expect(calls).toEqual(["quit"]);
  });
});
