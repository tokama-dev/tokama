import { describe, expect, it } from "vitest";
import { stoppedLine, sumStopped, tokamaStoppedLine } from "./stopped-processes.js";

describe("stoppedLine", () => {
  it.each([
    ["one process", 1, ["node"], "Stopped 1 process this step left running (node)"],
    ["several", 2, ["java", "node"], "Stopped 2 processes this step left running (java, node)"],
    ["the same program twice", 3, ["node", "java"], "Stopped 3 processes this step left running (node, java)"],
    ["three names are all shown", 3, ["a", "b", "c"], "Stopped 3 processes this step left running (a, b, c)"],
    ["more than three names", 6, ["node", "java", "esbuild", "a", "b"], "Stopped 6 processes this step left running (node, java, esbuild and 2 more)"],
    ["a name could not be read", 2, [], "Stopped 2 processes this step left running"],
    ["one name could not be read", 1, [], "Stopped 1 process this step left running"],
  ])("%s", (_case, count, names, line) => {
    expect(stoppedLine(count, names, "step")).toBe(line);
  });

  it("says this command for a setup or a check", () => {
    expect(stoppedLine(1, ["java"], "command")).toBe("Stopped 1 process this command left running (java)");
    expect(stoppedLine(2, ["node", "chrome"], "command")).toBe("Stopped 2 processes this command left running (node, chrome)");
  });
});

describe("tokamaStoppedLine", () => {
  it("is the Log tab's sentence", () => {
    expect(tokamaStoppedLine(2, ["java", "node"])).toBe("Tokama stopped 2 processes this step left running (java, node)");
    expect(tokamaStoppedLine(1, [])).toBe("Tokama stopped 1 process this step left running");
  });
});

describe("sumStopped", () => {
  it("adds the counts and keeps each name once, in the order found", () => {
    expect(sumStopped([{ count: 2, names: ["java", "node"] }, { count: 1, names: ["node"] }, { count: 1, names: ["esbuild"] }])).toEqual({ count: 4, names: ["java", "node", "esbuild"] });
  });

  it("is nothing for no entries", () => {
    expect(sumStopped([])).toBeUndefined();
  });
});
