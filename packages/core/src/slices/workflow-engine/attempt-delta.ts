// What one attempt changed in the files, counted from the entries `diffFiles` lists between the
// tree of the attempt before and the tree it left. Only counts: no file is read.
import type { DiffEntry } from "../../kernel/git/index.js";
import { DIFF_LIMITS, type AttemptDelta } from "../../kernel/schemas/index.js";

/**
 * The files and lines of the entries. More files than Tokama shows is `too_large` and files that
 * are all binary is `binary_only`: both have no line counts, so they are never read as 0 lines.
 * Binary files among text files add to the file count and to no line count.
 */
export function deltaOf(entries: readonly DiffEntry[]): AttemptDelta {
  if (entries.length > DIFF_LIMITS.files) return { files: entries.length, unreadable: "too_large" };
  const counted = entries.filter((entry) => entry.added !== null && entry.removed !== null);
  if (entries.length > 0 && counted.length === 0) return { files: entries.length, unreadable: "binary_only" };
  return { files: entries.length, added: counted.reduce((sum, entry) => sum + entry.added!, 0), removed: counted.reduce((sum, entry) => sum + entry.removed!, 0) };
}
