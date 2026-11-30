import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approverKeyId, createApprover, generateApproverKey, isApproverPublicKey, verifyApproval } from "./index.js";

describe("approver", () => {
  const approver = createApprover(generateApproverKey());

  it("has a 43-character public key and a 16-hex key id of its raw bytes", () => {
    expect(approver.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(approver.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(approverKeyId(approver.publicKey)).toBe(approver.keyId);
    expect(isApproverPublicKey(approver.publicKey)).toBe(true);
  });

  it("signs text that verifies under its public key, and under no other text or key", () => {
    const signature = approver.sign("one command");
    expect(verifyApproval(approver.publicKey, "one command", signature)).toBe(true);
    expect(verifyApproval(approver.publicKey, "one command ", signature)).toBe(false);
    expect(verifyApproval(createApprover(generateApproverKey()).publicKey, "one command", signature)).toBe(false);
  });

  it("refuses a signature made without the approval prefix", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const plain = createApprover(privateKey.export({ type: "pkcs8", format: "der" }));
    const bare = sign(null, Buffer.from("text"), privateKey).toString("base64");
    expect(verifyApproval(plain.publicKey, "text", bare)).toBe(false);
    expect(verifyApproval(plain.publicKey, "text", plain.sign("text"))).toBe(true);
  });

  it("answers false, never an error, for a malformed key or signature", () => {
    const signature = approver.sign("x");
    expect(verifyApproval("short", "x", signature)).toBe(false);
    expect(verifyApproval(approver.publicKey, "x", "not base64!")).toBe(false);
    expect(verifyApproval(approver.publicKey, "x", Buffer.alloc(63).toString("base64"))).toBe(false);
    expect(verifyApproval(approver.publicKey, "x", `${signature.slice(0, -2)}A=`)).toBe(false);
    expect(isApproverPublicKey("short")).toBe(false);
    expect(isApproverPublicKey(`${approver.publicKey.slice(0, -1)}=`)).toBe(false);
  });

  it("refuses a private key of another kind", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => createApprover(privateKey.export({ type: "pkcs8", format: "der" }))).toThrow();
    expect(() => createApprover(new Uint8Array([1, 2, 3]))).toThrow();
  });
});
