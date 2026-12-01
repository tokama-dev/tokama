// The record of the files the repo's setup command wrote at Start, kept beside the item's log.
import { isThere, readTextFile } from "../../kernel/fs-safe/index.js";
import { parseJsonLine } from "../../kernel/json-line/index.js";
import type { SetupFile } from "../worktrees/index.js";

/** The files setup wrote at Start, with the mode and blob it left: `[path, mode, blob or null]` each. */
export const SETUP_FILES_FILE = "setup-files.json";
const MAX_BYTES = 256 * 1024 * 1024;

/**
 * The files setup wrote at Start, by path; none when the item has no record of them. A record that
 * is there but cannot be read goes to `log`: the files then count as the agent's change again.
 */
export async function readSetupFiles(path: string, log?: (text: string) => void): Promise<Map<string, SetupFile>> {
  const files = new Map<string, SetupFile>();
  const read = await readTextFile(path, { maxBytes: MAX_BYTES });
  const parsed = read.ok ? parseJsonLine(read.value.trim()) : undefined;
  if (parsed?.ok !== true || !Array.isArray(parsed.value)) {
    if (isThere(path)) log?.("the record of what setup wrote cannot be read");
    return files;
  }
  for (const entry of parsed.value as unknown[]) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string" && (typeof entry[2] === "string" || entry[2] === null)) files.set(entry[0], { mode: entry[1], blob: entry[2] });
  }
  return files;
}
