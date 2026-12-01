import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type KeyCipher, loadApproverKey } from "./index.js";

/** A cipher that scrambles with a fixed byte, so a file holds nothing readable and a wrong secret fails to open it. */
function cipher(secret: number): KeyCipher {
  return {
    encrypt: (text) => Buffer.from(Buffer.from(text, "utf8").map((byte) => byte ^ secret)),
    decrypt: (blob) => {
      const text = Buffer.from(blob.map((byte) => byte ^ secret)).toString("utf8");
      if (!/^[A-Za-z0-9+/=]+$/.test(text)) throw new Error("wrong secret");
      return text;
    },
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tk-approver-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("loadApproverKey", () => {
  it("keeps the key in memory only, and writes no file, without a cipher", async () => {
    const file = join(dir, "approver.key");
    const first = await loadApproverKey({ file, cipher: undefined });
    const second = await loadApproverKey({ file, cipher: undefined });
    expect(first.stored).toBe(false);
    expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
    expect(second.approver.keyId).not.toBe(first.approver.keyId);
  });

  it("stores the key encrypted at 0600, and finds the same key at the next run", async () => {
    const file = join(dir, "approver.key");
    const first = await loadApproverKey({ file, cipher: cipher(0x5a) });
    expect(first.stored).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = await loadApproverKey({ file, cipher: cipher(0x5a) });
    expect(again).toMatchObject({ stored: true, approver: { keyId: first.approver.keyId } });
    // Signed by the first run, verified by the key of the second.
    expect(again.approver.sign("x")).toBe(first.approver.sign("x"));
  });

  it("gives the cipher the key and writes only what the cipher returns", async () => {
    const file = join(dir, "approver.key");
    const seen: string[] = [];
    const spy: KeyCipher = { encrypt: (text) => (seen.push(text), Buffer.from("sealed")), decrypt: () => "" };
    await loadApproverKey({ file, cipher: spy });
    expect(seen).toHaveLength(1);
    expect(Buffer.from(readFileSync(file, "utf8"), "base64").toString()).toBe("sealed");
  });

  it("makes a new key when the cipher cannot open the file (the secret store changed)", async () => {
    const file = join(dir, "approver.key");
    const first = await loadApproverKey({ file, cipher: cipher(0x5a) });
    const other = await loadApproverKey({ file, cipher: cipher(0x33) });
    expect(other.stored).toBe(true);
    expect(other.approver.keyId).not.toBe(first.approver.keyId);
    // The new key replaced the old one in the file.
    expect((await loadApproverKey({ file, cipher: cipher(0x33) })).approver.keyId).toBe(other.approver.keyId);
  });

  it("makes a new key for a file that is not a key", async () => {
    const file = join(dir, "approver.key");
    writeFileSync(file, "garbage");
    const loaded = await loadApproverKey({ file, cipher: cipher(0x5a) });
    expect(loaded.stored).toBe(true);
  });

  it("keeps a file it cannot read, and uses a key of this run only", async () => {
    const file = join(dir, "approver.key");
    const big = "A".repeat(10_000);
    writeFileSync(file, big);
    expect(await loadApproverKey({ file, cipher: cipher(0x5a) })).toMatchObject({ stored: false });
    expect(readFileSync(file, "utf8")).toBe(big);
  });

  it("falls back to memory when the cipher cannot encrypt, or the file cannot be written", async () => {
    const failing: KeyCipher = { encrypt: () => { throw new Error("no secret store"); }, decrypt: () => { throw new Error("no secret store"); } };
    expect(await loadApproverKey({ file: join(dir, "approver.key"), cipher: failing })).toMatchObject({ stored: false });
    expect(await loadApproverKey({ file: join(dir, "missing", "approver.key"), cipher: cipher(1) })).toMatchObject({ stored: false });
  });
});
