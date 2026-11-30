// Where the approval key rests: one file, encrypted by a cipher the app gives (the OS secret store
// behind Electron's safeStorage). Without a cipher, or when the file cannot be used, the key lives
// in memory for this run only and the next run makes another.
import { readTextFile } from "../fs-safe/read.js";
import { replaceTextSync } from "../fs-safe/write.js";
import { type Approver, createApprover, generateApproverKey } from "./approval.js";

/** Encrypts and decrypts with a secret the OS keeps. Both throw (or reject) when they cannot. They may be async, so a slow secret store does not block the caller's thread. */
export interface KeyCipher {
  encrypt(text: string): Uint8Array | Promise<Uint8Array>;
  decrypt(blob: Uint8Array): string | Promise<string>;
}

export interface LoadedApproverKey {
  readonly approver: Approver;
  /** The key is in the file and the next run finds it; false for a key of this run only. */
  readonly stored: boolean;
}

const MAX_KEY_FILE_BYTES = 4096;

/**
 * The approval key in `file`. A missing file, or one that the cipher cannot open (the secret store
 * item is gone, or the app was signed by another identity), gets a new key. A file that cannot be
 * read for another reason is kept, and the key lives in memory for this run. Never throws.
 */
export async function loadApproverKey(options: { readonly file: string; readonly cipher: KeyCipher | undefined }): Promise<LoadedApproverKey> {
  const { file, cipher } = options;
  const fresh = (): Approver => createApprover(generateApproverKey());
  if (cipher === undefined) return { approver: fresh(), stored: false };
  const read = await readTextFile(file, { maxBytes: MAX_KEY_FILE_BYTES });
  // A file that cannot be read now (no permission, a failing disk) may hold a good key: it is left alone, and this run has a key of its own.
  if (!read.ok && read.error.reason !== "not_found") return { approver: fresh(), stored: false };
  if (read.ok) {
    try {
      return { approver: createApprover(Buffer.from(await cipher.decrypt(Buffer.from(read.value.trim(), "base64")), "base64")), stored: true };
    } catch {
      // Falls through to a new key.
    }
  }
  const key = generateApproverKey();
  const approver = createApprover(key);
  try {
    const written = replaceTextSync(file, Buffer.from(await cipher.encrypt(Buffer.from(key).toString("base64"))).toString("base64"));
    return { approver, stored: written.ok };
  } catch {
    return { approver, stored: false };
  }
}
