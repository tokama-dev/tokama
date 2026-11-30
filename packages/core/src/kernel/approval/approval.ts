// The desktop app's approval key: Ed25519, from node:crypto. The app signs each approval and each
// Finish action; the engine knows only the public half and refuses these commands without a valid
// signature. The public key travels as 43 characters of base64url (the raw 32 bytes), a signature
// as base64 (64 bytes).
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";
import { sha256Hex } from "../hash/index.js";

/** Put before the signed text, so a signature made for an approval cannot pass for any other message. */
const CONTEXT = "tokama-approval-v1\n";
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_BYTES = 64;

/** One approval key: its public half, the id the engine shows in its welcome and the record, and its signing. */
export interface Approver {
  /** The raw public key, base64url. */
  readonly publicKey: string;
  /** The first 16 hex characters of the SHA-256 of the raw public key. */
  readonly keyId: string;
  /** The base64 signature of the exact `signed` text. */
  sign(signed: string): string;
}

/** A new private key as PKCS#8 DER bytes. */
export function generateApproverKey(): Uint8Array {
  return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
}

/** The approver of a private key from `generateApproverKey`. Throws when the bytes are not an Ed25519 key. */
export function createApprover(pkcs8: Uint8Array): Approver {
  const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x;
  if (publicKey === undefined || !isApproverPublicKey(publicKey)) throw new Error("not an Ed25519 key");
  return {
    publicKey,
    keyId: approverKeyId(publicKey),
    sign: (signed) => sign(null, Buffer.from(CONTEXT + signed, "utf8"), privateKey).toString("base64"),
  };
}

/** Whether the text is the base64url of a raw 32-byte Ed25519 public key. */
export function isApproverPublicKey(publicKey: string): boolean {
  return PUBLIC_KEY.test(publicKey) && Buffer.from(publicKey, "base64url").toString("base64url") === publicKey && importPublicKey(publicKey) !== undefined;
}

/** The id of a public key: the first 16 hex characters of the SHA-256 of its raw bytes. */
export function approverKeyId(publicKey: string): string {
  return sha256Hex(Buffer.from(publicKey, "base64url"), 16);
}

/** Whether `signature` is the signature of `signed` under the public key. A malformed key or signature is false, never an error. */
export function verifyApproval(publicKey: string, signed: string, signature: string): boolean {
  const key = importPublicKey(publicKey);
  const bytes = Buffer.from(signature, "base64");
  if (key === undefined || bytes.length !== SIGNATURE_BYTES || bytes.toString("base64") !== signature) return false;
  try {
    return verify(null, Buffer.from(CONTEXT + signed, "utf8"), key, bytes);
  } catch {
    return false;
  }
}

function importPublicKey(publicKey: string): KeyObject | undefined {
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  } catch {
    return undefined;
  }
}
