import type { AiCliAdapter } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { nextRepoMcp, readRepoMcp, repoMcpAnswer, type RepoMcpFound } from "./repo-mcp.js";

const found: RepoMcpFound = { files: [".mcp.json"], servers: { sql: "a".repeat(64), logs: "b".repeat(64) } };

describe("nextRepoMcp", () => {
  it("changes nothing without a start or approve field, so a form that is saved for other settings never approves", () => {
    expect(nextRepoMcp(undefined, found, {})).toBeUndefined();
    expect(nextRepoMcp({ start: true, approved: { sql: "old" } }, found, {})).toBeUndefined();
  });

  it("approves what the repo defines now when the switch goes from off to on, and keeps what was approved when it is on already", () => {
    expect(nextRepoMcp(undefined, found, { start: true })).toEqual({ start: true, approved: found.servers });
    expect(nextRepoMcp({ start: false, approved: {} }, found, { start: true })).toEqual({ start: true, approved: found.servers });
    const kept = { start: true, approved: { sql: "c".repeat(64) } };
    expect(nextRepoMcp(kept, found, { start: true })).toEqual(kept);
  });

  it("forgets the approvals when the switch goes off", () => {
    expect(nextRepoMcp({ start: true, approved: { sql: "x" } }, found, { start: false })).toEqual({ start: false, approved: {} });
  });

  it("approves the named servers the repo still defines, with the definition read now, and only while the switch is on", () => {
    const current = { start: true, approved: { sql: "c".repeat(64) } };
    expect(nextRepoMcp(current, found, { approve: ["logs", "gone"] })).toEqual({ start: true, approved: { sql: "c".repeat(64), logs: found.servers["logs"] } });
    expect(nextRepoMcp(current, found, { approve: ["sql"] })).toEqual({ start: true, approved: { sql: found.servers["sql"] } });
    expect(nextRepoMcp(undefined, found, { approve: ["sql"] })).toBe("not_started");
    expect(nextRepoMcp({ start: false, approved: {} }, found, { start: false, approve: ["sql"] })).toBe("not_started");
    // Turned on and approved in one command: the whole set is approved, then the names add nothing new.
    expect(nextRepoMcp(undefined, found, { start: true, approve: ["sql"] })).toEqual({ start: true, approved: found.servers });
  });
});

describe("repoMcpAnswer", () => {
  it("lists the names, and names the new or changed ones only while the switch is on", () => {
    const approved = { sql: found.servers["sql"]!, logs: "d".repeat(64) };
    expect(repoMcpAnswer(found, { start: true, approved })).toEqual({ names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: true, changed: ["logs"] });
    expect(repoMcpAnswer({ ...found, servers: { ...found.servers, metrics: "e".repeat(64) } }, { start: true, approved: found.servers }).changed).toEqual(["metrics"]);
    expect(repoMcpAnswer(found, { start: false, approved })).toMatchObject({ start: false, changed: [] });
    expect(repoMcpAnswer(found, undefined)).toMatchObject({ start: false, changed: [] });
  });

  it("cuts the names at 20 and counts the rest", () => {
    const servers = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`s${i}`, "a".repeat(64)]));
    const answer = repoMcpAnswer({ files: [".mcp.json"], servers }, { start: true, approved: {} });
    expect(answer.names).toHaveLength(20);
    expect(answer.more).toBe(3);
    expect(answer.changed).toHaveLength(20);
  });
});

describe("readRepoMcp", () => {
  const adapter = (file: ".mcp.json" | ".codex/config.toml" | undefined, servers: Record<string, string>): AiCliAdapter =>
    ({ kind: "ai-cli", id: "claude-code", ...(file !== undefined && { repoMcpServers: async () => ({ file, servers }) }) }) as unknown as AiCliAdapter;
  const read = (adapters: AiCliAdapter[]) => readRepoMcp({ adapters, runner: {} as never, env: () => ({}) }, "/work/orders-api", new AbortController().signal);

  it("merges what each adapter finds, in the order of the files, and skips an adapter that reads no file", async () => {
    const result = await read([adapter(".codex/config.toml", { metrics: "c".repeat(64) }), adapter(undefined, {}), adapter(".mcp.json", { sql: "a".repeat(64) })]);
    expect(result).toEqual({ files: [".mcp.json", ".codex/config.toml"], servers: { metrics: "c".repeat(64), sql: "a".repeat(64) } });
  });

  it("keeps the first fingerprint of a name that two files define differently, so the other CLI sees it as changed", async () => {
    const result = await read([adapter(".mcp.json", { sql: "a".repeat(64) }), adapter(".codex/config.toml", { sql: "b".repeat(64) })]);
    expect(result.servers).toEqual({ sql: "a".repeat(64) });
  });

  it("keeps a server named `__proto__` like any other, so it can be shown and approved", async () => {
    const listed = Object.assign(Object.create(null) as Record<string, string>, { ["__proto__"]: "a".repeat(64) });
    const result = await read([adapter(".codex/config.toml", listed)]);
    expect(Object.keys(result.servers)).toEqual(["__proto__"]);
    expect(result.servers["__proto__"]).toBe("a".repeat(64));
    expect(Object.keys((nextRepoMcp(undefined, result, { start: true }) as { approved: object }).approved)).toEqual(["__proto__"]);
  });

  it("finds nothing for no adapter", async () => {
    expect(await read([])).toEqual({ files: [], servers: {} });
  });
});
