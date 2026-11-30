import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { quitOnSignals } from "./quit-signals.js";

function setup() {
  const source = new EventEmitter();
  const calls: string[] = [];
  quitOnSignals(source, () => calls.push("quit"), () => calls.push("exit"));
  return { source, calls };
}

describe("quitOnSignals", () => {
  it("SIGTERM quits the app the normal way", () => {
    const { source, calls } = setup();
    source.emit("SIGTERM");
    expect(calls).toEqual(["quit"]);
  });

  it("SIGINT quits the app the normal way", () => {
    const { source, calls } = setup();
    source.emit("SIGINT");
    expect(calls).toEqual(["quit"]);
  });

  it("does nothing until a signal comes", () => {
    expect(setup().calls).toEqual([]);
  });

  it("a second signal, of either kind, ends the process at once", () => {
    const { source, calls } = setup();
    source.emit("SIGTERM");
    source.emit("SIGINT");
    source.emit("SIGTERM");
    expect(calls).toEqual(["quit", "exit", "exit"]);
  });
});
