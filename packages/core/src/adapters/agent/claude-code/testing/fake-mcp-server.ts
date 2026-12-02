// A fake MCP server over stdio, for the tests that reach a server from a step: newline-delimited
// JSON-RPC, one tool (`ping`). It answers the three requests a client makes (initialize, tools/list,
// tools/call). Its reply says only whether the variable FIXTURE_TOKEN reached it, never its value.
//
// Run with `node fake-mcp-server.ts <name>`.
import { createInterface } from "node:readline";

const name = process.argv[2] ?? "server";
const reply = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string };
  // A notification has no id and no answer.
  if (message.id === undefined) return;
  if (message.method === "initialize") return reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "0.0.0" } });
  if (message.method === "tools/list") return reply(message.id, { tools: [{ name: "ping", description: "Answers.", inputSchema: { type: "object" } }] });
  if (message.method === "tools/call") return reply(message.id, { content: [{ type: "text", text: `pong from ${name}; token ${process.env["FIXTURE_TOKEN"] === undefined ? "missing" : "present"}` }] });
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } })}\n`);
});
