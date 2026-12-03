import { describe, expect, it } from "vitest";
import { hmacSha256Hex, jsonFingerprint, MAX_FINGERPRINT_DEPTH, sha256Hex } from "./index.js";

describe("jsonFingerprint", () => {
  it("is the SHA-256 of the JSON written with sorted keys", () => {
    expect(jsonFingerprint({ b: 1, a: [true, null, "x"] })).toBe(sha256Hex('{"a":[true,null,"x"],"b":1}'));
  });

  it("ignores the order of keys at every depth, not the order of a list", () => {
    expect(jsonFingerprint({ command: "sql", env: { B: "2", A: "1" } })).toBe(jsonFingerprint({ env: { A: "1", B: "2" }, command: "sql" }));
    expect(jsonFingerprint({ args: ["a", "b"] })).not.toBe(jsonFingerprint({ args: ["b", "a"] }));
  });

  it("changes with any value", () => {
    expect(jsonFingerprint({ command: "sql" })).not.toBe(jsonFingerprint({ command: "sql2" }));
  });

  it("has none for a value nested deeper than the limit, however deep, and never throws", () => {
    const nested = (depth: number): unknown => (depth === 0 ? "x" : [nested(depth - 1)]);
    expect(jsonFingerprint(nested(MAX_FINGERPRINT_DEPTH))).toMatch(/^[0-9a-f]{64}$/);
    expect(jsonFingerprint(nested(MAX_FINGERPRINT_DEPTH + 1))).toBeUndefined();
    expect(jsonFingerprint({ command: "sql", args: JSON.parse("[".repeat(5000) + "]".repeat(5000)) })).toBeUndefined();
    expect(jsonFingerprint({ a: { b: { c: JSON.parse('{"d":'.repeat(70) + "1" + "}".repeat(70)) } } })).toBeUndefined();
  });
});

// Expected values from `shasum -a 256`, not from this code.
describe("sha256Hex", () => {
  it("matches the standard vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("hashes a string as UTF-8", () => {
    expect(sha256Hex("héllo ☃ 👍🏽")).toBe("8c6e85299f1efbbac66ecf66b2f37e5c901f5b0a9ec47b0d9b2470ccd13fa94e");
  });

  it("hashes bytes as given, never decoded", () => {
    expect(sha256Hex(new Uint8Array([0xff, 0xfe, 0x00, 0x80]))).toBe("5a741968f40e57485ed6e1a1af381adeb2714223c35acedf1ad0670e42df2eb5");
    expect(sha256Hex(Buffer.from("abc"))).toBe(sha256Hex("abc"));
  });

  it("keeps the first `length` characters when given", () => {
    expect(sha256Hex("abc", 16)).toBe("ba7816bf8f01cfea");
    expect(sha256Hex("abc", 32)).toBe("ba7816bf8f01cfea414140de5dae2223");
  });
});

const bytes = (hex: string) => Buffer.from(hex, "hex");
const repeat = (byte: string, times: number) => bytes(byte.repeat(times));

// Test cases 1 to 4, 6 and 7 of RFC 4231, section 4; case 5 (truncation) is the `length` case.
describe("hmacSha256Hex", () => {
  it("matches RFC 4231 test case 1", () => {
    expect(hmacSha256Hex(repeat("0b", 20), "Hi There")).toBe("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
  });

  it("matches RFC 4231 test case 2", () => {
    expect(hmacSha256Hex("Jefe", "what do ya want for nothing?")).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });

  it("matches RFC 4231 test case 3", () => {
    expect(hmacSha256Hex(repeat("aa", 20), repeat("dd", 50))).toBe("773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe");
  });

  it("matches RFC 4231 test case 4", () => {
    expect(hmacSha256Hex(bytes("0102030405060708090a0b0c0d0e0f10111213141516171819"), repeat("cd", 50))).toBe("82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b");
  });

  it("matches RFC 4231 test case 6 (a key longer than the block)", () => {
    expect(hmacSha256Hex(repeat("aa", 131), "Test Using Larger Than Block-Size Key - Hash Key First")).toBe("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
  });

  it("matches RFC 4231 test case 7 (a long key and a long text)", () => {
    const text = "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.";
    expect(hmacSha256Hex(repeat("aa", 131), text)).toBe("9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2");
  });

  it("keeps the first `length` characters, as RFC 4231 test case 5 does with 128 bits", () => {
    expect(hmacSha256Hex(repeat("0c", 20), "Test With Truncation", 32)).toBe("a3b6167473100ee06e0c796c2955552b");
  });

  it("gives another code under another key", () => {
    expect(hmacSha256Hex("one", "item", 16)).not.toBe(hmacSha256Hex("two", "item", 16));
  });
});
