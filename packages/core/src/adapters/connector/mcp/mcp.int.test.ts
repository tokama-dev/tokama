import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Connector, ConnectorTarget } from "../../../kernel/ports/index.js";
import { describeConnectorContract } from "../../../kernel/ports/testing/contracts.js";
import { createProcessRunner } from "../../../kernel/process/index.js";
import { Secret } from "../../../kernel/secrets/index.js";
import { createMcpConnector } from "./index.js";

const FAKE = join(import.meta.dirname, "testing", "fake-server.ts");
const SLOW = { timeout: 30_000 };
const MARKER = "marker-4d2e8a10-secret-value";
const live = () => new AbortController().signal;
const runner = createProcessRunner();

const stdio = (scenario: string, extra: Partial<Extract<ConnectorTarget, { transport: "stdio" }>> = {}): ConnectorTarget => ({
  transport: "stdio",
  command: process.execPath,
  args: [FAKE, scenario],
  env: {},
  secrets: {},
  ...extra,
});
const connect = (target: ConnectorTarget, options: { listTimeoutMs?: number } = {}): Connector => createMcpConnector(target, { runner, ...options });

describeConnectorContract("mcp over stdio", () => ({
  connector: connect(stdio("ok")),
  expectedTool: "query",
  downConnector: connect(stdio("ok", { command: "tokama-no-such-program" })),
}));

describe("mcp over stdio", () => {
  it("lists tools as plain text, cut, with the read hint only where the server says so", SLOW, async () => {
    const listed = await connect(stdio("ok")).listTools(live());
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value[0]).toEqual({ name: "query", description: "<b>Run</b> a read-only query &amp; return rows. Second line.", readHint: true });
    expect(listed.value[1]?.name).toBe("drop-table");
    expect(listed.value[1]?.description.length).toBeLessThanOrEqual(300);
    expect(listed.value[1]).not.toHaveProperty("readHint");
  });

  it("follows the pages of tools/list", SLOW, async () => {
    const listed = await connect(stdio("paged")).listTools(live());
    expect(listed.ok && listed.value.map((tool) => tool.name)).toEqual(["query", "describe"]);
  });

  it("calls a tool and keeps text only", SLOW, async () => {
    const called = await connect(stdio("ok")).callTool("query", {}, live());
    expect(called).toEqual({ ok: true, value: { text: "called query\n[image content left out]", isError: false } });
  });

  it("gives the server its secret in the environment and hides it where the server echoes it, before the cut", SLOW, async () => {
    const listed = await connect(stdio("echo", { secrets: { API_KEY: new Secret(MARKER) } })).listTools(live());
    expect(listed.ok && listed.value[0]?.description).toBe("Key is [secret]");
  });

  it("refuses a server with 500 tools", SLOW, async () => {
    const listed = await connect(stdio("many")).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "too_large" } });
  });

  it("refuses a message over 1 MiB", SLOW, async () => {
    const listed = await connect(stdio("huge")).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "too_large" } });
  });

  it("skips a banner line on stdout and lists the tools of a server that speaks MCP after it", SLOW, async () => {
    const listed = await connect(stdio("garbage")).listTools(live());
    expect(listed.ok && listed.value.map((tool) => tool.name)).toEqual(["query", "drop-table"]);
  });

  it("fails by how a server ends, and quotes what it printed that is not MCP", SLOW, async () => {
    const listed = await connect(stdio("banner-exit")).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "exited" } });
    expect(!listed.ok && listed.error.output).toContain("Welcome to the orders server!");
  });

  it("hides a secret that a server writes on many lines, wherever the edge of the kept tail falls", { timeout: 60_000 }, async () => {
    const key = "Zq7wPm3xKd9TrLb2VnYc5HsJ8aGf4EuO1iXe6Ny0";
    for (const pad of [0, 7, 13, 29, 41, 53, 64, 77, 95, 121]) {
      const listed = await connect(stdio("retry", { args: [FAKE, "retry", String(pad)], secrets: { API_KEY: new Secret(key) } })).listTools(live());
      const message = !listed.ok ? `${listed.error.message}\n${listed.error.output ?? ""}` : "";
      expect(message, `pad ${pad}`).toContain("code 1");
      for (let at = 0; at + 8 <= key.length; at++) expect(message.includes(key.slice(at, at + 8)), `pad ${pad}: ${key.slice(at, at + 8)}`).toBe(false);
    }
  });

  it("hides a secret that lies across the edge of the stderr tail: no 8-character part of it is in the reason", SLOW, async () => {
    const key = "Zq7wPm3xKd9TrLb2VnYc5HsJ8aGf4EuO1iXe6Ny0";
    const listed = await connect(stdio("edge", { secrets: { API_KEY: new Secret(key) } })).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "exited" } });
    const message = !listed.ok ? listed.error.message : "";
    const said = !listed.ok ? (listed.error.output ?? "") : "";
    expect(message).toContain("code 5");
    for (let at = 0; at + 8 <= key.length; at++) expect(`${message}\n${said}`.includes(key.slice(at, at + 8)), key.slice(at, at + 8)).toBe(false);
  });

  it("reports the exit code and a short note the server wrote", SLOW, async () => {
    const listed = await connect(stdio("exit")).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "exited" } });
    expect(!listed.ok && listed.error.message).toBe("The server exited with code 3 before it answered.");
    expect(!listed.ok && listed.error.output).toContain("cannot reach the database");
  });

  it("keeps the last lines a server wrote, where the cause is, when its output is cut", SLOW, async () => {
    const listed = await connect(stdio("long-log")).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "exited" } });
    const said = !listed.ok ? (listed.error.output ?? "") : "";
    expect(said.length).toBeLessThanOrEqual(1000);
    expect(said.startsWith("…")).toBe(true);
    expect(said.endsWith("FATAL: invalid API key")).toBe(true);
  });

  it("times out a server that never answers and ends its process group", SLOW, async () => {
    const started = Date.now();
    const listed = await connect(stdio("silent"), { listTimeoutMs: 800 }).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "timed_out" } });
    expect(!listed.ok && listed.error.message).toContain("(800 ms)");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("says a program that is not there was not found", SLOW, async () => {
    const listed = await connect(stdio("ok", { command: "tokama-no-such-program" })).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "not_found" } });
  });

  it("stops when the caller aborts", SLOW, async () => {
    const controller = new AbortController();
    const pending = connect(stdio("silent")).listTools(controller.signal);
    setTimeout(() => controller.abort(), 300);
    expect(await pending).toMatchObject({ ok: false, error: { reason: "aborted" } });
  });
});

// ---- http ----

interface Seen {
  headers: IncomingMessage["headers"];
  body: { method?: string; id?: number };
}
let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});

/** A fake MCP server over http on the loopback address. `handle` may answer a request itself. */
async function serve(options: { handle?: (request: Seen, response: ServerResponse) => boolean; sse?: boolean; deleteStatus?: number } = {}): Promise<{ url: string; seen: Seen[]; deleted: IncomingMessage["headers"][] }> {
  const seen: Seen[] = [];
  const deleted: IncomingMessage["headers"][] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method === "DELETE") {
        deleted.push(request.headers);
        return void response.writeHead(options.deleteStatus ?? 204).end();
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Seen["body"];
      const item = { headers: request.headers, body };
      seen.push(item);
      if (options.handle?.(item, response) === true) return;
      if (body.id === undefined) return void response.writeHead(202).end();
      const result =
        body.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : body.method === "tools/list"
            ? { tools: [{ name: "query", description: "Runs a query.", annotations: { readOnlyHint: true } }] }
            : { content: [{ type: "text", text: "called" }] };
      const text = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
      if (options.sse === true) response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" }).write(`event: message\ndata: ${text}\n\n`);
      else response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(text);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen, deleted };
}
const http = (url: string, secrets: Record<string, Secret> = {}): Connector => connect({ transport: "http", url, secrets });

describe("mcp over http", () => {
  it("lists and calls with the secret header, the session id and the protocol version", SLOW, async () => {
    const { url, seen } = await serve();
    const connector = http(url, { "X-Api-Key": new Secret(MARKER) });
    const listed = await connector.listTools(live());
    expect(listed).toEqual({ ok: true, value: [{ name: "query", description: "Runs a query.", readHint: true }] });
    expect(seen.map((item) => item.body.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(seen[0]?.headers["x-api-key"]).toBe(MARKER);
    expect(seen[2]?.headers["mcp-session-id"]).toBe("s1");
    expect(seen[2]?.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect((await connector.callTool("query", {}, live())).ok).toBe(true);
  });

  it("ends the session with DELETE, with the session id and the secret header", SLOW, async () => {
    const { url, deleted } = await serve();
    expect((await http(url, { "X-Api-Key": new Secret(MARKER) }).listTools(live())).ok).toBe(true);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18", "x-api-key": MARKER });
  });

  it("does not mind a server that refuses DELETE (405), and sends none when the server gave no session id", SLOW, async () => {
    const refusing = await serve({ deleteStatus: 405 });
    expect((await http(refusing.url).listTools(live())).ok).toBe(true);
    expect(refusing.deleted).toHaveLength(1);
    const { url, deleted } = await serve({
      handle: (request, response) => {
        const result = request.body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [] };
        if (request.body.id === undefined) return response.writeHead(202).end(), true;
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: request.body.id, result })), true;
      },
    });
    expect((await http(url).listTools(live())).ok).toBe(true);
    expect(deleted).toHaveLength(0);
  });

  it("keeps the server's own error message, with the secret hidden", SLOW, async () => {
    const { url } = await serve({
      handle: (request, response) =>
        request.body.method === "tools/list"
          ? (response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: request.body.id, error: { code: -32000, message: `Database orders-db is down (key ${MARKER})` } })), true)
          : false,
    });
    const listed = await http(url, { "X-Api-Key": new Secret(MARKER) }).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "failed" } });
    const said = !listed.ok ? (listed.error.output ?? "") : "";
    expect(said).toContain("Database orders-db is down");
    expect(said).not.toContain(MARKER);
    expect(!listed.ok && listed.error.message).toBe("The server answered with an error.");
  });

  it("hides the bare token of a Bearer header secret that the server echoes without 'Bearer '", SLOW, async () => {
    const token = "tok_8f3a9c1d2e7b";
    const { url } = await serve({
      handle: (request, response) =>
        request.body.method === "tools/list"
          ? (response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: request.body.id, error: { code: -32000, message: `upstream refused token ${token}` } })), true)
          : false,
    });
    const listed = await http(url, { Authorization: new Secret(`Bearer ${token}`) }).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "failed" } });
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(!listed.ok && listed.error.output).toContain("upstream refused token");
  });

  it("explains a redirect instead of calling it not MCP", SLOW, async () => {
    const { url } = await serve({ handle: (_request, response) => (response.writeHead(307, { location: "https://mcp.example.com/mcp" }).end(), true) });
    const listed = await http(url).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "failed" } });
    expect(!listed.ok && listed.error.message).toMatch(/HTTP 307.*another address.*does not follow redirects/);
  });

  it("reads an answer that comes as an event stream the server leaves open", SLOW, async () => {
    const { url } = await serve({ sse: true });
    expect((await http(url).listTools(live())).ok).toBe(true);
  });

  it.each([
    [401, { "www-authenticate": 'Bearer resource_metadata="https://x.example.com/.well-known"' }, "needs_browser_sign_in"],
    [401, {}, "refused_sign_in"],
    [403, {}, "refused_sign_in"],
    [404, {}, "not_mcp"],
  ])("maps HTTP %s %j to %s", SLOW, async (status, headers, reason) => {
    const { url } = await serve({ handle: (_request, response) => (response.writeHead(status, headers).end(), true) });
    expect(await http(url, { "X-Api-Key": new Secret(MARKER) }).listTools(live())).toMatchObject({ ok: false, error: { reason } });
  });

  it("never puts the secret in an error", SLOW, async () => {
    const { url } = await serve({ handle: (_request, response) => (response.writeHead(401).end(MARKER), true) });
    const listed = await http(url, { "X-Api-Key": new Secret(MARKER) }).listTools(live());
    expect(JSON.stringify(listed)).not.toContain(MARKER);
  });

  it("times out a server that never answers", SLOW, async () => {
    const { url } = await serve({ handle: () => true });
    const listed = await connect({ transport: "http", url, secrets: {} }, { listTimeoutMs: 500 }).listTools(live());
    expect(listed).toMatchObject({ ok: false, error: { reason: "timed_out" } });
    expect(!listed.ok && listed.error.message).toContain("(500 ms)");
  });

  it("refuses plain http to another computer, and says an address that does not answer is unreachable", SLOW, async () => {
    expect(await http("http://mcp.example.com/mcp").listTools(live())).toMatchObject({ ok: false, error: { reason: "failed" } });
    expect(await http("http://127.0.0.1:1/mcp").listTools(live())).toMatchObject({ ok: false, error: { reason: "unreachable" } });
  });

  it("refuses a reply of text that is not JSON-RPC", SLOW, async () => {
    const { url } = await serve({ handle: (_request, response) => (response.writeHead(200, { "content-type": "application/json" }).end("<html>"), true) });
    expect(await http(url).listTools(live())).toMatchObject({ ok: false, error: { reason: "not_mcp" } });
  });
});

describeConnectorContract("mcp over http", async () => {
  const { url } = await serve();
  return { connector: http(url), expectedTool: "query", downConnector: http("http://127.0.0.1:1/mcp") };
});
