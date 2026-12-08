// After Finish moves the engineer's checkout, the files the move wrote are hashed in Node and
// compared with the blob ids in the tree the checkout moved to. Git writes the checkout from the
// object folder without checking an object against its id, so a forged copy of a blob would reach
// the files while the commit and the branch stay right. Tokama only reports it.
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { blobHasher, type Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";

const SYMLINK_MODE = "120000";
const FILE_MODES = new Set(["100644", "100755"]);

/** What the check found: files that hold other content than the merge's blob, and files it could not read. Each list is sorted. */
export interface CheckoutCheck {
  readonly differing: string[];
  readonly unreadable: string[];
}

/** True when the content of `file` (a symlink: its target) hashes to `id`; false when it does not or the path is not what `mode` says; "gone" when there is no such path. Throws when the file cannot be read. */
async function holds(file: string, mode: string, id: string): Promise<boolean | "gone"> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (stat === undefined) return "gone";
  if (mode === SYMLINK_MODE) {
    if (!stat.isSymbolicLink()) return false;
    const target = await readlink(file, { encoding: "buffer" });
    return blobHasher(id, target.length).update(target).digest("hex") === id;
  }
  if (!stat.isFile()) return false;
  const hash = blobHasher(id, stat.size);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex") === id;
}

/**
 * The files the move from `from` to `to` changed that hold other content in the checkout at `repoPath` than the blob of `to`.
 * Only a file that differs is looked at further, so a clean check is one `diff-tree` and the hashing:
 * - a path that git did not write because it is outside a sparse checkout (skip-worktree, and no file) is left out;
 * - a path whose `filter` attribute names a driver of the user's global or system config is not compared (git writes it through
 *   a program), unless a `.gitattributes` is among the differing files: the attributes in the checkout are then not to be trusted;
 * - the rest are hashed by `git hash-object`, which makes the same conversions in reverse (line ends, `ident`, `working-tree-encoding`).
 * A file that cannot be read is listed apart, not thrown: the merge is done when this runs.
 */
export async function differingFiles(git: Git, repoPath: string, from: string, to: string): Promise<Result<CheckoutCheck, string>> {
  const listed = await git.diffTreeRaw(repoPath, from, to);
  if (!listed.ok) return err(listed.error.message);
  const differ: { path: string; id: string; link: boolean; gone: boolean }[] = [];
  const unreadable: string[] = [];
  for (const change of listed.value) {
    const id = change.newBlob;
    if (id === null || !(FILE_MODES.has(change.newMode) || change.newMode === SYMLINK_MODE) || /^0+$/.test(id)) continue;
    const link = change.newMode === SYMLINK_MODE;
    try {
      const held = await holds(join(repoPath, change.path), change.newMode, id);
      if (held !== true) differ.push({ path: change.path, id, link, gone: held === "gone" });
    } catch {
      unreadable.push(change.path);
    }
  }
  const check = async (): Promise<string[]> => {
    if (differ.length === 0) return [];
    // Only a skip-worktree path whose file is absent was left out by git; a file that is there was written, and is compared.
    const bits = await git.skipWorktreePaths(repoPath);
    const outside = new Set(bits.ok ? bits.value : []);
    let rest = differ.filter((entry) => !(entry.gone && outside.has(entry.path)));
    if (rest.length === 0) return [];
    if (!rest.some((entry) => basename(entry.path) === ".gitattributes")) {
      const filtered = await git.filteredPaths(repoPath, rest.map((entry) => entry.path));
      const skip = new Set(filtered.ok ? filtered.value : []);
      rest = rest.filter((entry) => !skip.has(entry.path));
    }
    // A link is never compared as a file (a file with the link's target as its text hashes to the same id), nor is a path that is gone.
    const files = rest.filter((entry) => !entry.link && !entry.gone);
    const hashed = await git.hashFiles(repoPath, files.map((entry) => entry.path));
    return rest.filter((entry) => entry.link || entry.gone || !hashed.ok || hashed.value.get(entry.path) !== entry.id).map((entry) => entry.path);
  };
  return ok({ differing: (await check()).sort(), unreadable: unreadable.sort() });
}
