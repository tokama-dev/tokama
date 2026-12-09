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

  it("hides the credential of a Bearer header value when only the credential is echoed", () => {
    expect(scrubSecrets("invalid token sk-live-abcdef123456", [new Secret("Bearer sk-live-abcdef123456")])).toBe("invalid token [secret]");
    expect(scrubSecrets("bad Bearer sk-live-abcdef123456", [new Secret("Bearer sk-live-abcdef123456")])).toBe("bad [secret]");
  });

  it("hides the decoded user and password of a Basic header value", () => {
    const value = `Basic ${Buffer.from("orders-app:example-pw").toString("base64")}`;
    expect(scrubSecrets("login orders-app:example-pw failed", [new Secret(value)])).toBe("login [secret] failed");
    expect(scrubSecrets("password example-pw", [new Secret(value)])).toBe("password [secret]");
  });

  it("does not hide short or ordinary words of a header value", () => {
    expect(scrubSecrets("a bearer of news, a Token", [new Secret("Token abc")])).toBe("a bearer of news, a Token");
  });

  it("leaves text alone when there are no secrets or an empty one", () => {
    expect(scrubSecrets("plain", [])).toBe("plain");
    expect(scrubSecrets("plain", [new Secret("")])).toBe("plain");
  });
});
