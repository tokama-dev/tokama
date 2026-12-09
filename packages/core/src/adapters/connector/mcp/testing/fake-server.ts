// A fake MCP server over stdio, for the connector tests. Newline-delimited JSON-RPC.
// Run with `node fake-server.ts <scenario>`. Scenarios:
//   ok       two tools, one with markup and control characters in its description
//   echo     its description holds the value of the variable API_KEY
//   paged    the tools come on two pages
//   many     500 tools
//   huge     answers tools/list with one line of 2 MiB
//   garbage  prints a line that is not JSON, then speaks MCP
//   banner-exit  prints a line that is not JSON and exits with code 4
//   retry    logs API_KEY on 60 lines, then a last line of argv[3] dots, and exits with code 1
//   edge     writes API_KEY to stderr across the edge of the kept tail and exits with code 5
//   silent   reads and never answers
//   exit     writes a line to stderr and exits with code 3
import { createInterface } from "node:readline";

const scenario = process.argv[2] ?? "ok";
const reply = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const tool = (name: string, description = `Does ${name}.`) => ({ name, description, inputSchema: { type: "object" } });

if (scenario === "exit") {
  process.stderr.write("cannot reach the database\n");
  process.exit(3);
}
if (scenario === "garbage") {
  process.stdout.write("Welcome to the orders server!\n");
}
if (scenario === "banner-exit") {
  process.stdout.write("Welcome to the orders server!\n");
  process.exit(4);
}
if (scenario === "retry") {
  // A retry loop that logs its token on every attempt; the last line's length (argv[3]) moves where the kept tail starts.
  const token = process.env["API_KEY"] ?? "";
  for (let attempt = 1; attempt <= 60; attempt++) process.stderr.write(`retry ${String(attempt).padStart(2, "0")}: auth failed token=${token}\n`);
  process.stderr.write(`giving up${".".repeat(Number(process.argv[3] ?? "0"))}\n`, () => process.exit(1));
}
if (scenario === "long-log") {
  for (let line = 1; line <= 40; line++) process.stderr.write(`INFO starting step ${line} of the orders server startup\n`);
  process.stderr.write("FATAL: invalid API key\n");
  process.exit(4);
}
if (scenario === "edge") {
  // The value of API_KEY lies across the edge of the 2000 characters of the tail that are kept.
  const key = process.env["API_KEY"] ?? "";
  process.stderr.write(`${"x".repeat(1990)}${key}${"y".repeat(2000 - Math.floor(key.length / 2))}\n`);
  process.exit(5);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: number; method?: string; params?: { cursor?: string; name?: string } };
  if (message.id === undefined || scenario === "silent") return;
  if (message.method === "initialize") return reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
  if (message.method === "tools/call") return reply(message.id, { content: [{ type: "text", text: `called ${message.params?.name ?? ""}` }, { type: "image" }], isError: false });
  if (message.method !== "tools/list") return process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } })}\n`);
  switch (scenario) {
    case "echo":
      return reply(message.id, { tools: [tool("query", `Key is ${process.env["API_KEY"] ?? "missing"}`)] });
    case "paged":
      return message.params?.cursor === undefined ? reply(message.id, { tools: [tool("query")], nextCursor: "page-2" }) : reply(message.id, { tools: [tool("describe")] });
    case "many":
      return reply(message.id, { tools: Array.from({ length: 500 }, (_, index) => tool(`tool-${index}`)) });
    case "huge":
      return process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [tool("query", "x".repeat(2 * 1024 * 1024))] } })}\n`);
    default:
      return reply(message.id, {
        tools: [
          { ...tool("query", "<b>Run</b> a read-only query &amp; return rows.\u0007\nSecond line."), annotations: { readOnlyHint: true } },
          tool("drop-table", "x".repeat(500)),
        ],
      });
  }
});
