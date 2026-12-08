import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** The start of a `.git` pointer file. Git wants exactly this, one space included. */
export const GITDIR_PREFIX = "gitdir: ";

/**
 * The folder a `.git` pointer file or a `commondir` file names, read as git reads it: the text
 * must start with `prefix` (use GITDIR_PREFIX for a pointer, "" for `commondir`), and only a
 * trailing run of CR and LF is removed (git keeps a trailing space or tab as part of the name).
 * `undefined` unless the folder is plain: not empty, no control character anywhere, no space at
 * either end. Valid non-ASCII text is plain (`decodeUtf8` has refused text that is not UTF-8
 * before this runs, so the string holds the bytes git hands to the file system). For anything else
 * the file system and a text parse could name different folders, so a caller that needs to know
 * the folder git uses must not trust its own reading.
 */
export function gitFileTarget(text: string, prefix: string): string | undefined {
  if (!text.startsWith(prefix)) return undefined;
  const target = text.slice(prefix.length).replace(/[\r\n]+$/, "");
  return /^[^\p{Cc} ](?:[^\p{Cc}]*[^\p{Cc} ])?$/u.test(target) ? target : undefined;
}

/**
 * The text of a file git reads as UTF-8, exact: `undefined` when the bytes are not valid UTF-8.
 * A byte order mark stays in the text (git does not skip it), so a pointer that starts with one
 * does not match its prefix.
 */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The real folder a pointer file names, resolved on disk the way git does: `realpath` of the raw
 * string, never of `path.resolve` or `path.join`, which would remove a `..` that follows a
 * symlink before the file system sees it. A relative `target` is taken from `base`. `undefined`
 * when the folder does not resolve, or when its real path is not valid UTF-8 (a string would
 * hold a lossy copy of it).
 */
export async function realGitPath(base: string, target: string): Promise<string | undefined> {
  const real = await realpath(isAbsolute(target) ? target : `${base}/${target}`, { encoding: "buffer" }).catch(() => undefined);
  return real === undefined ? undefined : decodeUtf8(real);
}
