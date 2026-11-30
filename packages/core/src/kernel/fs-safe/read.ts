import { constants, lstatSync, type promises } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { err, ok, type Result } from "../result/index.js";
import { errnoCode } from "../errno/index.js";

/** Whether anything is at the path, a dangling link included (the link itself is looked at, never followed). */
export function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export type ReadFailureReason =
  | "not_found"
  | "symlink"
  | "not_regular_file"
  | "too_large"
  | "too_many_lines"
  | "invalid_utf8"
  | "invalid_json"
  | "outside_root"
  | "too_many_entries"
  | "io_error";

export interface ReadFailure {
  readonly reason: ReadFailureReason;
  readonly path: string;
  readonly message: string;
  /** The errno code, for `io_error`. */
  readonly code?: string;
}

export interface ReadTextOptions {
  /** Files larger than this are refused without reading them. */
  readonly maxBytes: number;
  /** Line breaks are `\n` (CRLF counts once); a final line break does not start a new line. */
  readonly maxLines?: number;
}

// O_NONBLOCK: opening a FIFO with no writer returns at once instead of hanging; fstat then refuses it.
// O_NOFOLLOW: a symlink as the last path component fails the open (ELOOP; EMLINK on FreeBSD).
// O_NOCTTY: opening a terminal device never makes it the engine's controlling terminal (Linux).
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
const CHUNK_BYTES = 64 * 1024;

const failure = (path: string, reason: ReadFailureReason, message: string, code?: string): Result<never, ReadFailure> =>
  err(code === undefined ? { reason, path, message } : { reason, path, message, code });

function openFailure(path: string, error: unknown): Result<never, ReadFailure> {
  const code = errnoCode(error) ?? "UNKNOWN";
  if (code === "ENOENT" || code === "ENOTDIR") return failure(path, "not_found", "file does not exist");
  if (code === "ELOOP" || code === "EMLINK") return failure(path, "symlink", "path is a symlink");
  return failure(path, "io_error", `cannot open: ${code}`, code);
}

/**
 * The UTF-8 text of a regular file. Never follows a symlink at the last path component, never
 * blocks on a FIFO or device, never reads more than `maxBytes + 1` bytes. Symlinked parent
 * directories are followed: use `isInside` when the path must stay inside a folder. Never throws.
 */
export async function readTextFile(path: string, options: ReadTextOptions): Promise<Result<string, ReadFailure>> {
  const { maxBytes, maxLines } = options;
  const read = await readUpTo(path, maxBytes, true);
  if (!read.ok) return read;
  if (read.value.more) return failure(path, "too_large", `larger than ${maxBytes} bytes`);
  const text = decode(path, read.value.bytes);
  if (!text.ok) return text;
  if (maxLines !== undefined && countLines(text.value) > maxLines) {
    return failure(path, "too_many_lines", `more than ${maxLines} lines`);
  }
  return text;
}

/**
 * The first `maxBytes` of a file's UTF-8 text, by the open rules of `readTextFile`; `truncated`
 * when the file holds more. A character split by the cap is left out. Never throws.
 */
export async function readTextHead(
  path: string,
  options: { readonly maxBytes: number; /** Invalid UTF-8 reads as U+FFFD instead of failing. */ readonly replaceInvalid?: boolean },
): Promise<Result<{ text: string; truncated: boolean }, ReadFailure>> {
  const read = await readUpTo(path, options.maxBytes, false);
  if (!read.ok) return read;
  const { bytes, more } = read.value;
  const head = more ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes;
  if (options.replaceInvalid === true) return ok({ text: new TextDecoder("utf-8").decode(head), truncated: more });
  const text = decode(path, head);
  return text.ok ? ok({ text: text.value, truncated: more }) : text;
}

export interface TextTail {
  readonly text: string;
  /** The file holds more than `text`. */
  readonly truncated: boolean;
  /** The file's size when it was read. */
  readonly totalBytes: number;
  /** Its lines, as `readTextFile` counts them; null when it is larger than `countLinesUpTo`. */
  readonly totalLines: number | null;
  /**
   * Only with the `longLineChars` option: the line right before `text` when that line is longer
   * than `maxBytes` (so it could not be read whole): its size in bytes and its last `longLineChars` characters.
   */
  readonly longLine?: { readonly bytes: number; readonly end: string };
}

/**
 * The last whole lines of a file's text, at most `maxBytes` and `maxLines`, by the open rules of
 * `readTextFile`. Reads only the end of a large file; counting its lines reads it all, so that
 * stops at `countLinesUpTo` bytes. A first line cut by the byte cap is left out; invalid UTF-8
 * reads as U+FFFD. With `longLineChars`, a left-out line that is longer than `maxBytes` is
 * reported as `longLine`, with its end (finding its start reads back from the cap, up to the file's start).
 * Never throws.
 */
export async function readTextTail(
  path: string,
  options: { readonly maxBytes: number; readonly maxLines: number; readonly countLinesUpTo: number; readonly longLineChars?: number },
): Promise<Result<TextTail, ReadFailure>> {
  let handle: promises.FileHandle;
  try {
    handle = await open(path, FLAGS);
  } catch (error) {
    return openFailure(path, error);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return failure(path, "not_regular_file", "not a regular file");
    const size = stat.size;
    const start = Math.max(0, size - options.maxBytes);
    // The byte before the window tells whether the window starts on a line start.
    let bytes = await readRange(handle, Math.max(0, start - 1), size);
    let cut = start > 0;
    let longLine: TextTail["longLine"];
    if (cut) {
      const startsLine = bytes[0] === 0x0a;
      bytes = bytes.subarray(1);
      if (!startsLine) {
        const firstBreak = bytes.indexOf(0x0a);
        if (options.longLineChars !== undefined) longLine = await longLineAt(handle, start, start + (firstBreak === -1 ? bytes.length : firstBreak), options.maxBytes, options.longLineChars);
        bytes = firstBreak === -1 ? Buffer.alloc(0) : bytes.subarray(firstBreak + 1);
      }
    }
    let lines = new TextDecoder("utf-8").decode(bytes).split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.length > options.maxLines) {
      lines = lines.slice(-options.maxLines);
      cut = true;
      // The long line is no longer next to the lines kept.
      longLine = undefined;
    }
    const text = lines.join("\n");
    let totalLines: number | null = null;
    if (size <= options.countLinesUpTo) totalLines = start === 0 && !cut ? lines.length : await countFileLines(handle, size);
    return ok({ text, truncated: cut, totalBytes: size, totalLines, ...(longLine !== undefined && { longLine }) });
  } catch (error) {
    const code = errnoCode(error) ?? "UNKNOWN";
    return failure(path, "io_error", `cannot read: ${code}`, code);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The line that ends at byte `lineEnd` and runs through byte `windowStart`, when it is longer than
 * `maxBytes`: its size and its last `chars` characters. Reads back from `windowStart` to find where the line starts.
 */
async function longLineAt(handle: promises.FileHandle, windowStart: number, lineEnd: number, maxBytes: number, chars: number): Promise<TextTail["longLine"]> {
  let lineStart = 0;
  const chunk = Buffer.alloc(CHUNK_BYTES);
  for (let end = windowStart; end > 0; ) {
    const from = Math.max(0, end - CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, end - from, from);
    if (bytesRead === 0) break;
    const lastBreak = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (lastBreak !== -1) {
      lineStart = from + lastBreak + 1;
      break;
    }
    end = from;
  }
  const bytes = lineEnd - lineStart;
  // A line with its line feed that fills the window was cut by it, so it counts as too long.
  if (bytes < maxBytes) return undefined;
  // A character takes up to 4 bytes; a cut that lands inside one starts at the next whole character.
  const read = await readRange(handle, Math.max(lineStart, lineEnd - 4 * chars), lineEnd);
  let first = 0;
  while (first < read.length && first < 3 && (read[first]! & 0xc0) === 0x80) first++;
  const end = Array.from(new TextDecoder("utf-8").decode(read.subarray(first))).slice(-chars).join("");
  return { bytes, end };
}

/** The bytes from `start` up to `end`, or fewer when the file shrank meanwhile. */
async function readRange(handle: promises.FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.alloc(end - start);
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, start + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

/** Line breaks in the first `size` bytes, plus one for a last line without a break. */
async function countFileLines(handle: promises.FileHandle, size: number): Promise<number> {
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let breaks = 0;
  let last = 0x0a;
  for (let at = 0; at < size; ) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, size - at), at);
    if (bytesRead === 0) break;
    for (let i = chunk.indexOf(0x0a); i !== -1 && i < bytesRead; i = chunk.indexOf(0x0a, i + 1)) breaks++;
    last = chunk[bytesRead - 1]!;
    at += bytesRead;
  }
  return last === 0x0a ? breaks : breaks + 1;
}

/** Up to `maxBytes` of a regular file, and whether it holds more; `refuseLarger` refuses a larger file by its size before reading. */
async function readUpTo(path: string, maxBytes: number, refuseLarger: boolean): Promise<Result<{ bytes: Buffer; more: boolean }, ReadFailure>> {
  let handle: promises.FileHandle;
  try {
    handle = await open(path, FLAGS);
  } catch (error) {
    return openFailure(path, error);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return failure(path, "not_regular_file", "not a regular file");
    if (refuseLarger && stat.size > maxBytes) return failure(path, "too_large", `larger than ${maxBytes} bytes`);
    // The file can grow after fstat, so read up to one byte past the cap rather than stat.size.
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const bytes = Buffer.concat(chunks, total);
    return ok(total > maxBytes ? { bytes: bytes.subarray(0, maxBytes), more: true } : { bytes, more: false });
  } catch (error) {
    const code = errnoCode(error) ?? "UNKNOWN";
    return failure(path, "io_error", `cannot read: ${code}`, code);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function decode(path: string, bytes: Uint8Array): Result<string, ReadFailure> {
  try {
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return failure(path, "invalid_utf8", "not valid UTF-8");
  }
}

/** The length of `bytes` without a UTF-8 sequence cut off at its end. */
function completeUtf8Length(bytes: Uint8Array): number {
  // Step back over continuation bytes (10xxxxxx) to the last lead byte, at most 3.
  let start = bytes.length - 1;
  while (start >= 0 && bytes.length - start <= 3 && (bytes[start]! & 0xc0) === 0x80) start--;
  if (start < 0) return bytes.length;
  const lead = bytes[start]!;
  const needs = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return bytes.length - start < needs ? start : bytes.length;
}

function countLines(text: string): number {
  if (text === "") return 0;
  let breaks = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) breaks++;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

/** A JSON file read as `readTextFile` reads it. The value is unvalidated: parse it with its schema. */
export async function readJsonFile(path: string, options: ReadTextOptions): Promise<Result<unknown, ReadFailure>> {
  const text = await readTextFile(path, options);
  if (!text.ok) return text;
  try {
    return ok(JSON.parse(text.value) as unknown);
  } catch (error) {
    return failure(path, "invalid_json", `not valid JSON: ${(error as Error).message}`);
  }
}

/**
 * True when `path` exists and its real path (every symlink resolved, `..` applied after each
 * link as the OS does) is `root` or inside it. False for a missing path or root.
 * The check and a later open are two steps: a process that can swap a directory between them
 * can still escape. That is out of scope; it stops planted links.
 */
export async function isInside(root: string, path: string): Promise<boolean> {
  let realRoot: string;
  let realPath: string;
  try {
    [realRoot, realPath] = await Promise.all([realpath(root), realpath(path)]);
  } catch {
    return false;
  }
  const rel = relative(realRoot, realPath);
  // Not `startsWith(root)`: that would accept `/root-evil` for `/root`. A name like `..x` is inside.
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/**
 * `readTextFile`, but only after `isInside(root, path)` passes, so nothing outside `root` is
 * opened. A path that is not inside is `not_found` when it does not exist, `symlink` when it is
 * a link, and `outside_root` otherwise (a symlinked folder on the way).
 */
export async function readTextFileInside(root: string, path: string, options: ReadTextOptions): Promise<Result<string, ReadFailure>> {
  if (!(await isInside(root, path))) return notInside(path, "file");
  return readTextFile(path, options);
}

/**
 * The names of the entries in the folder `root/rel` that are not folders, sorted. The folder's
 * real path must be `root` or inside it; that is checked before listing. Symlinks and other
 * non-regular entries are listed, so a read of them is refused with its own reason.
 */
export async function listFiles(root: string, rel: string, options: { readonly max: number }): Promise<Result<string[], ReadFailure>> {
  const dir = join(root, rel);
  if (!(await isInside(root, dir))) return notInside(dir, "folder");
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    const code = errnoCode(error) ?? "UNKNOWN";
    if (code === "ENOENT") return failure(dir, "not_found", "folder does not exist");
    if (code === "ENOTDIR") return failure(dir, "not_regular_file", "not a folder");
    return failure(dir, "io_error", `cannot list: ${code}`, code);
  }
  if (names.length > options.max) return failure(dir, "too_many_entries", `more than ${options.max} entries`);
  return ok(names.sort());
}

async function notInside(path: string, what: "file" | "folder"): Promise<Result<never, ReadFailure>> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return failure(path, "symlink", "path is a symlink");
    await stat(path);
  } catch {
    return failure(path, "not_found", `${what} does not exist`);
  }
  return failure(path, "outside_root", `${what} is outside the allowed folder`);
}

/**
 * The names of the real folders in the folder `root/rel`, sorted. A symlink to a folder is not a
 * folder here: it is left out, so a walk never leaves the tree or reads a folder twice. The
 * folder's real path must be `root` or inside it; that is checked before listing.
 */
export async function listFolders(root: string, rel: string, options: { readonly max: number }): Promise<Result<string[], ReadFailure>> {
  const dir = join(root, rel);
  if (!(await isInside(root, dir))) return notInside(dir, "folder");
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    const code = errnoCode(error) ?? "UNKNOWN";
    if (code === "ENOENT") return failure(dir, "not_found", "folder does not exist");
    if (code === "ENOTDIR") return failure(dir, "not_regular_file", "not a folder");
    return failure(dir, "io_error", `cannot list: ${code}`, code);
  }
  if (names.length > options.max) return failure(dir, "too_many_entries", `more than ${options.max} entries`);
  return ok(names.sort());
}

export interface ReadLinesOptions {
  /** Files larger than this are refused without reading them. */
  readonly maxFileBytes: number;
  /** A longer line is skipped without being kept in memory. */
  readonly maxLineBytes: number;
  /**
   * Where an earlier read ended. It is used only while the file is the same file (same inode) and
   * no shorter than that; otherwise the read starts at the beginning.
   */
  readonly resume?: { readonly ino: number; readonly offset: number };
  /** A file last changed before this time (ms) is not read: the read ends at its size at once. */
  readonly modifiedSince?: number;
  /** Stops between chunks; the result then ends at the last complete line read. */
  readonly signal?: AbortSignal;
}

export interface ReadLinesResult {
  readonly ino: number;
  readonly size: number;
  /** Where the read started. */
  readonly start: number;
  /** Just past the last complete line read: resume from here. A line still being written is left for later. */
  readonly end: number;
  /** Lines skipped for being too long or not valid UTF-8. */
  readonly skipped: number;
}

/**
 * Reads a growing line-based file (a log) from where an earlier read ended, one complete line at
 * a time: `onLine` gets each line without its line break. The same open rules as `readTextFile`:
 * no symlink at the last path component, no FIFO or device, a size cap. Memory stays within one
 * line plus one chunk. Never throws, except what `onLine` throws.
 */
export async function readLinesFrom(path: string, options: ReadLinesOptions, onLine: (line: string) => void): Promise<Result<ReadLinesResult, ReadFailure>> {
  const { maxFileBytes, maxLineBytes, resume, modifiedSince, signal } = options;
  let handle: promises.FileHandle;
  try {
    handle = await open(path, FLAGS);
  } catch (error) {
    return openFailure(path, error);
  }
  try {
    let info;
    try {
      info = await handle.stat();
    } catch (error) {
      const code = errnoCode(error) ?? "UNKNOWN";
      return failure(path, "io_error", `cannot read: ${code}`, code);
    }
    if (!info.isFile()) return failure(path, "not_regular_file", "not a regular file");
    if (info.size > maxFileBytes) return failure(path, "too_large", `larger than ${maxFileBytes} bytes`);
    const start = resume !== undefined && resume.ino === info.ino && resume.offset <= info.size ? resume.offset : 0;
    if (modifiedSince !== undefined && info.mtimeMs < modifiedSince) return ok({ ino: info.ino, size: info.size, start, end: info.size, skipped: 0 });
    // Read only what was there at fstat: a line written after it is read next time.
    const stop = info.size;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let tooLong = false;
    let skipped = 0;
    let position = start;
    let end = start;
    const chunk = Buffer.alloc(CHUNK_BYTES);
    while (position < stop && signal?.aborted !== true) {
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, stop - position), position));
      } catch (error) {
        const code = errnoCode(error) ?? "UNKNOWN";
        return failure(path, "io_error", `cannot read: ${code}`, code);
      }
      if (bytesRead === 0) break;
      let from = 0;
      for (let nl = chunk.indexOf(10, from); nl !== -1 && nl < bytesRead; nl = chunk.indexOf(10, from)) {
        const piece = chunk.subarray(from, nl);
        if (!tooLong && pendingBytes + piece.length <= maxLineBytes) {
          const bytes = pending.length === 0 ? piece : Buffer.concat([...pending, piece]);
          let line: string | undefined;
          try {
            line = decoder.decode(bytes);
          } catch {
            skipped++;
          }
          if (line !== undefined) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
        } else {
          skipped++;
        }
        pending = [];
        pendingBytes = 0;
        tooLong = false;
        from = nl + 1;
        end = position + from;
      }
      const rest = chunk.subarray(from, bytesRead);
      if (!tooLong && pendingBytes + rest.length <= maxLineBytes) {
        // Copied: the chunk buffer is reused for the next read.
        pending.push(Buffer.from(rest));
        pendingBytes += rest.length;
      } else {
        pending = [];
        pendingBytes = 0;
        tooLong = true;
      }
      position += bytesRead;
    }
    return ok({ ino: info.ino, size: info.size, start, end, skipped });
  } finally {
    await handle.close().catch(() => undefined);
  }
}
