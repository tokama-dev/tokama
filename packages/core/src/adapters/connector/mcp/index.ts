// The MCP client behind the Connector port. Only tools are used: start and initialize, tools/list,
// tools/call. Written by hand: the official SDK's stdio transport starts the server itself, so it
// cannot be given the kernel's process runner, and Tokama's process and egress rules would not
// apply to it.
import type { Clock } from "../../../kernel/clock/index.js";
import type { Connector, ConnectorAdapter, ConnectorTarget } from "../../../kernel/ports/index.js";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { err, type Result } from "../../../kernel/result/index.js";
import type { Secret } from "../../../kernel/secrets/index.js";
import { withHttp } from "./http.js";
import { fault } from "./protocol.js";
import { callTool, converse, listTools, type Rpc } from "./session.js";
import { withStdio } from "./stdio.js";

export interface McpConnectorOptions {
  readonly runner: ProcessRunner;
  /** Environment added for every stdio server, such as the PATH of the person's tools. */
  readonly baseEnv?: Readonly<Record<string, string>>;
  /** Start plus listing; default 20 s. */
  readonly listTimeoutMs?: number;
  /** Start plus one call; default 60 s. */
  readonly callTimeoutMs?: number;
  readonly clock?: Clock;
  readonly fetch?: typeof fetch;
}

/** The connector for one server. Each call starts it, speaks to it and ends it. */
export function createMcpConnector(target: ConnectorTarget, options: McpConnectorOptions): Connector {
  const secrets: readonly Secret[] = Object.values(target.secrets);
  const run = <T>(timeoutMs: number, signal: AbortSignal, work: (rpc: Rpc) => Promise<Result<T, import("../../../kernel/ports/index.js").ConnectorError>>) => {
    if (signal.aborted) return Promise.resolve(err(fault("aborted", "The test was stopped.")));
    const talk = (rpc: Rpc) => converse(rpc, secrets, () => work(rpc));
    return target.transport === "stdio"
      ? withStdio({ command: target.command, args: target.args, env: target.env, secrets: target.secrets }, { runner: options.runner, ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }), timeoutMs, signal }, talk)
      : withHttp({ url: target.url, secrets: target.secrets }, { timeoutMs, signal, ...(options.clock === undefined ? {} : { clock: options.clock }), ...(options.fetch === undefined ? {} : { fetch: options.fetch }) }, talk);
  };
  return {
    listTools: (signal) => run(options.listTimeoutMs ?? 20_000, signal, (rpc) => listTools(rpc, secrets)),
    callTool: (name, args, signal) => run(options.callTimeoutMs ?? 60_000, signal, (rpc) => callTool(rpc, name, args, secrets)),
  };
}

/** The adapter `composition.ts` wires: connectors for MCP servers. */
export const mcpConnectorAdapter: ConnectorAdapter = {
  kind: "connector",
  createConnector: (target, options) => createMcpConnector(target, options),
};
