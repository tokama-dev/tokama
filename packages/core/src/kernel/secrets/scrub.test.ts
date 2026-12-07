import { describe, expect, it } from "vitest";
import { Secret } from "./secret.js";
import { scrubSecrets } from "./scrub.js";

describe("scrubSecrets", () => {
  it("hides a value as typed and as a JSON string holds it", () => {
    const value = 'p"w\\1';
    const text = `typed ${value} and json ${JSON.stringify(value)}`;
    expect(scrubSecrets(text, [new Secret(value)])).toBe("typed [secret] and json \"[secret]\"");
  });

  it("hides the longer of two values that overlap whole", () => {
    expect(scrubSecrets("abcdef", [new Secret("abc"), new Secret("abcdef")])).toBe("[secret]");
  });

  it("leaves text alone when there are no secrets or an empty one", () => {
    expect(scrubSecrets("plain", [])).toBe("plain");
    expect(scrubSecrets("plain", [new Secret("")])).toBe("plain");
  });
});
