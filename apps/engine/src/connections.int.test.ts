// The connection commands over the engine API, with the memory secret store (a test never touches
// the Keychain or a keyring): add, Test, tick, edit, remove, for a stdio and an http server, and
// the search for a marker value in every file, reply, event and log line.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ClientEvent, connect, type EngineClient } from "@tokama/client";
import { createMemorySecretStore, needsApproval, type Command, type SecretStore } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine } from "./engine.js";
import { tempEngineDir, testApprover } from "./testing/helpers.js";

const MARKER = "marker-71c0d5e2-secret-value";
const FAKE_SERVER = join(import.meta.dirname, "..", "..", "..", "packages", "core", "src", "adapters", "connector", "mcp", "testing", "fake-server.ts");

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function setUp(options: { secrets?: SecretStore } = {}) {
  const dir = tempEngineDir(cleanups);
  const root = realpathSync(dirname(dir));
  const home = join(root, "tokama");
  const secrets = options.secrets ?? createMemorySecretStore();
  const logs: string[] = [];
  const started = await startEngine({ dir, sample: true, approver: testApprover.publicKey, repoMcpAdapters: [], home, secrets, log: (line) => logs.push(line) });
  if (!started.ok) throw new Error(started.error.message);
  cleanups.push(() => started.value.close());
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  cleanups.push(() => connected.value.close());
  const events: ClientEvent[] = [];
  void (async () => {
    for await (const event of connected.value.events()) events.push(event);
  })();
  const replies: unknown[] = [];
  const command = async (client: EngineClient, body: Command) => {
    const reply = await client.command(body);
    replies.push(reply);
    return reply;
  };
  return { root, home, dir, secrets, logs, events, replies, client: connected.value, command: (body: Record<string, unknown>) => command(connected.value, body as Command) };
}

const connections = async (client: EngineClient) => {
  const result = await client.query({ type: "connections" });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
};
const stored = async (secrets: SecretStore, connectionId: string, key: string) => {
  const has = await secrets.has({ connectionId, key });
  return has.ok && has.value;
};
const filesUnder = (folder: string): string[] =>
  !existsSync(folder) ? [] : readdirSync(folder).flatMap((name) => (statSync(join(folder, name)).isDirectory() ? filesUnder(join(folder, name)) : [join(folder, name)]));

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});
async function httpServer(): Promise<{ url: string; keys: (string | undefined)[] }> {
  const keys: (string | undefined)[] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string };
      keys.push(request.headers["x-api-key"] as string | undefined);
      if (body.id === undefined) return void response.writeHead(202).end();
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [{ name: "query-logs", description: "Runs a log query.", annotations: { readOnlyHint: true } }, { name: "purge" }] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, keys };
}

describe("connection commands", () => {
  it("needs the desktop's signature for each of the five commands", () => {
    const commands = [
      { type: "add_connection", id: "a", name: "A", server: { transport: "http", url: "https://a.example.com" }, secretNames: [] },
      { type: "edit_connection", connectionId: "a", name: "A", server: { transport: "http", url: "https://a.example.com" }, secretNames: [] },
      { type: "remove_connection", connectionId: "a" },
      { type: "test_connection", connectionId: "a" },
      { type: "set_connection_tools", connectionId: "a", ticked: [] },
    ] as Command[];
    expect(commands.map((command) => needsApproval(command))).toEqual([true, true, true, true, true]);
  });

  it("adds a stdio connection with a secret, tests it, ticks two tools, edits its secret and removes it, leaving no trace", async () => {
    const { home, secrets, client, command, events } = await setUp();
    // A private temp folder, set after the engine's own folders are made: the Test of this flow makes its folder there and no other test file's folders are seen.
    const privateTmp = mkdtempSync(join(tmpdir(), "t-"));
    const outer = process.env["TMPDIR"];
    process.env["TMPDIR"] = privateTmp;
    cleanups.push(() => {
      if (outer === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = outer;
      rmSync(privateTmp, { recursive: true, force: true });
    });
    const added = await command({
      type: "add_connection",
      id: "orders-db",
      name: "Postgres · Northwind prod",
      server: { transport: "stdio", command: process.execPath, args: [FAKE_SERVER, "ok"], env: { LOG_LEVEL: "info" } },
      secretNames: ["API_KEY"],
      secrets: { API_KEY: MARKER },
      account: "read-only",
    });
    expect(added).toMatchObject({ ok: true, data: { connection: { id: "orders-db", type: "MCP server", account: "read-only", tools: [], ticked: [], usedBy: [] } } });
    expect(added.ok && JSON.stringify(added.data)).not.toContain(MARKER);
    expect(await stored(secrets, "orders-db", "e-api-key")).toBe(true);
    const setup = await client.query({ type: "setup" });
    expect(setup.ok && setup.data.connections.map((connection) => connection.id)).toContain("orders-db");

    // Test starts the real fake server through the real MCP client, with the secret in its environment.
    const tested = await command({ type: "test_connection", connectionId: "orders-db" });
    expect(tested).toMatchObject({ ok: true, data: { gone: [], connection: { tested: { ok: true }, ticked: [] } } });
    expect(tested.ok && (tested.data as { connection: { tools: { name: string }[] } }).connection.tools.map((tool) => tool.name)).toEqual(["query", "drop-table"]);

    expect(await command({ type: "set_connection_tools", connectionId: "orders-db", ticked: ["nothing"] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await command({ type: "set_connection_tools", connectionId: "orders-db", ticked: ["query", "drop-table"] })).toMatchObject({ ok: true, data: { connection: { ticked: ["query", "drop-table"] } } });

    expect(await command({ type: "edit_connection", connectionId: "orders-db", name: "Postgres · Northwind prod", server: { transport: "stdio", command: process.execPath, args: [FAKE_SERVER, "ok"], env: { LOG_LEVEL: "info" } }, secretNames: ["API_KEY", "DB_PASSWORD"], secrets: { API_KEY: "rotated-value", DB_PASSWORD: "pw" } })).toMatchObject({ ok: true });
    expect(await stored(secrets, "orders-db", "e-db-password")).toBe(true);
    const read = await connections(client);
    expect(read.connections.find((connection) => connection.id === "orders-db")?.transport).toMatchObject({ kind: "stdio", secretEnv: [{ name: "API_KEY", hasSecret: true }, { name: "DB_PASSWORD", hasSecret: true }] });
    expect(read.connections.map((connection) => connection.id)).toContain("postgres-prod");

    expect(await command({ type: "remove_connection", connectionId: "orders-db" })).toEqual({ ok: true, data: null });
    expect(await stored(secrets, "orders-db", "e-api-key")).toBe(false);
    expect(await stored(secrets, "orders-db", "e-db-password")).toBe(false);
    expect(readFileSync(join(home, "connections.yaml"), "utf8")).not.toContain("orders-db");
    expect(events.some((event) => event.kind === "event" && event.event.type === "setup_changed")).toBe(true);
    // Test's server folder is gone, and Tokama's home holds nothing but connections.yaml.
    expect(readdirSync(privateTmp)).toEqual([]);
    expect(filesUnder(home).map((file) => file.slice(home.length + 1))).toEqual(["connections.yaml"]);
  });

  it("does the same for an http connection with a secret header", async () => {
    const { secrets, client, command, home } = await setUp();
    const { url, keys } = await httpServer();
    expect(await command({ type: "add_connection", id: "app-insights", name: "App Insights · Northwind prod", server: { transport: "http", url }, secretNames: ["X-Api-Key"], secrets: { "X-Api-Key": MARKER } })).toMatchObject({ ok: true });
    expect(await stored(secrets, "app-insights", "h-x-api-key")).toBe(true);
    const tested = await command({ type: "test_connection", connectionId: "app-insights" });
    expect(tested).toMatchObject({ ok: true, data: { connection: { tested: { ok: true }, tools: [{ name: "query-logs", readHint: true }, { name: "purge" }] } } });
    expect(keys.every((key) => key === MARKER)).toBe(true);
    expect(await command({ type: "set_connection_tools", connectionId: "app-insights", ticked: ["query-logs"] })).toMatchObject({ ok: true });
    expect((await connections(client)).connections.find((connection) => connection.id === "app-insights")?.ticked).toEqual(["query-logs"]);
    expect(await command({ type: "remove_connection", connectionId: "app-insights" })).toEqual({ ok: true, data: null });
    expect(await stored(secrets, "app-insights", "h-x-api-key")).toBe(false);
    expect(readFileSync(join(home, "connections.yaml"), "utf8")).not.toContain("app-insights");
  });

  it("answers a Test that fails with the connection and one plain reason that holds no secret", async () => {
    const { command } = await setUp();
    await command({ type: "add_connection", id: "orders-db", name: "Orders", server: { transport: "stdio", command: process.execPath, args: [FAKE_SERVER, "exit"] }, secretNames: ["API_KEY"], secrets: { API_KEY: MARKER } });
    const tested = await command({ type: "test_connection", connectionId: "orders-db" });
    expect(tested).toMatchObject({ ok: true, data: { connection: { tested: { ok: false, reason: expect.stringContaining("code 3") } } } });
  });

  it("refuses add while the secret store cannot be used, with its reason, and stores nothing", async () => {
    const locked: SecretStore = { ...createMemorySecretStore(), check: () => Promise.resolve({ ok: false, error: { code: "unavailable", message: "the keyring is locked" } }) };
    const { command, home, client } = await setUp({ secrets: locked });
    const reply = await command({ type: "add_connection", id: "orders-db", name: "Orders", server: { transport: "stdio", command: "orders-mcp", args: [] }, secretNames: ["API_KEY"], secrets: { API_KEY: MARKER } });
    expect(reply).toMatchObject({ ok: false, error: { code: "invalid_state", message: expect.stringContaining("keyring is locked") } });
    expect(existsSync(join(home, "connections.yaml"))).toBe(false);
    expect(await client.query({ type: "connections" })).toMatchObject({ ok: true, data: { secretStore: { message: "the keyring is locked" } } });
  });

  it("refuses to change a sample connection", async () => {
    const { command } = await setUp();
    expect(await command({ type: "remove_connection", connectionId: "postgres-prod" })).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("sample connection") } });
    expect(await command({ type: "add_connection", id: "postgres-prod", name: "X", server: { transport: "http", url: "https://a.example.com" }, secretNames: [] })).toMatchObject({ ok: false, error: { code: "already_exists" } });
  });

  it("puts the secret value in no file, reply, event, log line or error", async () => {
    const { root, dir, home, client, command, events, replies, logs } = await setUp();
    const { url } = await httpServer();
    await command({ type: "add_connection", id: "Bad Id", name: "Orders", server: { transport: "http", url }, secretNames: ["X-Api-Key"], secrets: { "X-Api-Key": MARKER } });
    await command({ type: "add_connection", id: "orders-db", name: "Orders", server: { transport: "stdio", command: process.execPath, args: [FAKE_SERVER, "echo"] }, secretNames: ["API_KEY"], secrets: { API_KEY: MARKER } });
    await command({ type: "add_connection", id: "api-docs", name: "Docs", server: { transport: "http", url }, secretNames: ["X-Api-Key"], secrets: { "X-Api-Key": MARKER } });
    await command({ type: "add_connection", id: "api-docs", name: "Docs", server: { transport: "http", url }, secretNames: ["X-Api-Key"], secrets: { "X-Api-Key": MARKER } });
    await command({ type: "add_connection", id: "leaky", name: "Leaky", server: { transport: "stdio", command: "x", args: [], env: { AUTH_TOKEN: MARKER } }, secretNames: [] });
    // The fake server echoes its API_KEY into a tool description: the stored listing hides it.
    await command({ type: "test_connection", connectionId: "orders-db" });
    await command({ type: "test_connection", connectionId: "api-docs" });
    await command({ type: "edit_connection", connectionId: "api-docs", name: "Docs", server: { transport: "http", url }, secretNames: ["X-Api-Key"], secrets: { "X-Api-Key": `${MARKER}-2` } });
    await connections(client);
    await client.query({ type: "setup" });
    await command({ type: "remove_connection", connectionId: "api-docs" });

    const everything = [JSON.stringify(replies), JSON.stringify(events), logs.join("\n"), ...filesUnder(root).map((file) => (file.endsWith(".sock") ? "" : readFileSync(file, "latin1"))), ...filesUnder(dir).map((file) => (file.endsWith(".sock") ? "" : readFileSync(file, "latin1")))];
    expect(everything.some((text) => text.includes("marker-71c0d5e2"))).toBe(false);
    expect(readFileSync(join(home, "connections.yaml"), "utf8")).toContain("Key is [secret]");
  });

  it("never touches the AI CLIs' own configuration: no code of the connection store names it", () => {
    const sources = [...filesUnder(join(import.meta.dirname, "..", "..", "..", "packages", "core", "src", "slices", "connections")), ...filesUnder(join(import.meta.dirname, "..", "..", "..", "packages", "core", "src", "adapters", "connector")), join(import.meta.dirname, "connections.ts")];
    for (const file of sources.filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\.claude\.json|\.codex|\.mcp\.json|\.zshrc|\.bashrc/);
    }
  });
});
