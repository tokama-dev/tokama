// The MCP messages the client reads, validated, and the plain text the client keeps from them.
// Everything a server sends is data to check, never a thing to trust.
import { z } from "zod";
import type { ConnectorError, ConnectorReason, ToolInfo } from "../../../kernel/ports/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";
import { MAX_CONNECTION_TOOLS, MAX_TEST_OUTPUT, MAX_TOOL_DESCRIPTION, ToolNameSchema } from "../../../kernel/schemas/index.js";
import { scrubSecrets, type Secret } from "../../../kernel/secrets/index.js";
import { cutText, scrubTokens } from "../../../kernel/text/index.js";

/** The most bytes of one message, from a server's stdout or an HTTP reply. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_TOOL_PAGES = 10;
/** The protocol versions the client speaks, newest first; the first is the one it asks for. */
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const fault = (reason: ConnectorReason, message: string): ConnectorError => ({
  code: reason === "aborted" ? "aborted" : reason === "unreachable" || reason === "not_found" ? "unavailable" : "failed",
  reason,
  message,
});

/** The wait in words, as the person set it: a test that ends after 500 ms must not say 20 seconds. */
export const waited = (timeoutMs: number): string => (timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} seconds`);

/** One message of a server, cleaned to plain text: control characters become spaces, then it is cut. Secrets are hidden before the cut. */
export function plain(text: string, max: number, secrets: readonly Secret[]): string {
  // Exact values first, then the shapes of tokens (a server may echo only a part of a header value).
  return cutText(scrubTokens(scrubSecrets(text, secrets)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim(), max);
}

/** What a server said, as plain text that keeps its line breaks: other control characters become spaces, runs of blank lines shrink to one, then it is cut, keeping the start or, with `keep: "tail"`, the end. Secrets are hidden before the cut. */
export function plainLines(text: string, max: number, secrets: readonly Secret[], keep: "head" | "tail" = "head"): string {
  const cleaned = scrubTokens(scrubSecrets(text, secrets))
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => (char === "\n" ? char : " "))
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return cutText(cleaned.trim(), max, { keep });
}

/** A failure with the server's own words kept apart from the sentence about it. `keep` says which end of long words stays; the end of a log holds the cause. */
export const faultWithOutput = (reason: ConnectorReason, message: string, said: string, secrets: readonly Secret[], keep: "head" | "tail" = "head"): ConnectorError => {
  const output = plainLines(said, MAX_TEST_OUTPUT, secrets, keep);
  return { ...fault(reason, message), ...(output === "" ? {} : { output }) };
};

const message =z.looseObject({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), result: z.unknown().optional(), error: z.looseObject({ message: z.string().optional() }).optional() });
export type Message = z.output<typeof message>;

/** One JSON-RPC message from text, or why it is not one. */
export function parseMessage(text: string): Result<Message, ConnectorError> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err(fault("not_mcp", "The server sent text that is not JSON. It does not look like an MCP server."));
  }
  const parsed = message.safeParse(json);
  return parsed.success ? ok(parsed.data) : err(fault("not_mcp", "The server sent a message that is not JSON-RPC. It does not look like an MCP server."));
}

const initializeResult = z.looseObject({ protocolVersion: z.string(), capabilities: z.looseObject({}) });

/** The protocol version the server chose, or why it cannot be used. */
export function parseInitialize(value: unknown, secrets: readonly Secret[]): Result<string, ConnectorError> {
  const parsed = initializeResult.safeParse(value);
  if (!parsed.success) return err(fault("not_mcp", "The server did not answer initialize like an MCP server."));
  const version = parsed.data.protocolVersion;
  return (PROTOCOL_VERSIONS as readonly string[]).includes(version)
    ? ok(version)
    : err(fault("not_mcp", `The server speaks MCP version ${plain(version, 20, secrets)}, which Tokama does not support.`));
}

const toolsPage = z.looseObject({
  tools: z.array(
    z.looseObject({
      name: z.string(),
      description: z.string().optional(),
      annotations: z.looseObject({ readOnlyHint: z.boolean().optional() }).optional(),
    }),
  ),
  nextCursor: z.string().max(2000).optional(),
});

/** One page of tools/list: the tools as they are kept, and the cursor of the next page. */
export function parseToolsPage(value: unknown, secrets: readonly Secret[]): Result<{ tools: ToolInfo[]; next: string | undefined }, ConnectorError> {
  const parsed = toolsPage.safeParse(value);
  if (!parsed.success) return err(fault("not_mcp", "The server did not answer tools/list like an MCP server."));
  const tools: ToolInfo[] = [];
  for (const tool of parsed.data.tools) {
    if (!ToolNameSchema.safeParse(tool.name).success) return err(fault("not_mcp", "The server lists a tool with a name Tokama cannot use. Names hold letters, digits, _, - and ., and are at most 128 characters."));
    tools.push({
      name: tool.name,
      description: plain(tool.description ?? "", MAX_TOOL_DESCRIPTION, secrets),
      ...(tool.annotations?.readOnlyHint === true ? { readHint: true as const } : {}),
    });
  }
  return ok({ tools, next: parsed.data.nextCursor });
}

/** All pages together: refused when a name repeats or there are more than 200 tools. */
export function joinTools(pages: readonly ToolInfo[]): Result<ToolInfo[], ConnectorError> {
  if (pages.length > MAX_CONNECTION_TOOLS) return err(fault("too_large", `The server lists more than ${MAX_CONNECTION_TOOLS} tools. Tokama accepts at most ${MAX_CONNECTION_TOOLS}.`));
  if (new Set(pages.map((tool) => tool.name)).size !== pages.length) return err(fault("not_mcp", "The server lists two tools with one name."));
  return ok([...pages]);
}

const callResult = z.looseObject({
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).max(1000),
  isError: z.boolean().optional(),
});

/** The text of a tool call's answer, cut to the message limit; other kinds of content are named, not kept. */
export function parseCallResult(value: unknown, secrets: readonly Secret[]): Result<{ text: string; isError: boolean }, ConnectorError> {
  const parsed = callResult.safeParse(value);
  if (!parsed.success) return err(fault("not_mcp", "The server did not answer tools/call like an MCP server."));
  const text = parsed.data.content.map((part) => (part.type === "text" && part.text !== undefined ? part.text : `[${plain(part.type, 30, secrets)} content left out]`)).join("\n");
  return ok({ text: cutText(scrubSecrets(text, secrets), MAX_MESSAGE_BYTES), isError: parsed.data.isError === true });
}
