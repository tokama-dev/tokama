import { describe, expect, it } from "vitest";
import { Secret } from "../../../kernel/secrets/index.js";
import { faultWithOutput, plainLines } from "./protocol.js";

const MARKER = "marker-9f3a1c7e-secret-value";

describe("plainLines", () => {
  it("keeps line breaks, turns other control characters into spaces and shrinks runs of blank lines", () => {
    expect(plainLines("one\r\ntwo\u0007x  \n\n\n\nthree\ttab\n", 100, [])).toBe("one\ntwo x\n\nthree tab");
  });

  it("hides secret values and token shapes before it cuts", () => {
    const text = `key ${MARKER}\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789`;
    const cleaned = plainLines(text, 1000, [new Secret(MARKER)]);
    expect(cleaned).not.toContain(MARKER);
    expect(cleaned).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(cleaned.split("\n")).toHaveLength(2);
  });

  it("cuts to the length given", () => {
    expect(plainLines("x".repeat(50), 10, []).length).toBe(10);
  });
});

describe("faultWithOutput", () => {
  it("keeps the server's words apart from the message, and leaves `output` out when it said nothing", () => {
    expect(faultWithOutput("exited", "The server exited with code 1 before it answered.", "boom\nat line 3", [])).toEqual({
      code: "failed",
      reason: "exited",
      message: "The server exited with code 1 before it answered.",
      output: "boom\nat line 3",
    });
    expect("output" in faultWithOutput("exited", "gone", " \n ", [])).toBe(false);
  });
});
