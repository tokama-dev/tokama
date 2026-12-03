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
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import { repoServerLeftOut, type RepoMcpChoice } from "../../../kernel/ports/index.js";
import { refusedEnvName, type ProcessRunner } from "../../../kernel/process/index.js";
import { MAX_SERVER_NAME, type SkippedRepoServer } from "../../../kernel/schemas/index.js";
import { textValuesIn } from "../../../kernel/text/index.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";
import { repoCodexConfigExists } from "./repo-config.js";
import { nameMap, type TomlValue } from "./toml.js";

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
  /** The fingerprint of each server's definition (its transport and timeouts), for every name in `names` except `unapprovable`: what a change of a repo's server shows in. Read it with `Object.hasOwn`. */
  readonly fingerprints: Readonly<Record<string, string>>;
  /**
   * The names whose definition the listing does not show whole, so no fingerprint stands for it: Codex prints a
   * value it hides (a headers helper) as `<redacted>`, and a definition nested too deep has none. Two such
   * definitions can differ and look alike, so such a server is never approved and never told from the person's own by comparing.
   */
  readonly unapprovable: readonly string[];
  /** How many entries of the listing Tokama cannot represent (a name that is no text, empty or too long, an entry that is no object, or more entries than it takes). Each is a server it could not switch off by name. */
  readonly dropped: number;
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
    // Keys are a person's or a repo's names, such as an `env` variable: `__proto__` must stay one.
    const table = nameMap<TomlValue>();
    for (const [key, inner] of Object.entries(value)) {
      const converted = toToml(inner);
      if (converted === undefined) return undefined;
      table[key] = converted;
    }
    return table;
  }
  return undefined;
}

/** The text Codex prints for a value it hides. */
const REDACTED = "<redacted>";
/** How deep the listing of one server is looked into for a hidden value; a definition deeper than this counts as hiding one. */
const MAX_LOOK_DEPTH = 16;

/** Whether a server's transport, as the listing prints it, hides a value (a headers helper, or any text `<redacted>`), or is too deep to look into. */
function hidesValue(transport: unknown): boolean {
  if (isRecord(transport) && transport["http_headers_helper"] !== null && transport["http_headers_helper"] !== undefined) return true;
  const hides = (value: unknown, depth: number): boolean => {
    if (value === REDACTED) return true;
    if (typeof value !== "object" || value === null) return false;
    if (depth >= MAX_LOOK_DEPTH) return true;
    return Object.values(value).some((inner) => hides(inner, depth + 1));
  };
  return hides(transport, 0);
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
  // The maps are keyed by names a repo chose, `__proto__` among them.
  const servers = nameMap<Record<string, TomlValue>>();
  const names: string[] = [];
  const enabled: string[] = [];
  const fingerprints = nameMap<string>();
  const unapprovable: string[] = [];
  let dropped = Math.max(0, listing.length - MAX_SERVERS);
  for (const entry of listing.slice(0, MAX_SERVERS)) {
    // Any name is safe to pass: the override quotes the key.
    if (!isRecord(entry) || typeof entry["name"] !== "string" || entry["name"] === "" || entry["name"].length > MAX_SERVER_NAME) {
      dropped++;
      continue;
    }
    const name = entry["name"];
    names.push(name);
    // The definition only: `enabled`, `auth_status` and the like change when the person signs in or switches a server, not when the repo changes it.
    const shown = !hidesValue(entry["transport"]);
    const fingerprint = shown ? jsonFingerprint({ transport: entry["transport"], startup_timeout_sec: entry["startup_timeout_sec"], tool_timeout_sec: entry["tool_timeout_sec"] }) : undefined;
    if (fingerprint === undefined) unapprovable.push(name);
    else fingerprints[name] = fingerprint;
    if (entry["enabled"] === false) continue;
    enabled.push(name);
    // A definition with a hidden value cannot be passed on whole, so it is not passed at all.
    const table = shown ? definitionOf(entry) : undefined;
    if (table !== undefined) servers[name] = table;
  }
  return { servers, names, enabled, fingerprints, unapprovable, dropped, secrets: textValuesIn(servers) };
}

/**
 * The servers Codex knows in a folder that is no project, so the repo's own `.codex/config.toml` is not
 * part of the answer: the person's own servers. The folder is new, empty, and removed again.
 */
export async function readUserCodexMcpServers(options: Omit<ReadCodexMcpOptions, "cwd"> & { readonly runDir?: string | undefined }): Promise<CodexMcpServers | undefined> {
  const { runDir, ...rest } = options;
  let folder: string;
  try {
    // Under Tokama's own run folder when there is one: a temp folder may sit inside a repo that has its own config.
    if (runDir !== undefined) mkdirSync(runDir, { recursive: true, mode: 0o700 });
    folder = mkdtempSync(join(runDir ?? tmpdir(), "tokama-codex-list-"));
  } catch {
    return undefined;
  }
  try {
    return await readCodexMcpServers({ ...rest, cwd: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Whether a server of the call's listing is the repo's: the person's own listing does not have it, or has another
 * definition of it. A server whose definition the listing hides cannot be compared: it is the repo's when the repo has
 * a config file of its own (`repoFile`), because then it may be the repo's definition under the person's name.
 */
function isRepoServer(name: string, inRepo: CodexMcpServers, user: CodexMcpServers | undefined, repoFile: boolean): boolean {
  if (inRepo.unapprovable.includes(name)) return repoFile;
  return user === undefined || !Object.hasOwn(user.fingerprints, name) || user.fingerprints[name] !== inRepo.fingerprints[name];
}

/**
 * The servers of the repo's own `.codex/config.toml` among the call's, by name with the fingerprint of the definition.
 * Without the person's own list, every server counts as the repo's. A server with no fingerprint is not in it: it cannot be approved.
 */
export function repoCodexServers(inRepo: CodexMcpServers, user: CodexMcpServers | undefined, repoFile: boolean): Readonly<Record<string, string>> {
  const found = nameMap<string>();
  for (const name of inRepo.names) if (Object.hasOwn(inRepo.fingerprints, name) && isRepoServer(name, inRepo, user, repoFile)) found[name] = inRepo.fingerprints[name]!;
  return found;
}

export interface RepoServerSplit {
  /** The enabled servers the call keeps: the person's own, and the repo's that were started as approved. */
  readonly enabled: readonly string[];
  /** The definitions of those, to pass on when the person's own config is not loaded. A repo's server that is left out gives its name back to the person's own definition of it, if there is one. */
  readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  /** The enabled servers of the repo that are left out, each with the reason: not started for the repo, never approved, changed since, or not fingerprintable. */
  readonly skipped: readonly SkippedRepoServer[];
}

/**
 * Keeps the repo's servers of a call out unless the person started them for the repo and approved their
 * definition as it is now. `inRepo` is the listing in the call's folder and `user` the person's own; when
 * `user` is missing every server counts as the repo's. `repoFile`: the repo has a `.codex/config.toml`.
 */
export function splitRepoServers(inRepo: CodexMcpServers, user: CodexMcpServers | undefined, choice: RepoMcpChoice | undefined, repoFile: boolean): RepoServerSplit {
  const skipped: SkippedRepoServer[] = [];
  for (const name of inRepo.enabled) {
    if (!isRepoServer(name, inRepo, user, repoFile)) continue;
    const reason = repoServerLeftOut(choice, name, Object.hasOwn(inRepo.fingerprints, name) ? inRepo.fingerprints[name] : undefined);
    if (reason !== undefined) skipped.push({ name, reason });
  }
  const left = new Set(skipped.map((server) => server.name));
  const servers = nameMap<Readonly<Record<string, TomlValue>>>();
  for (const name of inRepo.enabled) {
    const own = left.has(name) ? (user?.enabled.includes(name) === true && Object.hasOwn(user.servers, name) ? user.servers[name] : undefined) : Object.hasOwn(inRepo.servers, name) ? inRepo.servers[name] : undefined;
    if (own !== undefined) servers[name] = own;
  }
  return { enabled: inRepo.enabled.filter((name) => !left.has(name)), servers, skipped };
}

/**
 * The servers in a repo's own `.codex/config.toml`, with the fingerprint of each definition; undefined when Codex cannot be asked,
 * or lists a server Tokama cannot name (a repo could hide one that way). Starts no server.
 */
export async function readRepoCodexFile(options: ReadCodexMcpOptions & { readonly runDir?: string | undefined }): Promise<Readonly<Record<string, string>> | undefined> {
  const inRepo = await readCodexMcpServers(options);
  if (inRepo === undefined || inRepo.dropped > 0) return undefined;
  const user = await readUserCodexMcpServers({ command: options.command, runner: options.runner, signal: options.signal, ...(options.env !== undefined && { env: options.env }), ...(options.runDir !== undefined && { runDir: options.runDir }) });
  // Told apart from the person's own only by the second listing: without it, no name is offered as the repo's.
  return user === undefined ? undefined : repoCodexServers(inRepo, user, await repoCodexConfigExists(options.cwd));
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
  // Names of servers, variables and headers are free text from a config: none may be lost to the key `__proto__`.
  const hidden = nameMap<Readonly<Record<string, TomlValue>>>();
  const env = nameMap<string>();
  const left: string[] = [];
  let headers = 0;
  for (const [name, table] of Object.entries(servers)) {
    const { env: literal, http_headers: literalHeaders, ...rest } = table;
    const moved = nameMap<string>();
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
    const headerNames = nameMap<string>();
    const headerValues = nameMap<string>();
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
