// The MCP servers a Claude Code step gets: the ones the person set up for every repo (user scope), for
// this repo (local scope, kept in the CLI's own global file under the repo's main checkout), and the
// repo's own `.mcp.json` (project scope). Later scopes win over earlier ones, as in the CLI. A repo's file
// is a command line from the repo, so its servers start only when the person started them for the repo,
// and only with the definition they approved (a fingerprint); the names left out are reported.
//
// A server's definition can hold secrets (`env`, `headers`, a token in a URL). So the definitions go
// from the CLI's files to one file of this call, mode 0600 in a folder of mode 0700, and nowhere else:
// no log line, event, record or error carries one, and a file that cannot be read or parsed is left
// out without a word about its text. Only the names leave this module.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { readTextFile, replaceTextSync } from "../../../kernel/fs-safe/index.js";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import { repoServerLeftOut, type ConnectionHandOver, type RepoMcpChoice } from "../../../kernel/ports/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";
import { ToolNameSchema, type SkippedRepoServer } from "../../../kernel/schemas/index.js";
import { textValuesIn } from "../../../kernel/text/index.js";

// Known limit: while a call runs, a connection's secret is in the call's config file (mode 0600) and, for a
// stdio server, in the server's environment. The agent's shell runs as the same user, so it can read both.
// Tokama keeps the secret out of every log, record, prompt and error, not out of the agent's own reach. See
// issue #796.

/** The CLI's global file is often several MB, one entry for each project the person ever opened. */
const MAX_GLOBAL_BYTES = 64 * 1024 * 1024;
const MAX_REPO_FILE_BYTES = 1024 * 1024;
const MAX_SERVERS = 100;
/** A name the CLI would not change when it builds the tool names (`mcp__<name>__<tool>`), so the permission rule matches. */
const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

type ServerDefinition = Readonly<Record<string, unknown>>;
export type McpServerSet = Readonly<Record<string, ServerDefinition>>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The `mcpServers` of a parsed file, without the entries that are no object or have an unsafe name. */
function serversOf(value: unknown): McpServerSet {
  if (!isRecord(value) || !isRecord(value["mcpServers"])) return {};
  const found: Record<string, ServerDefinition> = {};
  for (const [name, definition] of Object.entries(value["mcpServers"])) {
    if (SAFE_NAME.test(name) && isRecord(definition)) found[name] = definition;
  }
  return found;
}

/** The strings of a list in a project entry of the CLI's global file. */
function namesOf(entry: unknown, key: string): string[] {
  const list = isRecord(entry) ? entry[key] : undefined;
  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/** The parsed JSON of a file; undefined when it cannot be read or parsed, whatever the reason. */
async function readJson(path: string, maxBytes: number): Promise<unknown> {
  const text = await readTextFile(path, { maxBytes });
  if (!text.ok) return undefined;
  try {
    return JSON.parse(text.value);
  } catch {
    return undefined;
  }
}

export interface McpSources {
  /** The CLI's own global file (`~/.claude.json`); the person's own, so a link at its path is followed. */
  readonly globalFile: string;
  /** The call's working directory: the worktree, where the branch's own `.mcp.json` is. */
  readonly cwd: string;
  /** The repo's main checkout: the key of the repo's local-scope servers in the global file, and the place of `.mcp.json` when `cwd` has none. */
  readonly repoPath?: string | undefined;
  /** What the person chose for the repo's own `.mcp.json`. Absent: none of its servers starts. */
  readonly repoMcp?: RepoMcpChoice | undefined;
}

export interface ReadMcpServers {
  readonly servers: McpServerSet;
  /** The servers in the repo's `.mcp.json` that are left out, each with the reason: the switch is off, the name was never approved, its definition changed since, or it has no fingerprint. */
  readonly skipped: readonly SkippedRepoServer[];
}

/**
 * Every server of the three scopes, merged by name; the repo's `.mcp.json` only adds the servers the person
 * started for the repo and approved as they are now. Never throws; a source that cannot be read adds nothing.
 */
export async function readMcpServers(sources: McpSources): Promise<ReadMcpServers> {
  const global = await readJson(await realpath(sources.globalFile).catch(() => sources.globalFile), MAX_GLOBAL_BYTES);
  const user = serversOf(global);
  let local: McpServerSet = {};
  // The person's own "no" for this repo, kept by the CLI in the repo's entry: servers turned off, and servers of `.mcp.json` rejected.
  const disabled = new Set<string>();
  const rejected = new Set<string>();
  const projects = isRecord(global) ? global["projects"] : undefined;
  if (isRecord(projects) && sources.repoPath !== undefined) {
    // The CLI keys a project by the path it was started in: the path as given, or with its links resolved.
    const real = await realpath(sources.repoPath).catch(() => sources.repoPath);
    for (const key of new Set([sources.repoPath, real])) {
      const entry = projects[key as string];
      local = { ...local, ...serversOf(entry) };
      for (const name of namesOf(entry, "disabledMcpServers")) disabled.add(name);
      for (const name of namesOf(entry, "disabledMcpjsonServers")) rejected.add(name);
    }
  }
  let project = serversOf(await readJson(join(sources.cwd, ".mcp.json"), MAX_REPO_FILE_BYTES));
  if (Object.keys(project).length === 0 && sources.repoPath !== undefined) project = serversOf(await readJson(join(sources.repoPath, ".mcp.json"), MAX_REPO_FILE_BYTES));
  // What the person rejected or turned off is their own "no", not a server Tokama left out. A name the local scope defines too is the local one.
  const started: Record<string, ServerDefinition> = {};
  const skipped: SkippedRepoServer[] = [];
  for (const [name, definition] of Object.entries(project)) {
    if (rejected.has(name) || disabled.has(name) || Object.hasOwn(local, name)) continue;
    // A definition nested too deep has no fingerprint: it cannot be approved, so it is left out and named.
    const reason = repoServerLeftOut(sources.repoMcp, name, jsonFingerprint(definition));
    if (reason === undefined) started[name] = definition;
    else skipped.push({ name, reason });
  }
  const merged = { ...user, ...started, ...local };
  return { servers: Object.fromEntries(Object.entries(merged).filter(([name]) => !disabled.has(name)).slice(0, MAX_SERVERS)), skipped: skipped.slice(0, MAX_SERVERS) };
}

/** The servers in the repo's `.mcp.json`, from its main checkout, by name with the fingerprint of the definition. A definition nested too deep has none and is left out: it cannot be approved. Starts nothing. Never throws. */
export async function readRepoMcpFile(repoPath: string): Promise<Readonly<Record<string, string>>> {
  const servers = serversOf(await readJson(join(repoPath, ".mcp.json"), MAX_REPO_FILE_BYTES));
  const found: Array<[string, string]> = [];
  for (const [name, definition] of Object.entries(servers).slice(0, MAX_SERVERS)) {
    const fingerprint = jsonFingerprint(definition);
    if (fingerprint !== undefined) found.push([name, fingerprint]);
  }
  return Object.fromEntries(found);
}

/** The config file of one call. `remove` deletes its folder; call it once the call is over, whatever way it ended. */
export interface McpConfigFile {
  readonly path: string;
  /** The names of the servers in the file. */
  readonly servers: readonly string[];
  /** The texts in the definitions that could be secrets: what an error of the call must not repeat. */
  readonly secrets: ReadonlySet<string>;
  remove(): void;
}

/**
 * Removes the folders an earlier engine left when it was killed mid-call. Only for a runtime that is
 * made once per engine start, before any call: a folder of a running call would go too.
 */
export function sweepMcpConfigs(runDir: string): void {
  try {
    for (const name of readdirSync(runDir)) if (name.startsWith("mcp-")) rmSync(join(runDir, name), { recursive: true, force: true });
  } catch {
    // No folder yet, or it cannot be listed: nothing to remove.
  }
}

/** The servers of a call's connections, for its own config file, and what the call may use of them. */
export interface ConnectionServers {
  readonly servers: McpServerSet;
  /** For each server in `servers`, the tools the call may use, one by one. */
  readonly tools: Readonly<Record<string, readonly string[]>>;
  /** For each server in `servers`, the tools of its stored listing that the call may not use: they get a deny rule, which no allow rule of the person's can override. */
  readonly denied: Readonly<Record<string, readonly string[]>>;
  /** The connection id behind each server name of the file, for the records and logs. */
  readonly ids: Readonly<Record<string, string>>;
  /** Every secret value, revealed: what an error of the call must not repeat, whatever its length. */
  readonly secrets: ReadonlySet<string>;
}

/** A random word for each call, put before a connection's id in the server name: no rule that was written before the call can name its server. */
export const newCallPrefix = (): string => `tk${randomBytes(3).toString("hex")}_`;

/**
 * The connections as servers of the call's config file: a stdio one gets its plain and secret variables
 * in `env`, an http one its secret headers. A connection with no allowed tool is left out. A name the CLI
 * would change, a tool name that is not one, or two connections with one name fails the whole call, with a
 * message that holds none of the values. Writes nothing.
 *
 * The server's name is `prefix` and the id, so a prefix that is new for each call keeps an allow rule
 * from the person's settings (`mcp__<id>`, `mcp__<id>__*`) from matching it; `ids` maps the name back.
 */
export function connectionServers(connections: readonly ConnectionHandOver[], prefix = ""): Result<ConnectionServers, string> {
  const servers: Record<string, ServerDefinition> = {};
  const tools: Record<string, readonly string[]> = {};
  const denied: Record<string, readonly string[]> = {};
  const ids: Record<string, string> = {};
  const secrets = new Set<string>();
  for (const connection of connections) {
    if (connection.tools.length === 0) continue;
    const name = `${prefix}${connection.id}`;
    if (!SAFE_NAME.test(name)) return err(`A connection has a name Claude Code cannot use: it may hold only letters, digits, _ and -, at most ${64 - prefix.length}.`);
    if (Object.hasOwn(servers, name)) return err("Two connections of the step have the same name.");
    if (!connection.tools.every((tool) => ToolNameSchema.safeParse(tool).success)) return err("A connection has an allowed tool with a name Claude Code cannot use.");
    const target = connection.server;
    const revealed = Object.entries(target.secrets).map(([secretName, secret]): [string, string] => [secretName, secret.reveal()]);
    for (const [, value] of revealed) if (value !== "") secrets.add(value);
    servers[name] =
      target.transport === "stdio"
        ? { type: "stdio", command: target.command, args: [...target.args], env: { ...target.env, ...Object.fromEntries(revealed) } }
        : { type: "http", url: target.url, headers: Object.fromEntries(revealed) };
    tools[name] = [...new Set(connection.tools)];
    denied[name] = (connection.denied ?? []).filter((tool) => ToolNameSchema.safeParse(tool).success);
    ids[name] = connection.id;
  }
  return ok({ servers, tools, denied, ids, secrets });
}

/**
 * Writes the servers to a new file of mode 0600 in a new folder of mode 0700 under `runDir`; `secrets` are
 * added to the texts an error must not repeat. Undefined
 * when there is no server, or the file cannot be written (the call then runs with no MCP server).
 */
export function writeMcpConfig(runDir: string, servers: McpServerSet, secrets: Iterable<string> = []): McpConfigFile | undefined {
  const names = Object.keys(servers);
  if (names.length === 0) return undefined;
  let folder: string | undefined;
  try {
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    folder = mkdtempSync(join(runDir, "mcp-"));
    const path = join(folder, "config.json");
    const written = replaceTextSync(path, `${JSON.stringify({ mcpServers: servers })}\n`, 0o600);
    if (!written.ok) throw new Error("not written");
    const made = folder;
    return { path, servers: names, secrets: new Set([...textValuesIn(servers), ...secrets]), remove: () => rmSync(made, { recursive: true, force: true }) };
  } catch {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    return undefined;
  }
}
