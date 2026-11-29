import { describe, expect, it } from "vitest";
import { addTokens } from "./usage.js";

describe("addTokens", () => {
  it("adds every field", () => {
    expect(addTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 })).toEqual({ input: 11, output: 22, cacheRead: 33, cacheWrite: 44 });
  });

  it("returns a new object and leaves both inputs alone", () => {
    const a = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
    const b = { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 };
    const sum = addTokens(a, b);
    expect(sum).not.toBe(a);
    expect(a).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
    expect(b).toEqual({ input: 2, output: 2, cacheRead: 2, cacheWrite: 2 });
  });

  it("works as a reducer from zero", () => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const one = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    expect([one, one, one].reduce(addTokens, zero)).toEqual({ input: 3, output: 6, cacheRead: 9, cacheWrite: 12 });
  });
});
