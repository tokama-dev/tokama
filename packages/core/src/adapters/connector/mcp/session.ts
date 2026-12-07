// What the client says to a server, whatever carries it: initialize, tools/list, tools/call.
import type { ConnectorError, ToolInfo, ToolOutput } from "../../../kernel/ports/index.js";
import { err, type Result } from "../../../kernel/result/index.js";
import type { Secret } from "../../../kernel/secrets/index.js";
import { fault, joinTools, MAX_TOOL_PAGES, parseCallResult, parseInitialize, parseToolsPage, PROTOCOL_VERSIONS } from "./protocol.js";

/** One conversation with one server. Both calls end with the conversation, so none throws. */
export interface Rpc {
  request(method: string, params: Record<string, unknown>): Promise<Result<unknown, ConnectorError>>;
  notify(method: string, params?: Record<string, unknown>): Promise<Result<void, ConnectorError>>;
  /** The protocol version both sides agreed on; an HTTP client sends it in a header from then on. */
  agreed(version: string): void;
}

/** initialize, then the notification the protocol asks for, then `work`. */
export async function converse<T>(rpc: Rpc, secrets: readonly Secret[], work: () => Promise<Result<T, ConnectorError>>): Promise<Result<T, ConnectorError>> {
  const init = await rpc.request("initialize", { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: "tokama", version: "0" } });
  if (!init.ok) return init;
  const version = parseInitialize(init.value, secrets);
  if (!version.ok) return version;
  rpc.agreed(version.value);
  const told = await rpc.notify("notifications/initialized");
  return told.ok ? work() : told;
}

export async function listTools(rpc: Rpc, secrets: readonly Secret[]): Promise<Result<ToolInfo[], ConnectorError>> {
  const all: ToolInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const answer = await rpc.request("tools/list", cursor === undefined ? {} : { cursor });
    if (!answer.ok) return answer;
    const parsed = parseToolsPage(answer.value, secrets);
    if (!parsed.ok) return parsed;
    all.push(...parsed.value.tools);
    // More than the limit is refused at once: a server that never stops paging cannot make us read on.
    const joined = joinTools(all);
    if (!joined.ok) return joined;
    if (parsed.value.next === undefined) return joined;
    cursor = parsed.value.next;
  }
  return err(fault("too_large", "The server lists its tools on too many pages."));
}

export async function callTool(rpc: Rpc, name: string, args: Readonly<Record<string, unknown>>, secrets: readonly Secret[]): Promise<Result<ToolOutput, ConnectorError>> {
  const answer = await rpc.request("tools/call", { name, arguments: args });
  return answer.ok ? parseCallResult(answer.value, secrets) : answer;
}
