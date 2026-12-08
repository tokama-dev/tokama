// After Finish moves the engineer's checkout, the files the move wrote are hashed in Node and
// compared with the blob ids in the tree the checkout moved to. Git writes the checkout from the
// object folder without checking an object against its id, so a forged copy of a blob would reach
// the files while the commit and the branch stay right. Tokama only reports it.
import { createReadStream } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { blobHasher, type Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";

const SYMLINK_MODE = "120000";
const FILE_MODES = new Set(["100644", "100755"]);
/** The biggest file read whole to compare it with its line ends changed; a bigger one that differs is reported. */
const MAX_NORMALIZED = 32 * 1024 * 1024;

/** True when the content of `file` (a symlink: its target) hashes to `id`; false when it does not or the path is not what `mode` says. */
async function holds(file: string, mode: string, id: string): Promise<boolean> {
  const stat = await lstat(file).catch(() => undefined);
  if (stat === undefined) return false;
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

/** True when the file hashes to `id` once each CRLF is a LF: git may write a text file with CRLF (`core.autocrlf`, `eol`, `text`). */
async function holdsWithLf(file: string, id: string): Promise<boolean> {
  const stat = await lstat(file).catch(() => undefined);
  if (stat === undefined || !stat.isFile() || stat.size > MAX_NORMALIZED) return false;
  const bytes = Buffer.from((await readFile(file)).toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  return blobHasher(id, bytes.length).update(bytes).digest("hex") === id;
}

/**
 * The files the move from `from` to `to` changed that hold other content in the checkout at `repoPath` than the blob of
 * `to` (sorted). A path with a `filter`, `ident` or `working-tree-encoding` attribute is not compared: git writes it
 * through a program or a rewrite that Tokama does not run. A file that differs only in CRLF against LF is equal.
 * One git process (`diff-tree`), and `check-attr` as a second only when a file differs.
 */
export async function differingFiles(git: Git, repoPath: string, from: string, to: string): Promise<Result<string[], string>> {
  const listed = await git.diffTreeRaw(repoPath, from, to);
  if (!listed.ok) return err(listed.error.message);
  const differ: { path: string; id: string; link: boolean }[] = [];
  for (const change of listed.value) {
    const id = change.newBlob;
    if (id === null || !(FILE_MODES.has(change.newMode) || change.newMode === SYMLINK_MODE) || /^0+$/.test(id)) continue;
    if (!(await holds(join(repoPath, change.path), change.newMode, id))) differ.push({ path: change.path, id, link: change.newMode === SYMLINK_MODE });
  }
  if (differ.length === 0) return ok([]);
  const converted = await git.convertedPaths(repoPath, differ.map((entry) => entry.path));
  const skip = new Set(converted.ok ? converted.value : []);
  const found: string[] = [];
  for (const { path, id, link } of differ) {
    if (!skip.has(path) && (link || !(await holdsWithLf(join(repoPath, path), id)))) found.push(path);
  }
  return ok(found.sort());
}
