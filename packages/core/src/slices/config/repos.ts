// Repos: `<tokama home>/repos.yaml`, the repo folders on this machine. Paths are host-local
// settings; everything else refers to a repo by its id.
import { homedir } from "node:os";
import { isAbsolute, join, normalize, posix, sep } from "node:path";
import { z } from "zod";
import { simpleCommandProblem } from "../../kernel/command-policy/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { RepoMcpChoice } from "../../kernel/ports/index.js";
import { MAX_CHECK_CHARS, MAX_SERVER_NAME, type RepoId, RepoIdSchema } from "../../kernel/schemas/index.js";
import { readConfigFile, resolveHomePath } from "./read.js";
import { CONFIG_FORMAT, type ConfigError, parseYaml } from "./yaml-file.js";

export interface Repo {
  readonly id: RepoId;
  /** Absolute path of the repo on this machine. */
  readonly path: string;
  /** The remote URL, when the repo has one. */
  readonly remote?: string;
  readonly baseBranch: string;
  /** Where item worktrees go, relative to the repo. */
  readonly worktreeFolder: string;
  /** The repo's default check commands, each one simple command; empty when none are set. */
  readonly checks: readonly string[];
  /** One simple command for new worktrees of this repo, run before the checks; a workflow's own setup replaces it. */
  readonly setup?: string;
  /** What the person chose for the MCP servers the repo's own files define. Absent: they do not start. */
  readonly mcpServers?: RepoMcpChoice;
}

/** The most server names `approved` keeps: as many as an adapter reads. */
export const MAX_APPROVED_MCP_SERVERS = 100;
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** The most checks a repo may list: as many as a step runs and the engine API carries. */
export const MAX_CHECKS = 20;

export const DEFAULT_WORKTREE_FOLDER = ".tokama/wt";

// Branch names and remotes reach git as arguments: nothing that reads as an option or a range.
export const BRANCH = /^(?![-+/.])(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!(?:@|HEAD)$)[A-Za-z0-9._/@+-]+(?<![/.])(?<!\.lock)$/;
/** The most characters a base branch name may have: the setup query's summary carries it. */
export const MAX_BRANCH = 100;
// No whitespace and no control characters (NUL included).
const REMOTE = /^(?!-)[^\s\p{Cc}]+$/u;

/** A worktree folder must stay inside the repo, not be the repo itself, and stay out of .git. */
function isWorktreeFolder(folder: string): boolean {
  if (isAbsolute(folder) || folder.startsWith("~")) return false;
  const parts = posix.normalize(folder.replaceAll("\\", "/")).split("/").filter((part) => part !== "" && part !== ".");
  return parts.length > 0 && !parts.includes("..") && parts[0]!.toLowerCase() !== ".git";
}

/** A check or setup command: at most MAX_CHECK_CHARS, one simple command on one line. */
const commandText = z.string().max(MAX_CHECK_CHARS).superRefine((command, ctx) => {
  const problem = simpleCommandProblem(command);
  if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
});

const RepoEntrySchema = z.strictObject({
  id: RepoIdSchema,
  path: z
    .string()
    .min(1)
    .refine((path) => !path.includes("\0"), "can't contain a NUL character")
    .refine((path) => isAbsolute(path) || path.startsWith("~/"), "must be a full path, such as /home/me/code/orders-api or ~/code/orders-api"),
  remote: z.string().regex(REMOTE, "must be a URL with no spaces or control characters, not starting with '-'").optional(),
  base_branch: z.string().regex(BRANCH, "must be a branch name, such as main"),
  worktree_folder: z
    .string()
    .min(1)
    .refine((folder) => !folder.includes("\0"), "can't contain a NUL character")
    .refine(isWorktreeFolder, "must be a folder inside the repo and outside .git, such as .tokama/wt")
    .optional(),
  checks: z.array(commandText).max(MAX_CHECKS).optional(),
  // A blank or empty `setup:` is no setup, not a problem with the file.
  setup: z.preprocess((value) => (value === null || (typeof value === "string" && value.trim() === "") ? undefined : value), commandText.optional()),
  // Set by the person in the app, per machine: a repo must not be able to turn its own servers on, so this is never read from the repo.
  // `approved` holds a server's name and the SHA-256 of its definition when the person started the repo's servers: hashes only, never a definition.
  mcp_servers: z
    .strictObject({
      start: z.boolean(),
      approved: z
        .record(z.string().min(1).max(MAX_SERVER_NAME), z.string().regex(FINGERPRINT, "must be a SHA-256 in lowercase hex"))
        .refine((approved) => Object.keys(approved).length <= MAX_APPROVED_MCP_SERVERS, `can't name more than ${MAX_APPROVED_MCP_SERVERS} servers`)
        .optional(),
    })
    .optional(),
});

export const ReposFileSchema = z
  .strictObject({
    format: z.literal(CONFIG_FORMAT),
    repos: z.array(RepoEntrySchema),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.repos.forEach((repo, index) => {
      if (seen.has(repo.id)) ctx.addIssue({ code: "custom", path: ["repos", index, "id"], message: `'${repo.id}' is used by an earlier repo` });
      seen.add(repo.id);
    });
  });

export interface LoadReposOptions {
  /** Tokama's home folder (`~/.tokama`), which holds `repos.yaml`. */
  readonly tokamaHome: string;
  /** What `~/` in a repo path stands for. Default: the user's home folder. */
  readonly home?: string;
}

export const REPOS_FILE = "repos.yaml";

/** `repos.yaml` as it is now. */
export interface ReposFile {
  /** The file to write: the real file behind a link, or where a new file goes. */
  readonly path: string;
  /** Undefined when there is no file yet. */
  readonly text: string | undefined;
  readonly repos: Repo[];
}

/** The repos in `repos.yaml`, in file order. No file: no repos. A linked file is followed. */
export async function loadRepos(options: LoadReposOptions): Promise<Result<Repo[], ConfigError>> {
  const file = await readReposFile(options);
  return file.ok ? ok(file.value.repos) : file;
}

/** `repos.yaml` with its text and repos; `loadRepos` and the edits read it through this. */
export async function readReposFile(options: LoadReposOptions): Promise<Result<ReposFile, ConfigError>> {
  const link = join(options.tokamaHome, REPOS_FILE);
  const real = await resolveHomePath(link, REPOS_FILE);
  if (!real.ok) return err({ problems: [real.error] });
  const content = real.value === undefined ? ok(undefined) : await readConfigFile(real.value, REPOS_FILE);
  if (!content.ok) return err({ problems: [content.error] });
  const path = real.value ?? link;
  if (content.value === undefined) return ok({ path, text: undefined, repos: [] });
  const parsed = parseYaml(ReposFileSchema, content.value, REPOS_FILE);
  if (!parsed.ok) return err({ problems: parsed.error });
  const home = options.home ?? homedir();
  return ok({
    path,
    text: content.value,
    repos: parsed.value.repos.map((entry) => ({
      id: entry.id,
      path: withoutTrailingSep(normalize(entry.path.startsWith("~/") ? join(home, entry.path.slice(2)) : entry.path)),
      ...(entry.remote === undefined ? {} : { remote: entry.remote }),
      baseBranch: entry.base_branch,
      worktreeFolder: entry.worktree_folder ?? DEFAULT_WORKTREE_FOLDER,
      checks: entry.checks?.map((command) => command.trim()) ?? [],
      ...(entry.setup === undefined ? {} : { setup: entry.setup.trim() }),
      ...(entry.mcp_servers === undefined ? {} : { mcpServers: { start: entry.mcp_servers.start, approved: { ...entry.mcp_servers.approved } } }),
    })),
  });
}

const withoutTrailingSep = (path: string): string => (path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path);
