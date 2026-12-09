// The engine's side of connections that needs no running engine: the sample ids belong to the
// sample engine only, and a build without the connector adapter refuses Test with one plain reply.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySecretStore, type ProcessRunner } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionsEngine, type ConnectionsEngineOptions } from "./connections.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function engine(options: Partial<ConnectionsEngineOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tokama-conn-"));
  homes.push(home);
  return new ConnectionsEngine({ home, secrets: createMemorySecretStore(), runner: {} as ProcessRunner, sample: false, workflows: () => Promise.resolve([]), changed: () => Promise.resolve(), log: () => undefined, ...options });
}

const add = (id: string) => ({ type: "add_connection" as const, id, name: "Postgres · Northwind prod", server: { transport: "http" as const, url: "https://mcp.example.com/mcp" }, secretNames: [] });

describe("ConnectionsEngine", () => {
  it("takes the id of a sample connection when the engine is not a sample engine", async () => {
    const real = engine();
    expect(await real.command(add("postgres-prod") as never)).toMatchObject({ ok: true });
    expect(await real.command({ type: "remove_connection", connectionId: "postgres-prod" } as never)).toEqual({ ok: true, data: null });
  });

  it("carries the warnings of a save in the reply, and none when there are none", async () => {
    const real = engine();
    const quiet = await real.command(add("orders-db") as never);
    expect(quiet).toMatchObject({ ok: true });
    expect(quiet.ok && quiet.data).not.toHaveProperty("warnings");
    const stdio = { type: "add_connection" as const, id: "orders-pg", name: "Orders", server: { transport: "stdio" as const, command: "orders-mcp", args: ["postgresql://app:example@db.local/orders"] }, secretNames: [] };
    const warned = await real.command(stdio as never);
    expect(warned.ok && (warned.data as { warnings: string[] }).warnings).toHaveLength(1);
  });

  it("refuses the id of a sample connection in the sample engine", async () => {
    expect(await engine({ sample: true }).command(add("postgres-prod") as never)).toMatchObject({ ok: false, error: { code: "already_exists" } });
  });

  it("answers Test with one plain refusal when the build has no connector adapter, and changes nothing", async () => {
    const bare = engine({ adapter: undefined });
    await bare.command(add("orders-db") as never);
    expect(await bare.command({ type: "test_connection", connectionId: "orders-db" } as never)).toEqual({
      ok: false,
      error: { code: "not_implemented", message: "This build of Tokama has no connector for MCP servers, so a connection can't be tested." },
    });
  });
});
