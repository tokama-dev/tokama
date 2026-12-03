// Whether a repo can define Codex MCP servers of its own: Codex loads `.codex/config.toml` from the project
// root (the folder that holds `.git`, a folder or, in a worktree, a file) and from the folders below it, for
// a project the person trusted. Only the existence of a file is asked here; its text is never read.
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { hasCode } from "../../../kernel/errno/index.js";

/** Whether the path is there. An error other than "not there" counts as there: the answer is used to keep a repo's servers out, so a doubt leans to yes. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !(hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR"));
  }
}

/**
 * Whether `.codex/config.toml` exists in `folder` or in a folder above it, up to and including the one that holds `.git`.
 * Without a `.git` above `folder`, only `folder` is looked at: the folders further up are no project, and the person's own
 * `~/.codex/config.toml` may be one of them.
 */
export async function repoCodexConfigExists(folder: string): Promise<boolean> {
  const start = resolve(folder);
  const folders = [start];
  let rooted = false;
  for (let current = start; ; ) {
    if (await exists(join(current, ".git"))) {
      rooted = true;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    folders.push(parent);
    current = parent;
  }
  for (const candidate of rooted ? folders : [start]) if (await exists(join(candidate, ".codex", "config.toml"))) return true;
  return false;
}
