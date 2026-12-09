// After Finish moves the engineer's checkout, the files the move wrote are hashed in Node and
// compared with the blob ids in the tree the checkout moved to. Git writes the checkout from the
// object folder without checking an object against its id, so a forged copy of a blob would reach
// the files while the commit and the branch stay right. Tokama only reports it.
import { createReadStream } from "node:fs";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { blobHasher, type CrlfConfig, type Git } from "../../kernel/git/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";

const SYMLINK_MODE = "120000";
const FILE_MODES = new Set(["100644", "100755"]);
/** The longest link text git writes as a file; a longer file is not one. */
const LINK_TEXT_BYTES = 64 * 1024;
/** Files hashed in Node before the rest may go to git directly: when none of them is equal, a conversion (line ends) is at work. */
const SAMPLE = 20;
/** The most files that are compared with a line-end conversion of their blob, and the largest such file. Each takes one git process. */
const MIXED_FILES = 20;
const MIXED_BYTES = 8 * 1024 * 1024;

/**
 * True when one of `files` (absolute) is one of `paths` (relative to the repo), or lies under one (a changed link on the way to it),
 * also through links in either path. Names are compared in lower case, as a case-insensitive file system holds one file under both;
 * a false match only removes an excuse.
 */
async function changesFile(repoPath: string, files: readonly (string | undefined)[], paths: readonly string[]): Promise<boolean> {
  const real = async (path: string) => realpath(path).catch(() => path);
  const wanted: string[] = [];
  for (const file of files) if (file !== undefined) wanted.push(file.toLowerCase(), (await real(file)).toLowerCase());
  if (wanted.length === 0) return false;
  const roots = [repoPath, await real(repoPath)];
  for (const path of paths) {
    for (const root of roots) {
      const full = join(root, path);
      for (const changed of [full, await real(full)].map((name) => name.toLowerCase())) {
        if (wanted.some((name) => name === changed || name.startsWith(changed + sep))) return true;
      }
    }
  }
  return false;
}

/** What the check found: files that hold other content than the merge's blob, and files it could not read. Each list is sorted. */
export interface CheckoutCheck {
  readonly differing: string[];
  readonly unreadable: string[];
}

/**
 * What a path holds against its blob. "linkText": a plain file whose bytes are the link's text, which is what git writes
 * where `core.symlinks` is false. "unchecked": a file that was not hashed in Node.
 */
type Held = "same" | "differs" | "gone" | "linkText" | "unchecked";

interface Entry {
  readonly path: string;
  readonly mode: string;
  readonly id: string;
  readonly link: boolean;
  held: Held;
}

async function hashOf(file: string | Buffer, id: string, size: number): Promise<string> {
  const hash = blobHasher(id, size);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** What the content of `file` (a symlink: its target) holds against `id`, as `Held` says. Throws when the file cannot be read. */
async function holds(file: string | Buffer, mode: string, id: string, hash: boolean): Promise<Held> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (stat === undefined) return "gone";
  if (mode === SYMLINK_MODE) {
    if (stat.isSymbolicLink()) {
      const target = await readlink(file, { encoding: "buffer" });
      return blobHasher(id, target.length).update(target).digest("hex") === id ? "same" : "differs";
    }
    return stat.isFile() && stat.size <= LINK_TEXT_BYTES && (await hashOf(file, id, stat.size)) === id ? "linkText" : "differs";
  }
  if (!stat.isFile()) return "differs";
  if (!hash) return "unchecked";
  return (await hashOf(file, id, stat.size)) === id ? "same" : "differs";
}

/** Git's own write of an LF that no CR comes before: CRLF (`eol=crlf`). A CRLF the blob has stays as it is. */
const withCrlf = (blob: Buffer): Buffer => Buffer.from(blob.toString("latin1").replace(/(?<!\r)\n/g, "\r\n"), "latin1");

/**
 * The files the move from `from` to `to` changed that hold other content in the checkout at `repoPath` than the blob of `to`.
 * Only a file that differs is looked at further, so a clean check is one `diff-tree` and the hashing:
 * - a path that git did not write because it is outside a sparse checkout (skip-worktree, and no file) is left out;
 * - a link that git wrote as a plain file with the link's text (`core.symlinks` false) is equal;
 * - a path whose `filter` attribute names a driver of the user's global or system config is not compared (git writes it through
 *   a program), unless a `.gitattributes` is among the differing files: the attributes in the checkout are then not to be trusted;
 * - the rest are hashed by `git hash-object`, which makes the same conversions in reverse (line ends, `ident`, `working-tree-encoding`);
 * - two paths that differ only in case and are one file on disk (a case-insensitive file system) hold the blob of either;
 * - a blob that holds CRLF and a lone LF is written with all lines CRLF under `eol=crlf` (with `text` set or not given), or under `text` set with `core.autocrlf=true` or
 *   `core.eol=crlf` (and `core.autocrlf` not `input`), which no
 *   reverse conversion undoes: for a path with those attributes, and only when no `.gitattributes` differs, the blob is read,
 *   hashed in Node (a forged copy does not hash to its id) and converted the same way;
 * - a file that skipped the Node hash and is byte-equal to its blob (git writes a blob with CRLF unchanged) is equal.
 * When most files differ in Node only because of a conversion, the files after the first few go to `git hash-object` unhashed.
 * `config` is what `Git.crlfFromConfig` said before the merge wrote the checkout (the config can include a tracked file the merge
 * rewrites); the default gives no config excuse. With `null` (the read failed), or when the attributes file, a config file or an included
 * file is one the merge changed (git then used other attributes at staging than at checkout), there is no line-end excuse at all.
 * - a path whose name is not UTF-8 (git lists its exact bytes) is opened by those bytes and hashed in Node only. It is equal when
 *   that hash is its blob id; otherwise it is listed as unreadable, since the git steps above take names as text and cannot ask
 *   about it (so a conversion of such a file is not excused, and a skip-worktree one is not left out).
 * A file that cannot be read is listed apart, not thrown: the merge is done when this runs.
 */
export async function differingFiles(git: Git, repoPath: string, from: string, to: string, config: CrlfConfig | null = { crlf: false, attributesFile: undefined, included: [] }): Promise<Result<CheckoutCheck, string>> {
  const listed = await git.diffTreeRaw(repoPath, from, to);
  if (!listed.ok) return err(listed.error.message);
  const excuseAllowed = config !== null && !(await changesFile(repoPath, [config.attributesFile, ...config.included],listed.value.map((change) => change.path)));
  const crlfByConfig = excuseAllowed && config.crlf;
  const differ: Entry[] = [];
  const unreadable: string[] = [];
  const wanted = listed.value.filter((change) => change.newBlob !== null && (FILE_MODES.has(change.newMode) || change.newMode === SYMLINK_MODE) && !/^0+$/.test(change.newBlob));
  // Names that are not UTF-8 are compared by their bytes, apart from the rest.
  const kinds = wanted.filter((change) => change.raw === undefined);
  let rawAttributesDiffer = false;
  for (const change of wanted.filter((candidate) => candidate.raw !== undefined)) {
    try {
      const held = await holds(Buffer.concat([Buffer.from(repoPath), Buffer.from("/"), change.raw!]), change.newMode, change.newBlob!, true);
      if (held === "same") continue;
    } catch {
      // Listed below with the files that differ.
    }
    unreadable.push(change.path);
    if (basename(change.path) === ".gitattributes") rawAttributesDiffer = true;
  }
  // Paths that differ only in case, with the blob ids they must hold.
  const byCase = new Map<string, { path: string; id: string }[]>();
  for (const change of kinds) {
    if (change.newMode === SYMLINK_MODE) continue;
    const key = change.path.toLowerCase();
    byCase.set(key, [...(byCase.get(key) ?? []), { path: change.path, id: change.newBlob! }]);
  }
  let sampled = 0;
  let equal = 0;
  for (const change of kinds) {
    const id = change.newBlob!;
    const link = change.newMode === SYMLINK_MODE;
    const sample = !link && basename(change.path) !== ".gitattributes";
    const direct = sample && sampled >= SAMPLE && equal === 0;
    try {
      const held = await holds(join(repoPath, change.path), change.newMode, id, !direct);
      if (sample && !direct && held !== "gone") {
        sampled += 1;
        if (held === "same") equal += 1;
      }
      if (held !== "same") differ.push({ path: change.path, mode: change.newMode, id, link, held });
    } catch {
      unreadable.push(change.path);
    }
  }
  const sameFile = async (a: string, b: string): Promise<boolean> => {
    const [first, second] = await Promise.all([lstat(join(repoPath, a)).catch(() => undefined), lstat(join(repoPath, b)).catch(() => undefined)]);
    return first !== undefined && second !== undefined && first.ino !== 0 && first.ino === second.ino && first.dev === second.dev;
  };
  /** True when `entry`'s file, one file with another path, holds the blob that other path asks for. */
  const holdsSibling = async (entry: Entry, hashed: string): Promise<boolean> => {
    for (const sibling of byCase.get(entry.path.toLowerCase()) ?? []) {
      if (sibling.path !== entry.path && sibling.id === hashed && (await sameFile(entry.path, sibling.path))) return true;
    }
    return false;
  };
  let mixed = 0;
  /** The paths that git writes with CRLF for each line end, asked once, and only when the attributes in the checkout can be trusted. */
  let crlfPaths: Promise<Set<string>> | undefined;
  let attributesTrusted = false;
  const writtenCrlf = (paths: readonly string[]): Promise<Set<string>> => {
    crlfPaths ??= attributesTrusted ? git.eolCrlfPaths(repoPath, paths, crlfByConfig).then((found) => new Set(found.ok ? found.value : [])) : Promise.resolve(new Set<string>());
    return crlfPaths;
  };
  /** True when the file is the blob of `entry` as git writes it for a path that `eolCrlfPaths` names (`eol=crlf`, or `text` with `core.autocrlf=true` or `core.eol=crlf`). */
  const holdsCrlf = async (entry: Entry, candidates: readonly string[]): Promise<boolean> => {
    if (!(await writtenCrlf(candidates)).has(entry.path)) return false;
    if (mixed >= MIXED_FILES) return false;
    mixed += 1;
    const blob = await git.verifiedBlob(repoPath, entry.id, MIXED_BYTES);
    if (!blob.ok || blob.value === undefined || !blob.value.includes("\r\n")) return false;
    const file = await readFile(join(repoPath, entry.path)).catch(() => undefined);
    return file !== undefined && file.equals(withCrlf(blob.value));
  };
  const check = async (): Promise<string[]> => {
    if (differ.length === 0) return [];
    let rest = differ;
    // Only a skip-worktree path whose file is absent was left out by git; a file that is there was written, and is compared.
    if (rest.some((entry) => entry.held === "gone")) {
      const bits = await git.skipWorktreePaths(repoPath);
      const outside = new Set(bits.ok ? bits.value : []);
      rest = rest.filter((entry) => !(entry.held === "gone" && outside.has(entry.path)));
    }
    // A link that is a plain file with the link's text is what git writes without links; it is only a difference where links work.
    if (rest.some((entry) => entry.held === "linkText")) {
      const enabled = await git.symlinksEnabled(repoPath);
      if (enabled.ok && !enabled.value) rest = rest.filter((entry) => entry.held !== "linkText");
    }
    if (rest.length === 0) return [];
    attributesTrusted = excuseAllowed && !rawAttributesDiffer && !rest.some((entry) => basename(entry.path) === ".gitattributes");
    if (attributesTrusted) {
      const filtered = await git.filteredPaths(repoPath, rest.map((entry) => entry.path));
      const skip = new Set(filtered.ok ? filtered.value : []);
      rest = rest.filter((entry) => !skip.has(entry.path));
    }
    // A link is never compared as a file (a file with the link's target as its text hashes to the same id), nor is a path that is gone.
    let files = rest.filter((entry) => !entry.link && entry.held !== "gone");
    let hashed = await git.hashFiles(repoPath, files.map((entry) => entry.path));
    if (!hashed.ok && files.some((entry) => entry.held === "unchecked")) {
      // A file that git cannot read stops the whole run: read the files that skipped Node here, to name that file and to set the others apart.
      for (const entry of files.filter((candidate) => candidate.held === "unchecked")) {
        try {
          entry.held = await holds(join(repoPath, entry.path), entry.mode, entry.id, true);
        } catch {
          unreadable.push(entry.path);
          rest = rest.filter((candidate) => candidate !== entry);
        }
      }
      rest = rest.filter((entry) => entry.held !== "same");
      files = files.filter((entry) => rest.includes(entry));
      hashed = await git.hashFiles(repoPath, files.map((entry) => entry.path));
    }
    const reported: string[] = [];
    for (const entry of rest) {
      if (entry.link || entry.held === "gone" || !hashed.ok) {
        reported.push(entry.path);
        continue;
      }
      const got = hashed.value.get(entry.path);
      if (got === entry.id) continue;
      // hash-object turns CRLF into LF, so a file that git wrote unchanged from a blob with CRLF has another id there: compare it raw.
      if (entry.held === "unchecked" && (await holds(join(repoPath, entry.path), entry.mode, entry.id, true).catch(() => "differs")) === "same") continue;
      if (got !== undefined && ((await holdsSibling(entry, got)) || (await holdsCrlf(entry, files.filter((file) => hashed.value.get(file.path) !== file.id).map((file) => file.path))))) continue;
      reported.push(entry.path);
    }
    return reported;
  };
  const differing = await check();
  return ok({ differing: differing.sort(), unreadable: unreadable.sort() });
}
