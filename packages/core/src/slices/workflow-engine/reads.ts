// An item that reads several repos: who may, which repos, and what the agent opened in each.
import { posix } from "node:path";
import type { AgentCallEvent, CommandErrorCode, RepoId, WorkflowRecord } from "../../kernel/schemas/index.js";
import { MAX_READ_REPOS } from "../../kernel/schemas/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { SANDBOX_PLACEHOLDER_PATHS } from "../../kernel/sandbox/index.js";

/** The workflow that may read other repos in the alpha. Others that only read are one line away. */
const READING_WORKFLOWS: readonly string[] = ["builtin/ask"];

/** True when the workflow may be started with `readRepoIds`: it only reads, and it is one of the reading workflows. */
export const mayReadRepos = (workflow: Pick<WorkflowRecord, "ref" | "uses">): boolean => workflow.uses.repos.picked === "read" && READING_WORKFLOWS.includes(workflow.ref);

export interface ReadsRefusal {
  readonly code: CommandErrorCode;
  readonly message: string;
}

export interface ReadRepoFacts {
  readonly id: RepoId;
  /** The repo's code stays on this machine. */
  readonly localOnly?: boolean | undefined;
}

/**
 * What a start's `readRepoIds` must satisfy before any file or git is touched: the workflow may
 * read, the list is short and has no repeats or the item's own repo, every repo is set up, and no
 * repo that stays on this machine goes to a cloud step. The caller then checks the folders.
 */
export function checkReadRepoIds(input: {
  readonly workflow: Pick<WorkflowRecord, "ref" | "name" | "uses">;
  readonly mainRepoId: RepoId;
  readonly readRepoIds: readonly RepoId[];
  readonly repo: (id: RepoId) => ReadRepoFacts | undefined;
  /** A step of the workflow runs on a cloud agent. */
  readonly cloud: boolean;
}): Result<readonly RepoId[], ReadsRefusal> {
  const { workflow, mainRepoId, readRepoIds } = input;
  if (!mayReadRepos(workflow)) return err({ code: "reads_not_allowed", message: `${workflow.name} cannot read other repos. Only Ask can for now.` });
  if (readRepoIds.length > MAX_READ_REPOS) return err({ code: "too_many_reads", message: `An item reads at most ${MAX_READ_REPOS} more repos; ${readRepoIds.length} were given.` });
  if (new Set(readRepoIds).size !== readRepoIds.length) return err({ code: "invalid_request", message: "A repo is listed twice to read." });
  if (readRepoIds.includes(mainRepoId)) return err({ code: "invalid_request", message: `${mainRepoId} is the repo of the item already; it needs no entry to read.` });
  const folders = readFolders([mainRepoId, ...readRepoIds]);
  if (!folders.ok) return err({ code: "invalid_request", message: folders.error });
  for (const id of readRepoIds) {
    const known = input.repo(id);
    if (known === undefined) return err({ code: "read_repo_unknown", message: `No repo ${id}.` });
    if (input.cloud && known.localOnly === true) {
      return err({ code: "read_repo_local_only", message: `${id} keeps its code on this machine, and ${workflow.name} runs on a cloud agent. Use a local agent, or do not read ${id}.` });
    }
  }
  return ok(readRepoIds);
}

/**
 * The folder name of each repo of an item that reads several repos, in the same order: one core
 * rule for every place that names a folder. Names are unique inside the item's folder, have no
 * leading dot and are never a name the sandbox makes placeholders for (all of those start with a
 * dot). The folder is the repo's id, which is lower-case words and hyphens.
 */
export function readFolders(repoIds: readonly string[]): Result<readonly string[], string> {
  const seen = new Set<string>();
  for (const id of repoIds) {
    const folder = id;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(folder) || SANDBOX_PLACEHOLDER_PATHS.some((path) => path.split("/")[0] === folder)) {
      return err(`${id} cannot be a folder name in an item that reads several repos.`);
    }
    if (seen.has(folder)) return err(`Two repos would share the folder ${folder}.`);
    seen.add(folder);
  }
  return ok(repoIds);
}

/** The attempt's list of files the agent opened, in the attempt's folder: one `<repo id>\t<path>` per line. */
export const OPENED_FILE = "opened.txt";

const OPENED_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
/** More than this many entries in one attempt are counted but not listed. */
export const MAX_OPENED_LINES = 5_000;

/**
 * The repo and the path a Read, Grep or Glob call names, when the path is inside one of the repo
 * folders of the call's working folder (the stream parser gives paths relative to it). A folder
 * counts once, so a search of a whole repo counts as one entry: counts undercount what Grep reads.
 */
export function openedEntry(event: Extract<AgentCallEvent, { type: "tool_call" }>, repoIds: readonly string[]): { readonly repoId: string; readonly path: string } | undefined {
  if (!OPENED_TOOLS.has(event.name)) return undefined;
  for (const key of ["file_path", "path"]) {
    const value = event.input[key];
    if (typeof value !== "string" || value === "" || value.startsWith("outside:")) continue;
    const path = posix.normalize(value.replaceAll("\\", "/")).replace(/^\.\//, "");
    const repoId = path.split("/", 1)[0] ?? "";
    if (repoIds.includes(repoId) && !path.startsWith("../") && !/[\t\n\r]/.test(path)) return { repoId, path };
  }
  return undefined;
}

/** The different files per repo in an `opened.txt`, in the order the repos are given; a repo with none counts 0. */
export function countOpened(text: string, repoIds: readonly string[]): Array<{ repoId: RepoId; files: number }> {
  const seen = new Map<string, Set<string>>(repoIds.map((id) => [id, new Set()]));
  for (const line of text.split("\n")) {
    const [repoId, path] = line.split("\t");
    if (repoId !== undefined && path !== undefined) seen.get(repoId)?.add(path);
  }
  return repoIds.map((repoId) => ({ repoId: repoId as RepoId, files: seen.get(repoId)?.size ?? 0 }));
}
