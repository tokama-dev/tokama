// The state of each submodule folder when the item started (`submodule-folders.json` in the item's
// folder): the record that `stage` compares the folders against, so a change inside one fails the step.
import { readTextFile } from "../../kernel/fs-safe/index.js";
import { parseJsonLine } from "../../kernel/json-line/index.js";
import type { SubmoduleState } from "../../kernel/git/index.js";

export const SUBMODULE_FOLDERS_FILE = "submodule-folders.json";
const MAX_BYTES = 4 * 1024 * 1024;

export function submoduleFoldersText(states: readonly SubmoduleState[]): string {
  return `${JSON.stringify(states)}\n`;
}

/** Path → state at Start; undefined when there is no record, or it cannot be read. */
export async function readSubmoduleFolders(path: string): Promise<Map<string, string> | undefined> {
  const read = await readTextFile(path, { maxBytes: MAX_BYTES });
  const parsed = read.ok ? parseJsonLine(read.value.trim()) : undefined;
  if (parsed?.ok !== true || !Array.isArray(parsed.value)) return undefined;
  const folders = new Map<string, string>();
  for (const entry of parsed.value as unknown[]) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { path: folder, state } = entry as { path?: unknown; state?: unknown };
    if (typeof folder !== "string" || typeof state !== "string") return undefined;
    folders.set(folder, state);
  }
  return folders;
}
