import { SecretEnvNameSchema, SecretHeaderNameSchema } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { canSave, commandFields, connectionId, joinCommand, labelsOf, listingChange, reachOf, secretNamesProblem, serverKey, splitCommand, stateOf } from "./connectionsModel.js";

describe("the command line", () => {
  it("splits on spaces and groups quoted words", () => {
    expect(splitCommand("npx -y @northwind/postgres-mcp --database orders")).toEqual(["npx", "-y", "@northwind/postgres-mcp", "--database", "orders"]);
    expect(splitCommand(`run "two words" 'single quoted' ""`)).toEqual(["run", "two words", "single quoted", ""]);
    expect(splitCommand("   ")).toEqual([]);
  });

  it("gives every argument back after a join and a split, spaces, quotes and backslashes included", () => {
    for (const parts of [["node", "server.js", "--path", "/Users/a b/c"], ["x", 'say "hi"', "it's", "back\\slash", ""], ["only"]]) {
      expect(splitCommand(joinCommand(parts))).toEqual(parts);
    }
    expect(joinCommand(["npx", "-y", "pkg"])).toBe("npx -y pkg");
  });
});

describe("connectionId", () => {
  it("makes an id of lowercase letters, digits and hyphens, and numbers it when it is taken", () => {
    expect(connectionId("Postgres · Northwind prod", [])).toBe("postgres-northwind-prod");
    expect(connectionId("Postgres · Northwind prod", ["postgres-northwind-prod", "postgres-northwind-prod-2"])).toBe("postgres-northwind-prod-3");
    expect(connectionId("···", [])).toBe("connection");
    expect(connectionId("x".repeat(100), [])).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  });
});

describe("words of a connection", () => {
  const base = { ticked: [] as string[], account: undefined };
  it("names the state with a symbol and a word", () => {
    expect(stateOf({})).toMatchObject({ symbol: "!", word: "not tested" });
    expect(stateOf({ tested: { at: 1, ok: true } })).toMatchObject({ symbol: "✓", word: "ready" });
    expect(stateOf({ tested: { at: 1, ok: false, reason: "no" } })).toMatchObject({ symbol: "✕", word: "failed" });
  });

  it("says 'read tools only' for ticked tools and 'read-only account' only when the person said so", () => {
    expect(labelsOf(base)).toEqual(["no tool ticked yet"]);
    expect(labelsOf({ ticked: ["query"], account: undefined })).toEqual(["read tools only"]);
    expect(labelsOf({ ticked: ["query"], account: "read-only" })).toEqual(["read tools only", "read-only account"]);
  });
});

describe("secretNamesProblem", () => {
  it("accepts names the engine accepts for the kind of server", () => {
    expect(secretNamesProblem("stdio", ["API_KEY", "DATABASE_URL"])).toBeUndefined();
    expect(secretNamesProblem("http", ["X-Api-Key", "Authorization"])).toBeUndefined();
  });
  it("refuses a name the engine would refuse, a repeated name, and an underscore in a header", () => {
    expect(secretNamesProblem("stdio", ["api-key"])).toContain("“api-key” must be an environment variable name");
    expect(secretNamesProblem("http", ["DATABASE_URL"])).toContain("must be a header name");
    expect(secretNamesProblem("stdio", ["A", "A"])).toBe("The secret “A” is listed twice.");
  });
});

describe("secretNamesProblem against the engine's schemas", () => {
  it("agrees with SecretEnvNameSchema and SecretHeaderNameSchema on every kind of name", () => {
    const names = ["API_KEY", "api-key", "x", "9lives", "_x", "X-Api-Key", "9-x", "-x", "a".repeat(60), "a".repeat(61), "", "a b", "é"];
    for (const name of names) {
      expect(secretNamesProblem("stdio", [name]) === undefined, `stdio ${name}`).toBe(SecretEnvNameSchema.safeParse(name).success);
      expect(secretNamesProblem("http", [name]) === undefined, `http ${name}`).toBe(SecretHeaderNameSchema.safeParse(name).success);
    }
    expect(SecretEnvNameSchema.safeParse("api-key").error?.issues[0]?.message).toBe("must be an environment variable name: letters, digits and _, starting with a letter");
    expect(secretNamesProblem("stdio", ["api-key"])).toBe("The secret name “api-key” must be an environment variable name: letters, digits and _, starting with a letter.");
  });
});

describe("serverKey", () => {
  it("ignores extra spaces in a command line and in a URL, not a changed word", () => {
    expect(serverKey("stdio", "  logs-mcp   --stdio ")).toBe(serverKey("stdio", "logs-mcp --stdio"));
    expect(serverKey("stdio", "logs-mcp --stdio")).not.toBe(serverKey("stdio", "logs-mcp --http"));
    expect(serverKey("http", " https://a.example/mcp ")).toBe(serverKey("http", "https://a.example/mcp"));
    expect(serverKey("http", "https://a.example/mcp")).not.toBe(serverKey("http", "https://b.example/mcp"));
  });
  it("counts the set of secret names, not their order", () => {
    expect(serverKey("stdio", "x", ["B", "A"])).toBe(serverKey("stdio", "x", ["A", "B", "A"]));
    expect(serverKey("stdio", "x", ["A"])).not.toBe(serverKey("stdio", "x", ["A", "B"]));
    expect(serverKey("stdio", "x", ["A"])).not.toBe(serverKey("stdio", "x", []));
  });
});

describe("listingChange", () => {
  const tool = (name: string) => ({ name, description: "" });
  it("finds the tools a Test added and keeps the ones that are gone", () => {
    expect(listingChange([tool("query"), tool("explain")], [tool("query"), tool("vacuum")], ["explain"])).toEqual({ added: ["vacuum"], gone: ["explain"] });
  });
  it("says nothing for the first Test, or when the list is the same", () => {
    expect(listingChange([], [tool("query")], [])).toBeUndefined();
    expect(listingChange([tool("query")], [tool("query")], [])).toBeUndefined();
  });
});

describe("commandFields", () => {
  const previous = { transport: { kind: "stdio" as const, command: "postgres-mcp", args: ["--database", "orders-api"], env: { PGSSLMODE: "require" }, secretEnv: [] }, localAiOnly: true as const };
  it("sends the program and its arguments apart and keeps what the form does not show", () => {
    const fields = commandFields({ name: " Postgres ", kind: "stdio", reach: 'postgres-mcp --database "orders api"', secretNames: ["PGPASSWORD"], account: true }, previous);
    expect(fields).toEqual({
      name: "Postgres",
      server: { transport: "stdio", command: "postgres-mcp", args: ["--database", "orders api"], env: { PGSSLMODE: "require" } },
      secretNames: ["PGPASSWORD"],
      account: "read-only",
      localAiOnly: true,
    });
  });
  it("sends a URL as it is and leaves the account out when it is not ticked", () => {
    expect(commandFields({ name: "Logs", kind: "http", reach: " https://mcp.example.com/logs ", secretNames: [], account: false })).toEqual({ name: "Logs", server: { transport: "http", url: "https://mcp.example.com/logs" }, secretNames: [] });
  });
  it("reads the command line back from a record", () => {
    expect(reachOf(previous)).toBe("postgres-mcp --database orders-api");
  });
});

it("keeps Save grey until there is a name and something to reach", () => {
  expect(canSave({ name: "", kind: "stdio", reach: "x" })).toBe(false);
  expect(canSave({ name: "a", kind: "stdio", reach: "  " })).toBe(false);
  expect(canSave({ name: "a", kind: "http", reach: "" })).toBe(false);
  expect(canSave({ name: "a", kind: "http", reach: "https://x" })).toBe(true);
});
