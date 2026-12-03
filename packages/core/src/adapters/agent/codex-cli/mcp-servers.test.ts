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

/** A listing as `readCodexMcpServers` returns it: each server is `name: [fingerprint, enabled]`, and its definition is `{ command: name }`. A fingerprint of `""` is a definition that cannot be fingerprinted. */
const listing = (servers: Record<string, readonly [string, boolean]>): CodexMcpServers => ({
  servers: Object.fromEntries(Object.entries(servers).filter(([, [, enabled]]) => enabled).map(([name]) => [name, { command: name }])),
  names: Object.keys(servers),
  enabled: Object.entries(servers).filter(([, [, enabled]]) => enabled).map(([name]) => name),
  fingerprints: Object.fromEntries(Object.entries(servers).filter(([, [fingerprint]]) => fingerprint !== "").map(([name, [fingerprint]]) => [name, fingerprint])),
  unapprovable: Object.entries(servers).filter(([, [fingerprint]]) => fingerprint === "").map(([name]) => name),
  dropped: 0,
  secrets: new Set(),
});
const started = (approved: Record<string, string>): RepoMcpChoice => ({ start: true, approved });

describe("repoCodexServers", () => {
  it("takes the names only the repo's listing has, or whose definition differs, and nothing else", () => {
    const user = listing({ sql: ["a", true], logs: ["b", true] });
    const inRepo = listing({ sql: ["a", true], logs: ["b2", true], metrics: ["c", true] });
    expect(repoCodexServers(inRepo, user, true)).toEqual({ logs: "b2", metrics: "c" });
    expect(repoCodexServers(user, user, true)).toEqual({});
  });

  it("counts every server as the repo's without the person's own list", () => {
    expect(repoCodexServers(listing({ sql: ["a", true] }), undefined, true)).toEqual({ sql: "a" });
  });

  it("offers no server whose definition has no fingerprint, because nothing can approve it", () => {
    expect(repoCodexServers(listing({ sql: ["a", true], hidden: ["", true] }), listing({ sql: ["a", true] }), true)).toEqual({});
    expect(repoCodexServers(listing({ hidden: ["", true], other: ["o", true] }), undefined, true)).toEqual({ other: "o" });
  });
});

describe("splitRepoServers", () => {
  const user = listing({ sql: ["a", true], logs: ["b", true] });
  const inRepo = listing({ sql: ["a", true], logs: ["b2", true], metrics: ["c", true], idle: ["d", false] });

  it("leaves out each of the repo's enabled servers unless the person started them and approved the definition", () => {
    for (const choice of [undefined, { start: false, approved: { logs: "b2", metrics: "c" } }, started({}), started({ logs: "b", metrics: "other" })]) {
      const split = splitRepoServers(inRepo, user, choice, true);
      expect(split.skipped.map((server) => server.name)).toEqual(["logs", "metrics"]);
      expect(split.enabled).toEqual(["sql"]);
    }
  });

  it("says why each server is left out: off, never approved, changed since, or no fingerprint", () => {
    const reasons = (choice: RepoMcpChoice | undefined, from = inRepo) => splitRepoServers(from, user, choice, true).skipped;
    expect(reasons(undefined)).toEqual([
      { name: "logs", reason: "off" },
      { name: "metrics", reason: "off" },
    ]);
    expect(reasons({ start: false, approved: { logs: "b2", metrics: "c" } })).toEqual([
      { name: "logs", reason: "off" },
      { name: "metrics", reason: "off" },
    ]);
    expect(reasons(started({}))).toEqual([
      { name: "logs", reason: "not_approved" },
      { name: "metrics", reason: "not_approved" },
    ]);
    expect(reasons(started({ logs: "b", metrics: "c" }))).toEqual([{ name: "logs", reason: "changed" }]);
    // No fingerprint: the reason is the same with the switch off and on.
    const hidden = listing({ sql: ["a", true], helper: ["", true] });
    for (const choice of [undefined, started({ helper: "" })]) expect(splitRepoServers(hidden, user, choice, true).skipped).toEqual([{ name: "helper", reason: "unchecked" }]);
  });

  it("keeps an approved server, and returns the person's own definition for a name the repo changed", () => {
    const split = splitRepoServers(inRepo, user, started({ metrics: "c" }), true);
    expect(split.skipped.map((server) => server.name)).toEqual(["logs"]);
    expect(split.enabled).toEqual(["sql", "metrics"]);
    expect(Object.keys(split.servers)).toEqual(["sql", "logs", "metrics"]);
    // `logs` is the person's own: the user listing's definition, not the repo's.
    expect(split.servers["logs"]).toBe(user.servers["logs"]);
    expect(split.servers["metrics"]).toBe(inRepo.servers["metrics"]);
  });

  it("names nothing for a server the repo disabled, and for no repo server at all", () => {
    expect(splitRepoServers(inRepo, user, undefined, true).skipped).not.toContain("idle");
    expect(splitRepoServers(user, user, undefined, true)).toMatchObject({ skipped: [], enabled: ["sql", "logs"] });
  });

  it("takes every enabled server for the repo's when the person's own list is missing", () => {
    const split = splitRepoServers(user, undefined, undefined, true);
    expect(split.skipped).toEqual([
      { name: "sql", reason: "off" },
      { name: "logs", reason: "off" },
    ]);
    expect(split.enabled).toEqual([]);
    expect(split.servers).toEqual({});
  });

  it("never approves a server whose definition has no fingerprint, and takes it for the repo's only when the repo has a config file", () => {
    const hidden = listing({ sql: ["a", true], helper: ["", true] });
    const own = listing({ sql: ["a", true], helper: ["", true] });
    // The same hidden definition in both listings: it may be the repo's under the person's name, so with a repo file it is left out, whatever the approval says.
    const withFile = splitRepoServers(hidden, own, started({ helper: "", sql: "a" }), true);
    expect(withFile.skipped).toEqual([{ name: "helper", reason: "unchecked" }]);
    expect(withFile.enabled).toEqual(["sql"]);
    // No repo file: the repo cannot have defined it, so it is the person's own.
    expect(splitRepoServers(hidden, own, undefined, false)).toMatchObject({ skipped: [], enabled: ["sql", "helper"] });
  });

  it("takes a server named `__proto__` for the repo's when the person's list does not have it, also when that list is a plain object", () => {
    const inRepoProto = listing({ ["__proto__"]: ["x", true] });
    expect(Object.hasOwn(inRepoProto.fingerprints, "__proto__")).toBe(true);
    for (const user of [listing({}), { ...listing({}), fingerprints: {} }]) {
      expect(splitRepoServers(inRepoProto, user, undefined, true).skipped).toEqual([{ name: "__proto__", reason: "off" }]);
      expect(Object.keys(repoCodexServers(inRepoProto, user, true))).toEqual(["__proto__"]);
    }
  });
});
