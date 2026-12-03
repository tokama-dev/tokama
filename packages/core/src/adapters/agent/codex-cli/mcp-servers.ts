// The MCP servers a Codex CLI step gets. Codex reads them from its own config (`mcp_servers`, in the
// person's config file and, for a trusted project, the repo's). Tokama asks Codex itself which servers
// it knows (`codex mcp list --json`), so no config file is parsed here and the answer is the one Codex
// would act on. Each server goes back to the call as one `-c mcp_servers=...` override, which also works
// when the person's own config is not loaded (`--ignore-user-config`).
//
// A definition can hold secrets (`env`, headers). No log line, event, record or error carries one, and a
// failed listing says only that it failed. The argument list of a process can be read by every account of
// the machine, so a call whose config is loaded passes no definition at all (Codex has them), and a call
// whose config is not loaded passes the values in the process's environment (`hideSecrets`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import { repoServerApproved, type RepoMcpChoice } from "../../../kernel/ports/index.js";
import { refusedEnvName, type ProcessRunner } from "../../../kernel/process/index.js";
import { MAX_SERVER_NAME } from "../../../kernel/schemas/index.js";
import { textValuesIn } from "../../../kernel/text/index.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";
import type { TomlValue } from "./toml.js";

const MAX_SERVERS = 100;
const MAX_LISTING_LINES = 50_000;
const LIST_TIMEOUT_MS = 10_000;

/** What Codex needs to start a server by itself, besides the settings of its tools and timeouts. */
const STDIO_KEYS = ["command", "args", "env", "env_vars", "cwd"] as const;
const HTTP_KEYS = ["url", "bearer_token_env_var", "http_headers", "env_http_headers", "http_headers_helper"] as const;

export interface CodexMcpServers {
  /** The enabled servers, each as the table `mcp_servers.<name>` takes. */
  readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  /** Every server Codex knows, enabled or not. */
  readonly names: readonly string[];
  /** The servers that are enabled, whether or not this build can pass their definition on. */
  readonly enabled: readonly string[];
  /** The fingerprint of each server's definition (its transport and timeouts), for every name in `names`: what a change of a repo's server shows in. */
  readonly fingerprints: Readonly<Record<string, string>>;
  /** The texts in the definitions that could be secrets. */
  readonly secrets: ReadonlySet<string>;
}

export interface ReadCodexMcpOptions {
  readonly command: readonly [string, ...string[]];
  readonly runner: ProcessRunner;
  /** The call's folder: a repo's own config counts by it. */
  readonly cwd: string;
  /** The call's environment: the person's `CODEX_HOME` decides which config Codex reads. */
  readonly env?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A value the override can carry, or undefined: strings, booleans, safe integers, and lists and tables of those. */
function toToml(value: unknown): TomlValue | undefined {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map(toToml);
    return items.every((item) => item !== undefined) ? (items as TomlValue[]) : undefined;
  }
  if (isRecord(value)) {
    const table: Record<string, TomlValue> = {};
    for (const [key, inner] of Object.entries(value)) {
      const converted = toToml(inner);
      if (converted === undefined) return undefined;
      table[key] = converted;
    }
    return table;
  }
  return undefined;
}

/** One entry of the listing as a server table; undefined for a kind of server this build does not pass on. */
function definitionOf(entry: Record<string, unknown>): Record<string, TomlValue> | undefined {
  const transport = entry["transport"];
  if (!isRecord(transport)) return undefined;
  const keys = transport["type"] === "stdio" ? STDIO_KEYS : transport["type"] === "streamable_http" ? HTTP_KEYS : undefined;
  if (keys === undefined) return undefined;
  const table: Record<string, TomlValue> = {};
  for (const key of [...keys]) {
    const value = transport[key];
    if (value === null || value === undefined) continue;
    const converted = toToml(value);
    if (converted === undefined) return undefined;
    table[key] = converted;
  }
  for (const key of ["startup_timeout_sec", "tool_timeout_sec"] as const) {
    const converted = toToml(entry[key]);
    if (typeof converted === "number") table[key] = converted;
  }
  return Object.keys(table).length === 0 ? undefined : table;
}

/**
 * The servers Codex knows for a call in `cwd`. `undefined` when Codex did not answer or its answer is
 * not the list this reads: the caller decides what that means, and nothing of the answer is kept.
 */
export async function readCodexMcpServers(options: ReadCodexMcpOptions): Promise<CodexMcpServers | undefined> {
  const lines: string[] = [];
  const result = await options.runner.run({
    command: { argv: [...options.command, ...NO_DAEMON, "mcp", "list", "--json", ...NO_DAEMON_FEATURE] },
    cwd: options.cwd,
    timeoutMs: LIST_TIMEOUT_MS,
    signal: options.signal,
    ...(options.env !== undefined && { env: options.env }),
    stdout: { onLine: (line) => void (lines.length < MAX_LISTING_LINES && lines.push(line)) },
  });
  if (result.kind === "not-started" || result.aborted || result.timedOut || result.exitCode !== 0) return undefined;
  let listing: unknown;
  try {
    listing = JSON.parse(lines.join("\n"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(listing)) return undefined;
  const servers: Record<string, Record<string, TomlValue>> = {};
  const names: string[] = [];
  const enabled: string[] = [];
  const fingerprints: Record<string, string> = {};
  for (const entry of listing.slice(0, MAX_SERVERS)) {
    // Any name is safe to pass: the override quotes the key.
    if (!isRecord(entry) || typeof entry["name"] !== "string" || entry["name"] === "" || entry["name"].length > MAX_SERVER_NAME) continue;
    names.push(entry["name"]);
    // The definition only: `enabled`, `auth_status` and the like change when the person signs in or switches a server, not when the repo changes it.
    fingerprints[entry["name"]] = jsonFingerprint({ transport: entry["transport"], startup_timeout_sec: entry["startup_timeout_sec"], tool_timeout_sec: entry["tool_timeout_sec"] });
    if (entry["enabled"] === false) continue;
    enabled.push(entry["name"]);
    const table = definitionOf(entry);
    if (table !== undefined) servers[entry["name"]] = table;
  }
  return { servers, names, enabled, fingerprints, secrets: textValuesIn(servers) };
}

/**
 * The servers Codex knows in a folder that is no project, so the repo's own `.codex/config.toml` is not
 * part of the answer: the person's own servers. The folder is new, empty, and removed again.
 */
export async function readUserCodexMcpServers(options: Omit<ReadCodexMcpOptions, "cwd">): Promise<CodexMcpServers | undefined> {
  let folder: string;
  try {
    folder = mkdtempSync(join(tmpdir(), "tokama-codex-list-"));
  } catch {
    return undefined;
  }
  try {
    return await readCodexMcpServers({ ...options, cwd: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The servers of the repo's own `.codex/config.toml` among the call's, by name with the fingerprint of the definition. Without the person's own list, every server counts as the repo's. */
export function repoCodexServers(inRepo: CodexMcpServers, user: CodexMcpServers | undefined): Readonly<Record<string, string>> {
  return Object.fromEntries(inRepo.names.filter((name) => user === undefined || user.fingerprints[name] !== inRepo.fingerprints[name]).map((name) => [name, inRepo.fingerprints[name]!]));
}

export interface RepoServerSplit {
  /** The enabled servers the call keeps: the person's own, and the repo's that were started as approved. */
  readonly enabled: readonly string[];
  /** The definitions of those, to pass on when the person's own config is not loaded. A repo's server that is left out gives its name back to the person's own definition of it, if there is one. */
  readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  /** The enabled servers of the repo that are left out: not started for the repo, or changed since. */
  readonly skipped: readonly string[];
}

/**
 * Keeps the repo's servers of a call out unless the person started them for the repo and approved their
 * definition as it is now. `inRepo` is the listing in the call's folder and `user` the person's own; when
 * `user` is missing every server counts as the repo's.
 */
export function splitRepoServers(inRepo: CodexMcpServers, user: CodexMcpServers | undefined, choice: RepoMcpChoice | undefined): RepoServerSplit {
  const repo = repoCodexServers(inRepo, user);
  const skipped = inRepo.enabled.filter((name) => Object.hasOwn(repo, name) && !repoServerApproved(choice, name, repo[name]!));
  const left = new Set(skipped);
  const servers: Record<string, Readonly<Record<string, TomlValue>>> = {};
  for (const name of inRepo.enabled) {
    const own = left.has(name) ? (user?.enabled.includes(name) === true ? user.servers[name] : undefined) : inRepo.servers[name];
    if (own !== undefined) servers[name] = own;
  }
  return { enabled: inRepo.enabled.filter((name) => !left.has(name)), servers, skipped };
}

/** The servers in a repo's own `.codex/config.toml`, with the fingerprint of each definition; undefined when Codex cannot be asked. Starts no server. */
export async function readRepoCodexFile(options: ReadCodexMcpOptions): Promise<Readonly<Record<string, string>> | undefined> {
  const inRepo = await readCodexMcpServers(options);
  if (inRepo === undefined) return undefined;
  const user = await readUserCodexMcpServers({ command: options.command, runner: options.runner, signal: options.signal, ...(options.env !== undefined && { env: options.env }) });
  // Told apart from the person's own only by the second listing: without it, no name is offered as the repo's.
  return user === undefined ? undefined : repoCodexServers(inRepo, user);
}

/** A variable of the `codex` process that a server's `env` entry can be moved to: a plain name, none of Tokama's, the engine's or Codex's own. */
const movable = (name: string): boolean => refusedEnvName(name) === undefined && !/^CODEX_/i.test(name);

export interface HiddenSecrets {
  /** The definitions with `env` and `http_headers` replaced by names of variables. */
  readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  /** The variables to put in the `codex` process's environment: what the names in `servers` stand for. */
  readonly env: Readonly<Record<string, string>>;
  /** The servers left out, because a variable of theirs cannot be moved without a clash. */
  readonly left: readonly string[];
}

/**
 * Takes the values out of the definitions: the argument list of a process can be read by every account of
 * the machine, its environment only by its owner. A literal `env` entry becomes an `env_vars` name and a
 * literal header becomes an `env_http_headers` name (`TOKAMA_MCP_H_<n>`); the values go to `env`. A server
 * whose `env` name is not one a call may set, or that another server sets to another value, is left out.
 * `args` and `url` stay as they are: a secret in them cannot be moved and stays in the argument list.
 * `taken` are the names the call's environment already has.
 */
export function hideSecrets(servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>, taken: ReadonlySet<string>): HiddenSecrets {
  const hidden: Record<string, Readonly<Record<string, TomlValue>>> = {};
  const env: Record<string, string> = {};
  const left: string[] = [];
  let headers = 0;
  for (const [name, table] of Object.entries(servers)) {
    const { env: literal, http_headers: literalHeaders, ...rest } = table;
    const moved: Record<string, string> = {};
    const names: string[] = [];
    let ok = true;
    if (literal !== undefined) {
      if (!isRecord(literal)) ok = false;
      else {
        for (const [key, value] of Object.entries(literal)) {
          if (typeof value !== "string" || !movable(key) || taken.has(key) || (env[key] !== undefined && env[key] !== value)) ok = false;
          else {
            moved[key] = value;
            names.push(key);
          }
        }
      }
    }
    const headerNames: Record<string, string> = {};
    const headerValues: Record<string, string> = {};
    if (literalHeaders !== undefined) {
      if (!isRecord(literalHeaders)) ok = false;
      else {
        for (const [header, value] of Object.entries(literalHeaders)) {
          if (typeof value !== "string") ok = false;
          else {
            const variable = `TOKAMA_MCP_H_${headers + Object.keys(headerNames).length}`;
            headerNames[header] = variable;
            headerValues[variable] = value;
          }
        }
      }
    }
    if (!ok) {
      left.push(name);
      continue;
    }
    headers += Object.keys(headerNames).length;
    Object.assign(env, moved, headerValues);
    const entry: Record<string, TomlValue> = { ...rest };
    if (names.length > 0) entry["env_vars"] = [...(Array.isArray(rest["env_vars"]) ? (rest["env_vars"] as TomlValue[]) : []), ...names];
    if (Object.keys(headerNames).length > 0) entry["env_http_headers"] = { ...(isRecord(rest["env_http_headers"]) ? (rest["env_http_headers"] as Record<string, TomlValue>) : {}), ...headerNames };
    hidden[name] = entry;
  }
  return { servers: hidden, env, left };
}
