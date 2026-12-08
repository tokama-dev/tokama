// The connections of an agent step (`AgentCallRequest.connections`) as Codex MCP server tables.
// Each one is one `-c mcp_servers.<id>` entry that allows only the connection's tools; the secret values never
// reach the argument list: `hideSecrets` moves them to the environment of the `codex` process.
//
// Known limit: `enabled_tools` limits the tools of a server, not its resources. Codex 0.172 registers its
// `list_mcp_resources` and `read_mcp_resource` tools whenever a call has any MCP server, and no config key or
// feature turns them off, so a step can read what a connection exposes as resources, from the same connection and
// to the same AI service. Claude Code has the same pair of tools, and Tokama denies them there.
import type { ConnectionHandOver } from "../../../kernel/ports/index.js";
import { nameMap, type TomlValue } from "./toml.js";

export interface ConnectionTables {
  /** The tables to pass on, by connection id; the secret values are still in `env` and `http_headers`, for `hideSecrets`. */
  readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  /** The plain `env` values of stdio connections: not secret, so they stay in the override after `hideSecrets`. */
  readonly plainEnv: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Every secret value, as typed and as it would stand in a JSON string: the texts an error must never repeat. */
  readonly secretTexts: ReadonlySet<string>;
}

/** The connections that have a tool to use; one with no allowed tool is never written. */
export const usable = (connections: readonly ConnectionHandOver[] | undefined): readonly ConnectionHandOver[] => (connections ?? []).filter((connection) => connection.tools.length > 0);

export function connectionTables(connections: readonly ConnectionHandOver[]): ConnectionTables {
  // Ids are names the person chose: `__proto__` must stay one.
  const servers = nameMap<Readonly<Record<string, TomlValue>>>();
  const plainEnv = nameMap<Readonly<Record<string, string>>>();
  const secretTexts = new Set<string>();
  for (const { id, server, tools } of connections) {
    const secrets = nameMap<string>();
    for (const [name, secret] of Object.entries(server.secrets)) {
      const value = secret.reveal();
      secrets[name] = value;
      if (value !== "") {
        secretTexts.add(value);
        secretTexts.add(JSON.stringify(value).slice(1, -1));
      }
    }
    if (server.transport === "stdio") {
      // A name that is both plain and secret is secret.
      const plain = nameMap<string>();
      for (const [name, value] of Object.entries(server.env)) if (!Object.hasOwn(secrets, name)) plain[name] = value;
      plainEnv[id] = plain;
      servers[id] = { command: server.command, args: [...server.args], ...(Object.keys(secrets).length > 0 && { env: secrets }), enabled_tools: [...tools] };
    } else {
      servers[id] = { url: server.url, ...(Object.keys(secrets).length > 0 && { http_headers: secrets }), enabled_tools: [...tools] };
    }
  }
  return { servers, plainEnv, secretTexts };
}

/** `servers` (the result of `hideSecrets`) with the plain `env` of each stdio connection put back. */
export function withPlainEnv(servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>, plainEnv: ConnectionTables["plainEnv"]): Record<string, Readonly<Record<string, TomlValue>>> {
  const out = nameMap<Readonly<Record<string, TomlValue>>>();
  for (const [id, table] of Object.entries(servers)) {
    const plain = Object.hasOwn(plainEnv, id) ? plainEnv[id] : undefined;
    out[id] = plain !== undefined && Object.keys(plain).length > 0 ? { ...table, env: plain } : table;
  }
  return out;
}
