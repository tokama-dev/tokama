// Where a repo was when it was removed from Tokama, for Discard of the items it leaves behind.
// Item records hold no absolute paths, so once repos.yaml no longer names the repo nothing else
// knows where its worktrees are. `removed-repos.json` in the Tokama home keeps that: written by
// `removeRepo` before repos.yaml changes, read by the engine, never part of an item record.
import { join } from "node:path";
import { z } from "zod";
import { readJsonFile, readTextFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { type RepoId, RepoIdSchema } from "../../kernel/schemas/index.js";

export const REMOVED_REPOS_FILE = "removed-repos.json";
const MAX_BYTES = 1024 * 1024;
const FORMAT = 1;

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
const FileSchema = z.looseObject({ format: z.literal(FORMAT), repos: z.record(z.string(), z.unknown()) });

/** The entries of a parsed file that are valid; one bad entry does not drop the others. */
function entriesOf(value: unknown): Map<RepoId, RemovedRepo> {
  const found = new Map<RepoId, RemovedRepo>();
  const file = FileSchema.safeParse(value);
  if (!file.success) return found;
  for (const [id, raw] of Object.entries(file.data.repos)) {
    const repoId = RepoIdSchema.safeParse(id);
    const entry = EntrySchema.safeParse(raw);
    if (repoId.success && entry.success) found.set(repoId.data, { path: entry.data.path, worktreeFolder: entry.data.worktreeFolder, ...(entry.data.gitDir !== undefined && { gitDir: entry.data.gitDir }) });
  }
  return found;
}

/** The removed repos by id; empty when the file is missing or cannot be read. */
export async function loadRemovedRepos(tokamaHome: string): Promise<ReadonlyMap<RepoId, RemovedRepo>> {
  const read = await readJsonFile(join(tokamaHome, REMOVED_REPOS_FILE), { maxBytes: MAX_BYTES });
  return read.ok ? entriesOf(read.value) : new Map();
}

/**
 * Keeps `repo` under `id`, replacing an earlier entry of the same id. Only a missing file counts
 * as empty: a file that cannot be read is an error, and one that does not hold the format (or
 * has entries that are not valid) is copied to `removed-repos.json.invalid` before it is replaced.
 */
export async function rememberRemovedRepo(tokamaHome: string, id: RepoId, repo: RemovedRepo): Promise<Result<void, string>> {
  const file = join(tokamaHome, REMOVED_REPOS_FILE);
  const read = await readTextFile(file, { maxBytes: MAX_BYTES });
  let repos: Record<string, RemovedRepo> = {};
  if (read.ok) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.value);
    } catch {
      parsed = undefined;
    }
    const kept = entriesOf(parsed);
    const whole = FileSchema.safeParse(parsed);
    if (!whole.success || kept.size !== Object.keys(whole.data.repos).length) {
      const saved = replaceTextSync(`${file}.invalid`, read.value, 0o600);
      if (!saved.ok) return err(saved.error.code ?? saved.error.reason);
    }
    repos = Object.fromEntries(kept);
  } else if (read.error.reason !== "not_found") {
    return err(read.error.code ?? read.error.reason);
  }
  repos[id] = repo;
  const written = replaceTextSync(file, `${JSON.stringify({ format: FORMAT, repos }, null, 2)}\n`, 0o600);
  return written.ok ? ok(undefined) : err(written.error.code ?? written.error.reason);
}
