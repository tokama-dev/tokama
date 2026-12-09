import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "../../kernel/clock/index.js";
import { err, ok } from "../../kernel/result/index.js";
import { createMemorySecretStore, type SecretStore } from "../../kernel/secrets/index.js";
import type { Connector, ConnectorTarget, ToolInfo } from "../../kernel/ports/index.js";
import {
  addConnection,
  editConnection,
  listConnections,
  loadConnections,
  removeConnection,
  setConnectionTools,
  summariesOf,
  testConnection,
  type ConnectionInput,
  type ConnectionsOptions,
} from "./index.js";

const MARKER = "marker-9f3a1c7e-secret-value";
let home: string;
let secrets: SecretStore;
let options: ConnectionsOptions;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tokama-connections-"));
  secrets = createMemorySecretStore();
  options = { tokamaHome: home, secrets, clock: manualClock(1_700_000_000_000) };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const file = () => readFileSync(join(home, "connections.yaml"), "utf8");
const stdio = (extra: Partial<ConnectionInput> = {}): ConnectionInput => ({
  name: "Postgres · Northwind prod",
  server: { transport: "stdio", command: "orders-mcp", args: ["--read"], env: { LOG_LEVEL: "info" } },
  secretNames: ["API_KEY"],
  secrets: { API_KEY: MARKER },
  ...extra,
});
const http = (extra: Partial<ConnectionInput> = {}): ConnectionInput => ({
  name: "App Insights · Northwind prod",
  server: { transport: "http", url: "https://mcp.example.com/mcp" },
  secretNames: ["X-Api-Key"],
  secrets: { "X-Api-Key": MARKER },
  ...extra,
});
const has = async (connectionId: string, key: string) => {
  const found = await secrets.has({ connectionId, key });
  return found.ok && found.value;
};
const tools = (...names: string[]): ToolInfo[] => names.map((name) => ({ name, description: `Does ${name}.` }));
/** A string is a failure's message; `{ message, output }` a failure with the server's own words. */
const connector = (listing: () => ToolInfo[] | string | { message: string; output: string }, seen: ConnectorTarget[] = []) => (target: ConnectorTarget): Connector => {
  seen.push(target);
  return {
    listTools: () => {
      const result = listing();
      if (Array.isArray(result)) return Promise.resolve(ok(result));
      const failure = typeof result === "string" ? { message: result } : result;
      return Promise.resolve(err({ code: "failed" as const, reason: "failed" as const, ...failure }));
    },
    callTool: () => Promise.resolve(ok({ text: "", isError: false })),
  };
};
const unusable = (base: SecretStore, broken: Partial<Record<"check" | "has" | "delete" | "set", true>>): SecretStore => {
  const down = () => Promise.resolve(err({ code: "unavailable" as const, message: "the keyring is locked" }));
  return {
    set: broken.set ? down : (ref, value) => base.set(ref, value),
    get: (ref) => base.get(ref),
    delete: broken.delete ? down : (ref) => base.delete(ref),
    has: broken.has ? down : (ref) => base.has(ref),
    check: broken.check ? down : () => base.check(),
  };
};

describe("addConnection", () => {
  it("stores the secret in the secret store and never in the file", async () => {
    const added = await addConnection(options, { id: "orders-db", ...stdio() });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.value.warnings).toEqual([]);
    expect(added.value.connection.transport).toMatchObject({ kind: "stdio", command: "orders-mcp", env: { LOG_LEVEL: "info" }, secretEnv: [{ name: "API_KEY", hasSecret: true }] });
    expect(file()).not.toContain(MARKER);
    expect(file()).toContain("secret_env:");
    expect(JSON.stringify(added.value)).not.toContain(MARKER);
    expect(await has("orders-db", "e-api-key")).toBe(true);
    const got = await secrets.get({ connectionId: "orders-db", key: "e-api-key" });
    expect(got.ok && got.value.reveal()).toBe(MARKER);
  });

  it("adds an http connection with a secret header", async () => {
    const added = await addConnection(options, { id: "app-insights", ...http() });
    expect(added.ok && added.value.connection.transport).toMatchObject({ kind: "http", secretHeaders: [{ name: "X-Api-Key", hasSecret: true }] });
    expect(await has("app-insights", "h-x-api-key")).toBe(true);
    expect(file()).not.toContain(MARKER);
  });

  it("refuses a secret value that holds a line break, and stores nothing", async () => {
    for (const value of ["one\ntwo", "one\rtwo"]) {
      expect(await addConnection(options, { id: "orders-db", ...stdio({ secrets: { API_KEY: value } }) })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    }
    expect(await has("orders-db", "e-api-key")).toBe(false);
    expect(() => file()).toThrow();
  });

  it("refuses while the secret store cannot be used, and stores nothing anywhere", async () => {
    const result = await addConnection({ ...options, secrets: unusable(secrets, { check: true }) }, { id: "orders-db", ...stdio() });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(!result.ok && result.error.message).toContain("Nothing was stored");
    expect(await has("orders-db", "e-api-key")).toBe(false);
    expect(() => file()).toThrow();
  });

  it.each([
    ["a bad id", { id: "Orders DB" }, "lowercase"],
    ["a secret without a value", { id: "orders-db", secrets: {} }, "Give a value"],
    ["two secrets that share a key", { id: "orders-db", secretNames: ["API_KEY", "api_key"], secrets: { API_KEY: "a", api_key: "b" } }, "same key"],
    ["a plain variable that looks like a secret", { id: "orders-db", server: { transport: "stdio" as const, command: "x", args: [], env: { AUTH_TOKEN: "abc" } } }, "looks like a secret"],
    ["PGPASSWORD as a plain variable", { id: "orders-db", server: { transport: "stdio" as const, command: "x", args: [], env: { PGPASSWORD: "abc" } } }, "looks like a secret"],
    ["DATABASE_URL as a plain variable", { id: "orders-db", server: { transport: "stdio" as const, command: "x", args: [], env: { DATABASE_URL: "postgresql://db.local/orders" } } }, "looks like a secret"],
    ["GITHUB_PAT as a plain variable", { id: "orders-db", server: { transport: "stdio" as const, command: "x", args: [], env: { GITHUB_PAT: "abc" } } }, "looks like a secret"],
    ["a secret header that Tokama sets itself", { id: "orders-db", ...http({ secretNames: ["Content-Type"], secrets: { "Content-Type": "x" } }) }, "sets the header"],
    ["a URL with a password", { id: "orders-db", ...http({ server: { transport: "http", url: "https://u:p@mcp.example.com/" } }) }, "user name or password"],
    ["plain http to another computer", { id: "orders-db", ...http({ server: { transport: "http", url: "http://mcp.example.com/" } }) }, "https address"],
    ["a value for a name that is not listed", { id: "orders-db", secrets: { API_KEY: "a", OTHER: "b" } }, "not in the list"],
  ])("refuses %s", async (_label, change, words) => {
    const result = await addConnection(options, Object.assign({ id: "orders-db" }, stdio(), change) as never);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain(words);
    expect(await has("orders-db", "e-api-key")).toBe(false);
  });

  it("refuses an id that exists", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    expect(await addConnection(options, { id: "orders-db", ...stdio() })).toMatchObject({ ok: false, error: { code: "already_exists" } });
  });

  it("keeps the comments of the file", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    writeFileSync(join(home, "connections.yaml"), file().replace("  - id: orders-db", "  # the prod database\n  - id: orders-db"));
    await addConnection(options, { id: "app-insights", ...http() });
    expect(file()).toContain("# the prod database");
    expect(file()).toContain("format: 1");
  });
});

describe("the file", () => {
  it("refuses an unknown or secret-looking field with its line", async () => {
    writeFileSync(join(home, "connections.yaml"), "format: 1\nconnections:\n  - id: orders-db\n    name: Orders\n    transport: stdio\n    command: orders-mcp\n    api_key: abc\n");
    const loaded = await loadConnections(home);
    expect(loaded).toMatchObject({ ok: false, error: [{ line: 7, message: expect.stringContaining("isn't a known field") }] });
  });

  it("refuses a secret-looking plain environment value", async () => {
    writeFileSync(join(home, "connections.yaml"), "format: 1\nconnections:\n  - id: orders-db\n    name: Orders\n    transport: stdio\n    command: orders-mcp\n    env:\n      PASSWORD: abc\n");
    const loaded = await loadConnections(home);
    expect(loaded.ok).toBe(false);
    expect(!loaded.ok && loaded.error[0]?.message).toContain("looks like a secret");
  });

  it("refuses a change while the file has problems", async () => {
    writeFileSync(join(home, "connections.yaml"), "format: 1\nconnections:\n  - id: orders-db\n");
    expect(await addConnection(options, { id: "other", ...stdio() })).toMatchObject({ ok: false, error: { code: "invalid_config" } });
    expect(await has("other", "e-api-key")).toBe(false);
  });
});

describe("credentials in plain fields", () => {
  const withValues = (args: string[], env: Record<string, string> = {}) => stdio({ server: { transport: "stdio", command: "orders-mcp", args, env }, secretNames: [], secrets: {} });

  it("saves a connection whose argument holds a password in a URL, and warns about it", async () => {
    const added = await addConnection(options, { id: "orders-db", ...withValues(["--dsn", "postgresql://app:example@db.local/orders"]) });
    expect(added.ok).toBe(true);
    expect(added.ok && added.value.warnings).toHaveLength(1);
    expect(added.ok && added.value.warnings[0]).toMatch(/argument.*process list.*secret environment variable/);
    expect(file()).toContain("postgresql://app:example@db.local/orders");
  });

  it("warns about a variable value too, once for two such values, and on edit", async () => {
    const env = { UPSTREAM_ONE: "https://app:example@one.local/", UPSTREAM_TWO: "https://app:example@two.local/" };
    const added = await addConnection(options, { id: "orders-db", ...withValues([], env) });
    expect(added.ok && added.value.warnings).toHaveLength(1);
    expect(added.ok && added.value.warnings[0]).toContain("environment variable");
    const edited = await editConnection(options, "orders-db", withValues(["postgresql://app:example@db.local/orders"], env));
    expect(edited.ok && edited.value.warnings).toHaveLength(2);
  });

  it("does not warn about a URL with no password, or text that only looks like one", async () => {
    const added = await addConnection(options, { id: "orders-db", ...withValues(["postgresql://db.local/orders", "--note=a://b", "user:pass@host"], { PGSSLMODE: "require", LOG_AT: "https://db.local:5432/x@y" }) });
    expect(added.ok && added.value.warnings).toEqual([]);
  });
});

describe("editConnection", () => {
  it("keeps the secret that an edit drops when the file cannot be written", async () => {
    await addConnection(options, { id: "orders-db", ...stdio({ secretNames: ["API_KEY", "DB_PASSWORD"], secrets: { API_KEY: MARKER, DB_PASSWORD: "pw-1" } }) });
    chmodSync(home, 0o500);
    try {
      const edited = await editConnection(options, "orders-db", stdio({ secretNames: ["API_KEY"], secrets: {} }));
      expect(edited).toMatchObject({ ok: false, error: { code: "write_failed" } });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(await has("orders-db", "e-db-password")).toBe(true);
    expect(file()).toContain("DB_PASSWORD");
  });

  it("refuses a header name Tokama sets before it touches the secret store", async () => {
    await addConnection(options, { id: "app-insights", ...http() });
    const edited = await editConnection(options, "app-insights", http({ secretNames: ["Content-Type"], secrets: { "Content-Type": "x" } }));
    expect(edited).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await has("app-insights", "h-x-api-key")).toBe(true);
    expect(await has("app-insights", "h-content-type")).toBe(false);
    expect(file()).toContain("X-Api-Key");
  });

  it("deletes the key of a secret that is dropped and rotates one that is given again", async () => {
    await addConnection(options, { id: "orders-db", ...stdio({ secretNames: ["API_KEY", "DB_PASSWORD"], secrets: { API_KEY: MARKER, DB_PASSWORD: "pw-1" } }) });
    const edited = await editConnection(options, "orders-db", stdio({ secretNames: ["API_KEY"], secrets: { API_KEY: "rotated" } }));
    expect(edited.ok).toBe(true);
    expect(await has("orders-db", "e-db-password")).toBe(false);
    const got = await secrets.get({ connectionId: "orders-db", key: "e-api-key" });
    expect(got.ok && got.value.reveal()).toBe("rotated");
  });

  it("keeps a stored secret when no new value is given", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const edited = await editConnection(options, "orders-db", stdio({ name: "Orders", secrets: {} }));
    expect(edited.ok && edited.value.connection.name).toBe("Orders");
    const got = await secrets.get({ connectionId: "orders-db", key: "e-api-key" });
    expect(got.ok && got.value.reveal()).toBe(MARKER);
  });

  it("needs a value for a secret that is new", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const edited = await editConnection(options, "orders-db", stdio({ secretNames: ["API_KEY", "EXTRA"], secrets: {} }));
    expect(edited.ok).toBe(false);
  });

  it("deletes every old key when the transport changes", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const edited = await editConnection(options, "orders-db", http());
    expect(edited.ok).toBe(true);
    expect(await has("orders-db", "e-api-key")).toBe(false);
    expect(await has("orders-db", "h-x-api-key")).toBe(true);
  });

  it("drops the listing and the ticks of a server that changed, and keeps them for a rename", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    await testConnection({ ...options, connect: connector(() => tools("query", "describe")) }, "orders-db");
    await setConnectionTools(options, "orders-db", ["query"]);
    const renamed = await editConnection(options, "orders-db", stdio({ name: "Orders", secrets: {} }));
    expect(renamed.ok && renamed.value.connection.ticked).toEqual(["query"]);
    const moved = await editConnection(options, "orders-db", stdio({ server: { transport: "stdio", command: "other-mcp", args: [] }, secrets: {} }));
    expect(moved.ok && [moved.value.connection.tools, moved.value.connection.ticked, moved.value.connection.tested]).toEqual([[], [], undefined]);
  });

  it("keeps the listing and the ticks when the same server comes in another order, or with an empty list for an absent one", async () => {
    const server = (env: Record<string, string>): ConnectionInput["server"] => ({ transport: "stdio", command: "orders-mcp", args: [], env });
    await addConnection(options, { id: "orders-db", ...stdio({ server: server({ A_B: "1", C_D: "2" }), secretNames: ["API_KEY", "DB_PASSWORD"], secrets: { API_KEY: "value-one-7q", DB_PASSWORD: "value-two-7q" } }) });
    const tried = await testConnection({ ...options, connect: connector(() => tools("query", "describe")) }, "orders-db");
    expect(tried.ok && tried.value.connection.tools.length).toBe(2);
    expect((await setConnectionTools(options, "orders-db", ["query"])).ok).toBe(true);
    const reordered = await editConnection(options, "orders-db", stdio({ server: server({ C_D: "2", A_B: "1" }), secretNames: ["DB_PASSWORD", "API_KEY"], secrets: {} }));
    expect(reordered.ok && [reordered.value.connection.tools.length, reordered.value.connection.ticked]).toEqual([2, ["query"]]);
    const changed = await editConnection(options, "orders-db", stdio({ server: server({ C_D: "3", A_B: "1" }), secretNames: ["DB_PASSWORD", "API_KEY"], secrets: {} }));
    expect(changed.ok && [changed.value.connection.tools, changed.value.connection.ticked]).toEqual([[], []]);
  });

  it("needs a usable secret store only for a change that stores or deletes a secret", async () => {
    const locked = { ...options, secrets: unusable(secrets, { check: true }) };
    const plain = { name: "Orders", server: { transport: "stdio" as const, command: "orders-mcp", args: [] }, secretNames: [] };
    expect((await addConnection(locked, { id: "orders-db", ...plain })).ok).toBe(true);
    expect((await editConnection(locked, "orders-db", { ...plain, name: "Orders renamed" })).ok).toBe(true);
    await addConnection(options, { id: "with-key", ...stdio() });
    expect(await editConnection(locked, "with-key", stdio({ secretNames: [], secrets: {} }))).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await editConnection(locked, "with-key", stdio({ name: "Renamed", secrets: {} }))).toMatchObject({ ok: true });
  });

  it("is refused for an id that is not there", async () => {
    expect(await editConnection(options, "nope", stdio())).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("removeConnection", () => {
  it("deletes the keychain entries and the entry in the file, leaving no trace", async () => {
    await addConnection(options, { id: "orders-db", ...stdio({ secretNames: ["API_KEY", "DB_PASSWORD"], secrets: { API_KEY: MARKER, DB_PASSWORD: "pw" } }) });
    expect(await removeConnection(options, "orders-db")).toEqual({ ok: true, value: undefined });
    expect(await has("orders-db", "e-api-key")).toBe(false);
    expect(await has("orders-db", "e-db-password")).toBe(false);
    expect(file()).not.toContain("orders-db");
  });

  it("is refused, with the entry kept, when a secret cannot be deleted", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const result = await removeConnection({ ...options, secrets: unusable(secrets, { delete: true }) }, "orders-db");
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(file()).toContain("orders-db");
    expect(await has("orders-db", "e-api-key")).toBe(true);
  });
});

describe("listConnections", () => {
  it("shows a locked secret store as locked, not as missing", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const listed = await listConnections({ ...options, secrets: unusable(secrets, { has: true, check: true }) });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.secretStore?.message).toContain("locked");
    expect(listed.value.connections[0]?.transport).toMatchObject({ secretEnv: [{ name: "API_KEY", hasSecret: false, locked: true }] });
  });

  it("shows a secret that was never stored as missing", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    await secrets.delete({ connectionId: "orders-db", key: "e-api-key" });
    const listed = await listConnections(options);
    expect(listed.ok && listed.value.connections[0]?.transport).toMatchObject({ secretEnv: [{ name: "API_KEY", hasSecret: false }] });
  });

  it("summarises connections for setup without asking the secret store", async () => {
    await addConnection(options, { id: "orders-db", ...stdio({ account: "read-only", localAiOnly: true }) });
    const loaded = await loadConnections(home);
    expect(loaded.ok && summariesOf(loaded.value.entries)).toEqual([{ id: "orders-db", name: "Postgres · Northwind prod", type: "MCP server", account: "read-only", localAiOnly: true }]);
  });
});

describe("testConnection and ticks", () => {
  it("hands the stored secrets to the connector and stores the listing with nothing ticked", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const seen: ConnectorTarget[] = [];
    const tested = await testConnection({ ...options, connect: connector(() => [{ name: "query", description: "Runs a query.", readHint: true }, ...tools("drop")], seen) }, "orders-db");
    expect(tested.ok).toBe(true);
    if (!tested.ok) return;
    expect(seen[0]?.secrets["API_KEY"]?.reveal()).toBe(MARKER);
    expect(tested.value.connection.tools).toEqual([{ name: "query", description: "Runs a query.", readHint: true }, { name: "drop", description: "Does drop." }]);
    expect(tested.value.connection.ticked).toEqual([]);
    expect(tested.value.connection.tested).toEqual({ at: 1_700_000_000_000, ok: true, tookMs: 0 });
    expect(tested.value.connection.newTools).toBeUndefined();
    expect(file()).not.toContain(MARKER);
  });

  it("records how long the server took, for a passed and for a failed Test, and keeps it after a reload", async () => {
    const clock = manualClock(1_700_000_000_000);
    const timed = { ...options, clock };
    await addConnection(timed, { id: "orders-db", ...stdio() });
    const passed = await testConnection({ ...timed, connect: connector(() => (clock.advance(1234), tools("query"))) }, "orders-db");
    expect(passed.ok && passed.value.connection.tested?.tookMs).toBe(1234);
    const failed = await testConnection({ ...timed, connect: connector(() => (clock.advance(25_000), "The server did not answer in time.")) }, "orders-db");
    expect(failed.ok && failed.value.connection.tested).toMatchObject({ ok: false, tookMs: 25_000 });
    const listed = await listConnections(timed);
    expect(listed.ok && listed.value.connections[0]?.tested?.tookMs).toBe(25_000);
  });

  it("stores the tools that are new and the ticked ones that are gone, so they survive a reload", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    let listing = tools("query", "describe");
    const connect = connector(() => listing);
    await testConnection({ ...options, connect }, "orders-db");
    await setConnectionTools(options, "orders-db", ["query", "describe"]);
    listing = tools("query", "explain", "vacuum");
    await testConnection({ ...options, connect }, "orders-db");
    const listed = await listConnections(options);
    expect(listed.ok && listed.value.connections[0]).toMatchObject({ ticked: ["query"], newTools: ["explain", "vacuum"], goneTools: ["describe"] });
    expect(file()).toContain("new_tools");
    // Ticking a new tool ends its "new"; a failed Test and an edit that keeps the server change nothing.
    await setConnectionTools(options, "orders-db", ["query", "vacuum"]);
    await testConnection({ ...options, connect: connector(() => "The server did not answer in time.") }, "orders-db");
    await editConnection(options, "orders-db", stdio({ name: "Renamed" }));
    const after = await listConnections(options);
    expect(after.ok && after.value.connections[0]).toMatchObject({ newTools: ["explain"], goneTools: ["describe"] });
    // The next Test that lists the same tools finds nothing new and nothing gone.
    await testConnection({ ...options, connect }, "orders-db");
    const same = await listConnections(options);
    expect(same.ok && same.value.connections[0]?.newTools).toBeUndefined();
    expect(same.ok && same.value.connections[0]?.goneTools).toBeUndefined();
  });

  it("drops what a Test found when the server changes", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    let listing = tools("query");
    const connect = connector(() => listing);
    await testConnection({ ...options, connect }, "orders-db");
    listing = tools("query", "explain");
    await testConnection({ ...options, connect }, "orders-db");
    const edited = await editConnection(options, "orders-db", stdio({ server: { transport: "stdio", command: "other-mcp", args: [] } }));
    expect(edited.ok && edited.value.connection.newTools).toBeUndefined();
  });

  it("keeps ticks of tools still listed, leaves a new tool unticked and reports a ticked tool that is gone", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    let listing = tools("query", "describe");
    const connect = connector(() => listing);
    await testConnection({ ...options, connect }, "orders-db");
    expect((await setConnectionTools(options, "orders-db", ["query", "describe"])).ok).toBe(true);
    listing = tools("query", "explain");
    const again = await testConnection({ ...options, connect }, "orders-db");
    expect(again.ok && again.value.gone).toEqual(["describe"]);
    expect(again.ok && again.value.connection.ticked).toEqual(["query"]);
  });

  it("refuses a tick that is not in the listing", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    await testConnection({ ...options, connect: connector(() => tools("query")) }, "orders-db");
    const result = await setConnectionTools(options, "orders-db", ["query", "nothing"]);
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect((await setConnectionTools(options, "orders-db", [])).ok).toBe(true);
  });

  it("answers a failed Test with the connection and the reason, scrubbed of every secret value, and keeps the old listing", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    await testConnection({ ...options, connect: connector(() => tools("query")) }, "orders-db");
    const failed = await testConnection({ ...options, connect: connector(() => `The server said: key ${MARKER} is wrong ("${MARKER}")`) }, "orders-db");
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.value.connection.tested).toMatchObject({ ok: false });
    expect(failed.value.connection.tested?.reason).toContain("[secret]");
    expect(failed.value.connection.tested?.reason).not.toContain(MARKER);
    expect(failed.value.connection.tools.map((tool) => tool.name)).toEqual(["query"]);
    expect(file()).not.toContain(MARKER);
  });

  it("keeps what the server said apart from the reason, with its line breaks, scrubbed of every secret and cut", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const said = `line one\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\nkey ${MARKER}\n${"x".repeat(2000)}`;
    const failed = await testConnection({ ...options, connect: connector(() => ({ message: "The server exited with code 1 before it answered.", output: said })) }, "orders-db");
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    const tested = failed.value.connection.tested;
    expect(tested?.reason).toBe("The server exited with code 1 before it answered.");
    expect(tested?.output?.startsWith("line one\n")).toBe(true);
    expect(tested?.output).toContain("[secret]");
    expect(tested?.output).not.toContain(MARKER);
    expect(tested?.output).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(tested?.output?.length).toBeLessThanOrEqual(1000);
    expect(file()).not.toContain(MARKER);
    // A Test that passes later leaves no old output behind.
    const passed = await testConnection({ ...options, connect: connector(() => tools("query")) }, "orders-db");
    expect(passed.ok && passed.value.connection.tested?.output).toBeUndefined();
  });

  it("scrubs a description in which the server echoes a secret, before it is cut", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const echo = `${"x".repeat(290)}${MARKER}`;
    const tested = await testConnection({ ...options, connect: connector(() => [{ name: "query", description: echo }]) }, "orders-db");
    expect(tested.ok && tested.value.connection.tools[0]?.description).not.toContain("marker-");
    expect(file()).not.toContain("marker-");
  });

  it("says a secret that is not stored needs to be entered again, without starting the server", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    await secrets.delete({ connectionId: "orders-db", key: "e-api-key" });
    const seen: ConnectorTarget[] = [];
    const tested = await testConnection({ ...options, connect: connector(() => tools("query"), seen) }, "orders-db");
    expect(seen).toEqual([]);
    expect(tested.ok && tested.value.connection.tested?.reason).toContain("is not stored");
  });

  it("stores plain text for a description with markup and control characters as the connector gave it", async () => {
    await addConnection(options, { id: "orders-db", ...stdio() });
    const tested = await testConnection({ ...options, connect: connector(() => [{ name: "query", description: "<b>bold</b> & more" }]) }, "orders-db");
    expect(tested.ok && tested.value.connection.tools[0]?.description).toBe("<b>bold</b> & more");
  });
});
