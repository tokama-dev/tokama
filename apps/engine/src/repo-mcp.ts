// The MCP servers a repo's own files define (`.mcp.json`, `.codex/config.toml`): which there are, what the
// person chose for them, and the choice to store when a command changes it. Nothing here starts a server;
// each AI CLI adapter reads the names and the fingerprints of the definitions from the repo's main checkout.
import { MAX_REPO_MCP_NAMES, REPO_MCP_FILES, type AiCliAdapter, type ProcessRunner, type RepoMcpChoice, type RepoMcpFile, type RepoMcpServers } from "@tokama/core";

/** What the repo's files define now: each server's name with the fingerprint of its definition, and the files they are in. */
export interface RepoMcpFound {
  readonly files: readonly RepoMcpFile[];
  readonly servers: Readonly<Record<string, string>>;
}

export const NO_REPO_MCP: RepoMcpFound = { files: [], servers: {} };

export interface RepoMcpReader {
  readonly adapters: readonly AiCliAdapter[];
  readonly runner: ProcessRunner;
  /** The environment a CLI is asked in, per CLI: its extra variables, such as `CODEX_HOME`. */
  readonly env: (adapter: AiCliAdapter) => Readonly<Record<string, string>>;
  /** Tokama's own run folder, when the engine has a home: where a CLI's scratch folder is made. */
  readonly runDir?: string | undefined;
}

/** The servers the repo's files define, from every adapter that reads one; an adapter that cannot answer adds nothing. */
export async function readRepoMcp(reader: RepoMcpReader, repoPath: string, signal: AbortSignal): Promise<RepoMcpFound> {
  const listings = await Promise.all(
    reader.adapters.map((adapter) => adapter.repoMcpServers?.({ repoPath, runner: reader.runner, env: reader.env(adapter), signal, ...(reader.runDir !== undefined && { runDir: reader.runDir }) }).catch(() => undefined) ?? Promise.resolve(undefined)),
  );
  // No prototype: a server named `__proto__` is a name like any other, not a write that is lost.
  const servers: Record<string, string> = Object.create(null) as Record<string, string>;
  const files: RepoMcpFile[] = [];
  for (const listing of listings) {
    if (listing === undefined) continue;
    if (!files.includes(listing.file)) files.push(listing.file);
    // A name both files define with different definitions keeps the first file's fingerprint, so the other CLI sees it as changed and leaves it out: it fails closed.
    for (const [name, fingerprint] of Object.entries(listing.servers)) if (!Object.hasOwn(servers, name)) servers[name] = fingerprint;
  }
  return { files: REPO_MCP_FILES.filter((file) => files.includes(file)), servers };
}

/** The answer to the client: at most `MAX_REPO_MCP_NAMES` names, and, while the repo's servers are started, the ones that are new or changed since. */
export function repoMcpAnswer(found: RepoMcpFound, choice: RepoMcpChoice | undefined): RepoMcpServers {
  const names = Object.keys(found.servers);
  const start = choice?.start === true;
  const changed = start ? names.filter((name) => !Object.hasOwn(choice.approved, name) || choice.approved[name] !== found.servers[name]) : [];
  return { names: names.slice(0, MAX_REPO_MCP_NAMES), more: Math.max(0, names.length - MAX_REPO_MCP_NAMES), files: [...found.files], start, changed: changed.slice(0, MAX_REPO_MCP_NAMES) };
}

/**
 * The choice to store after a command, or undefined to leave the stored one as it is.
 * - Off to on approves everything the repo defines now. On while it is on changes nothing: saving other settings must never approve a server that changed since.
 * - Off forgets what was approved.
 * - `approve` approves the current definition of each named server that the repo still defines; only while the servers are on.
 */
export function nextRepoMcp(current: RepoMcpChoice | undefined, found: RepoMcpFound, input: { readonly start?: boolean | undefined; readonly approve?: readonly string[] | undefined }): RepoMcpChoice | undefined | "not_started" {
  if (input.start === undefined && input.approve === undefined) return undefined;
  const start = input.start ?? current?.start === true;
  if (!start) return input.approve === undefined ? { start: false, approved: {} } : "not_started";
  const approved: Record<string, string> = current?.start === true ? { ...current.approved } : { ...found.servers };
  for (const name of input.approve ?? []) if (Object.hasOwn(found.servers, name)) approved[name] = found.servers[name]!;
  return { start: true, approved };
}
