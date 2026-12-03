import { describe, expect, it } from "vitest";
import type { RepoMcpChoice } from "../../../kernel/ports/index.js";
import { type CodexMcpServers, hideSecrets, repoCodexServers, splitRepoServers } from "./mcp-servers.js";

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

/** A listing as `readCodexMcpServers` returns it: each server is `name: [fingerprint, enabled]`, and its definition is `{ command: name }`. */
const listing = (servers: Record<string, readonly [string, boolean]>): CodexMcpServers => ({
  servers: Object.fromEntries(Object.entries(servers).filter(([, [, enabled]]) => enabled).map(([name]) => [name, { command: name }])),
  names: Object.keys(servers),
  enabled: Object.entries(servers).filter(([, [, enabled]]) => enabled).map(([name]) => name),
  fingerprints: Object.fromEntries(Object.entries(servers).map(([name, [fingerprint]]) => [name, fingerprint])),
  secrets: new Set(),
});
const started = (approved: Record<string, string>): RepoMcpChoice => ({ start: true, approved });

describe("repoCodexServers", () => {
  it("takes the names only the repo's listing has, or whose definition differs, and nothing else", () => {
    const user = listing({ sql: ["a", true], logs: ["b", true] });
    const inRepo = listing({ sql: ["a", true], logs: ["b2", true], metrics: ["c", true] });
    expect(repoCodexServers(inRepo, user)).toEqual({ logs: "b2", metrics: "c" });
    expect(repoCodexServers(user, user)).toEqual({});
  });

  it("counts every server as the repo's without the person's own list", () => {
    expect(repoCodexServers(listing({ sql: ["a", true] }), undefined)).toEqual({ sql: "a" });
  });
});

describe("splitRepoServers", () => {
  const user = listing({ sql: ["a", true], logs: ["b", true] });
  const inRepo = listing({ sql: ["a", true], logs: ["b2", true], metrics: ["c", true], idle: ["d", false] });

  it("leaves out each of the repo's enabled servers unless the person started them and approved the definition", () => {
    for (const choice of [undefined, { start: false, approved: { logs: "b2", metrics: "c" } }, started({}), started({ logs: "b", metrics: "other" })]) {
      const split = splitRepoServers(inRepo, user, choice);
      expect(split.skipped).toEqual(["logs", "metrics"]);
      expect(split.enabled).toEqual(["sql"]);
    }
  });

  it("keeps an approved server, and returns the person's own definition for a name the repo changed", () => {
    const split = splitRepoServers(inRepo, user, started({ metrics: "c" }));
    expect(split.skipped).toEqual(["logs"]);
    expect(split.enabled).toEqual(["sql", "metrics"]);
    expect(Object.keys(split.servers)).toEqual(["sql", "logs", "metrics"]);
    // `logs` is the person's own: the user listing's definition, not the repo's.
    expect(split.servers["logs"]).toBe(user.servers["logs"]);
    expect(split.servers["metrics"]).toBe(inRepo.servers["metrics"]);
  });

  it("names nothing for a server the repo disabled, and for no repo server at all", () => {
    expect(splitRepoServers(inRepo, user, undefined).skipped).not.toContain("idle");
    expect(splitRepoServers(user, user, undefined)).toMatchObject({ skipped: [], enabled: ["sql", "logs"] });
  });

  it("takes every enabled server for the repo's when the person's own list is missing", () => {
    const split = splitRepoServers(user, undefined, undefined);
    expect(split.skipped).toEqual(["sql", "logs"]);
    expect(split.enabled).toEqual([]);
    expect(split.servers).toEqual({});
  });
});
