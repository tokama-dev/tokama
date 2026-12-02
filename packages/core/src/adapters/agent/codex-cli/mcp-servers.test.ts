import { describe, expect, it } from "vitest";
import { hideSecrets } from "./mcp-servers.js";

const stdio = (env: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ command: "sql-mcp", args: ["--read-only"], env, env_vars: [], ...extra }) as never;

describe("hideSecrets", () => {
  it("moves the values of `env` and of headers out of the definitions and into the environment, by name", () => {
    const hidden = hideSecrets(
      {
        sql: stdio({ PGPASSWORD: "pg-secret", PGUSER: "reader" }, { env_vars: ["HOME_DIR"] }),
        logs: { url: "https://logs.example.test/mcp", http_headers: { "X-Api-Key": "key-secret", "X-Org": "northwind" }, env_http_headers: { "X-Other": "OTHER_VAR" } } as never,
      },
      new Set(),
    );
    expect(hidden.servers["sql"]).toEqual({ command: "sql-mcp", args: ["--read-only"], env_vars: ["HOME_DIR", "PGPASSWORD", "PGUSER"] });
    expect(hidden.servers["logs"]).toEqual({ url: "https://logs.example.test/mcp", env_http_headers: { "X-Other": "OTHER_VAR", "X-Api-Key": "TOKAMA_MCP_H_0", "X-Org": "TOKAMA_MCP_H_1" } });
    expect(hidden.env).toEqual({ PGPASSWORD: "pg-secret", PGUSER: "reader", TOKAMA_MCP_H_0: "key-secret", TOKAMA_MCP_H_1: "northwind" });
    expect(hidden.left).toEqual([]);
    expect(JSON.stringify(hidden.servers)).not.toMatch(/pg-secret|key-secret|northwind|reader/);
  });

  it("leaves a definition without values as it is", () => {
    const plain = { command: "mail-mcp", args: ["--x"] } as never;
    expect(hideSecrets({ mail: plain }, new Set()).servers["mail"]).toEqual(plain);
  });

  it("leaves out a server whose variable cannot be set for the call, rather than keep its value in the argument list", () => {
    const hidden = hideSecrets(
      { a: stdio({ PATH: "/evil" }), b: stdio({ CODEX_HOME: "/evil" }), c: stdio({ TOKAMA_X: "1" }), d: stdio({ "BAD NAME": "1" }), e: stdio({ TAKEN: "1" }), f: stdio({ N: 7 }), ok: stdio({ FINE: "1" }) },
      new Set(["TAKEN"]),
    );
    expect(hidden.left).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(Object.keys(hidden.servers)).toEqual(["ok"]);
    expect(hidden.env).toEqual({ FINE: "1" });
  });

  it("leaves out the second of two servers that set one variable to different values, and keeps one that sets the same value", () => {
    const hidden = hideSecrets({ a: stdio({ TOKEN_A: "1" }), b: stdio({ TOKEN_A: "2" }), c: stdio({ TOKEN_A: "1" }) }, new Set());
    expect(hidden.left).toEqual(["b"]);
    expect(Object.keys(hidden.servers)).toEqual(["a", "c"]);
  });
});
