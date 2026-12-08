// Where a repo was when it was removed from Tokama, for Discard of the items it leaves behind.
// Item records hold no absolute paths, so once repos.yaml no longer names the repo nothing else
// knows where its worktrees are. `removed-repos.json` in the Tokama home keeps that: written by
// `removeRepo` before repos.yaml changes, read by the engine, never part of an item record.
import { join } from "node:path";
import { z } from "zod";
import { readJsonFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { type RepoId, RepoIdSchema } from "../../kernel/schemas/index.js";

export const REMOVED_REPOS_FILE = "removed-repos.json";
const MAX_BYTES = 1024 * 1024;

/** What Discard needs of a repo that is no longer set up. */
export interface RemovedRepo {
  /** Absolute path of the repo's folder when it was removed. */
  readonly path: string;
  /** Where item worktrees were, relative to the repo. */
  readonly worktreeFolder: string;
  /** The repo's git common dir when it was removed; absent when git could not read the folder. A folder that holds a repo with another git dir is not this repo. */
  readonly gitDir?: string;
}

const EntrySchema = z.strictObject({ path: z.string().min(1), worktreeFolder: z.string().min(1), gitDir: z.string().min(1).optional() });
const FileSchema = z.strictObject({ repos: z.record(z.string(), EntrySchema) });

/** The removed repos by id; empty when the file is missing or cannot be read. */
export async function loadRemovedRepos(tokamaHome: string): Promise<ReadonlyMap<RepoId, RemovedRepo>> {
  const read = await readJsonFile(join(tokamaHome, REMOVED_REPOS_FILE), { maxBytes: MAX_BYTES });
  const parsed = read.ok ? FileSchema.safeParse(read.value) : undefined;
  const found = new Map<RepoId, RemovedRepo>();
  if (parsed?.success !== true) return found;
  for (const [id, entry] of Object.entries(parsed.data.repos)) {
    const repoId = RepoIdSchema.safeParse(id);
    if (repoId.success) found.set(repoId.data, { path: entry.path, worktreeFolder: entry.worktreeFolder, ...(entry.gitDir !== undefined && { gitDir: entry.gitDir }) });
  }
  return found;
}

/** Keeps `repo` under `id`, replacing an earlier entry of the same id. A file that cannot be read is replaced: it holds nothing Tokama can use. */
export async function rememberRemovedRepo(tokamaHome: string, id: RepoId, repo: RemovedRepo): Promise<Result<void, string>> {
  const repos: Record<string, RemovedRepo> = Object.fromEntries(await loadRemovedRepos(tokamaHome));
  repos[id] = repo;
  const written = replaceTextSync(join(tokamaHome, REMOVED_REPOS_FILE), `${JSON.stringify({ repos }, null, 2)}\n`, 0o600);
  return written.ok ? ok(undefined) : err(written.error.code ?? written.error.reason);
}
