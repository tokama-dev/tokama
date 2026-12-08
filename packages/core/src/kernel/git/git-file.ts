import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** The start of a `.git` pointer file. Git wants exactly this, one space included. */
export const GITDIR_PREFIX = "gitdir: ";

/**
 * The folder a `.git` pointer file or a `commondir` file names, read as git reads it: the text
 * must start with `prefix` (use GITDIR_PREFIX for a pointer, "" for `commondir`), and only a
 * trailing run of CR and LF is removed (git keeps a trailing space or tab as part of the name).
 * `undefined` unless the folder is plain: printable ASCII, no space or control character at either
 * end, not empty. For anything else the file system and a text parse could name different folders,
 * so a caller that needs to know the folder git uses must not trust its own reading.
 */
export function gitFileTarget(text: string, prefix: string): string | undefined {
  if (!text.startsWith(prefix)) return undefined;
  const target = text.slice(prefix.length).replace(/[\r\n]+$/, "");
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(target) ? target : undefined;
}

/**
 * The real folder a pointer file names, resolved on disk the way git does: `realpath` of the raw
 * string, never of `path.resolve` or `path.join`, which would remove a `..` that follows a
 * symlink before the file system sees it. A relative `target` is taken from `base`. `undefined`
 * when the folder does not resolve.
 */
export function realGitPath(base: string, target: string): Promise<string | undefined> {
  return realpath(isAbsolute(target) ? target : `${base}/${target}`).catch(() => undefined);
}
