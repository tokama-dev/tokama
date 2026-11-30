import { describe, expect, it } from "vitest";
import { parseVersion } from "./version.js";

describe("parseVersion", () => {
  it("reads the leading version of `claude --version`", () => {
    expect(parseVersion("2.1.332 (Claude Code)")).toBe("2.1.332");
    expect(parseVersion("2.1.295")).toBe("2.1.295");
    expect(parseVersion(" 2.1.295\n")).toBe("2.1.295");
  });

  it("gives nothing for output without a version", () => {
    expect(parseVersion("garbage")).toBeUndefined();
    expect(parseVersion("")).toBeUndefined();
  });
});
