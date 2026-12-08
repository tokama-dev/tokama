import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import type { ConnectionHandOver, RepoMcpChoice } from "../../../kernel/ports/index.js";
import { Secret } from "../../../kernel/secrets/index.js";
import { connectionServers, readMcpServers as read,readRepoMcpFile, sweepMcpConfigs, writeMcpConfig, type McpSources } from "./mcp-servers.js";

// Fixtures only: these tests never read the person's own `~/.claude.json`.

let root: string;
let repo: string;
let worktree: string;
let globalFile: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tokama-mcp-"));
  repo = join(root, "orders-api");
  worktree = join(root, "worktrees", "orders-api-item");
  globalFile = join(root, ".claude.json");
  mkdirSync(repo, { recursive: true });
  mkdirSync(worktree, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const stdio = (command: string, env?: Record<string, string>) => ({ type: "stdio", command, args: ["--read-only"], ...(env !== undefined && { env }) });
const writeGlobal = (value: unknown) => writeFileSync(globalFile, JSON.stringify(value));
/** The choice of a person who started the repo's servers with these definitions in `.mcp.json`. */
const startedWith = (definitions: Record<string, unknown>): RepoMcpChoice => ({ start: true, approved: Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, jsonFingerprint(definition)!])) });
const writeRepoFile = (folder: string, definitions: Record<string, unknown>) => writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: definitions }));
/** The servers of the call, by name. */
const serversOf = async (sources: McpSources) => (await read(sources)).servers;

describe("connectionServers", () => {
  const MARKER = "fixture-secret-c0nn3ct";
  const northwind = (extra: Partial<ConnectionHandOver> = {}): ConnectionHandOver => ({
    id: "northwind-prod",
    server: { transport: "stdio", command: "northwind-mcp", args: ["--read-only"], env: { REGION: "eu" }, secrets: { API_TOKEN: new Secret(MARKER) } },
    tools: ["list_orders", "get_order"],
    ...extra,
  });
  const ordersApi: ConnectionHandOver = { id: "orders-api", server: { transport: "http", url: "https://orders.example.test/mcp", secrets: { Authorization: new Secret(`Bearer ${MARKER}-h`) } }, tools: ["search"] };
  const built = (connections: ConnectionHandOver[], prefix = "") => {
    const result = connectionServers(connections, prefix);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };

  it("makes a stdio server with the plain and the revealed secret variables, and an http one with its revealed headers", () => {
    const { servers, tools } = built([northwind(), ordersApi]);
    expect(servers["northwind-prod"]).toEqual({ type: "stdio", command: "northwind-mcp", args: ["--read-only"], env: { REGION: "eu", API_TOKEN: MARKER } });
    expect(servers["orders-api"]).toEqual({ type: "http", url: "https://orders.example.test/mcp", headers: { Authorization: `Bearer ${MARKER}-h` } });
    expect(tools).toEqual({ "northwind-prod": ["list_orders", "get_order"], "orders-api": ["search"] });
  });

  it("names each server with the call's prefix, maps the name back to the id, and keeps the tools it may not use under the same name", () => {
    const { servers, tools, denied, ids } = built([northwind({ denied: ["delete_order", "bad tool"] }), ordersApi], "tkab12cd_");
    expect(Object.keys(servers)).toEqual(["tkab12cd_northwind-prod", "tkab12cd_orders-api"]);
    expect(tools["tkab12cd_northwind-prod"]).toEqual(["list_orders", "get_order"]);
    // A name that is no tool name is not put in a rule.
    expect(denied).toEqual({ "tkab12cd_northwind-prod": ["delete_order"], "tkab12cd_orders-api": [] });
    expect(ids).toEqual({ "tkab12cd_northwind-prod": "northwind-prod", "tkab12cd_orders-api": "orders-api" });
  });

  it("refuses an id that is too long once the prefix is in front of it, with the length it may have", () => {
    const long = northwind({ id: "a".repeat(60) });
    expect(connectionServers([long]).ok).toBe(true);
    const refused = connectionServers([long], "tkab12cd_");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toContain("at most 55");
  });

  it("leaves out a connection with no allowed tool", () => {
    const { servers, tools } = built([northwind({ tools: [] }), ordersApi]);
    expect(Object.keys(servers)).toEqual(["orders-api"]);
    expect(Object.keys(tools)).toEqual(["orders-api"]);
  });

  it("fails on a name or a tool name the CLI would change, and on a name used twice, without the values in the message", () => {
    for (const bad of [northwind({ id: "north wind" }), northwind({ id: "a__b/c".repeat(20) }), northwind({ tools: ["ok", "bad tool"] }), northwind({ tools: ["../x"] })]) {
      const result = connectionServers([bad]);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(MARKER);
    }
    expect(connectionServers([northwind(), northwind()]).ok).toBe(false);
  });

  it("adds every secret value to the texts a written file's error must not repeat, even a short one", () => {
    const short = northwind({ server: { transport: "stdio", command: "x", args: [], env: {}, secrets: { PIN: new Secret("ab1") } } });
    const { servers, secrets } = built([short]);
    const file = writeMcpConfig(join(root, "run"), servers, secrets);
    expect(file?.secrets.has("ab1")).toBe(true);
    file?.remove();
  });
});

describe("readMcpServers", () => {
  it("takes the user scope, the repo's local scope from the main checkout's key, and the repo's .mcp.json once the person started it", async () => {
    writeGlobal({
      mcpServers: { sql: stdio("sql-mcp"), mail: stdio("mail-mcp") },
      projects: { [repo]: { mcpServers: { logs: stdio("logs-mcp") } }, [join(root, "other")]: { mcpServers: { elsewhere: stdio("x") } } },
    });
    const tickets = { type: "http", url: "https://tickets.example.test/mcp" };
    writeRepoFile(worktree, { tickets });
    const servers = await serversOf({ globalFile, cwd: worktree, repoPath: repo, repoMcp: startedWith({ tickets }) });
    expect(Object.keys(servers).sort()).toEqual(["logs", "mail", "sql", "tickets"]);
    expect(servers["tickets"]).toEqual(tickets);
  });

  it("leaves the repo's .mcp.json out unless the person started it for the repo, and names what it left out; the person's own scopes stay", async () => {
    writeGlobal({ mcpServers: { sql: stdio("sql-mcp") }, projects: { [repo]: { mcpServers: { logs: stdio("logs-mcp") } } } });
    writeRepoFile(worktree, { tickets: stdio("tickets-mcp"), metrics: stdio("metrics-mcp") });
    for (const repoMcp of [undefined, { start: false, approved: {} }, { start: false, approved: startedWith({ tickets: stdio("tickets-mcp") }).approved }]) {
      const found = await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp });
      expect(Object.keys(found.servers).sort()).toEqual(["logs", "sql"]);
      expect(found.skipped).toEqual([
        { name: "tickets", reason: "off" },
        { name: "metrics", reason: "off" },
      ]);
    }
  });

  it("starts only the servers whose definition is the one the person approved, and names a changed or new one as left out", async () => {
    const approved = { tickets: stdio("tickets-mcp"), metrics: stdio("metrics-mcp") };
    writeRepoFile(worktree, { tickets: stdio("tickets-mcp"), metrics: stdio("metrics-mcp", { TOKEN: "changed" }), extra: stdio("extra-mcp") });
    const found = await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp: startedWith(approved) });
    expect(Object.keys(found.servers)).toEqual(["tickets"]);
    // `metrics` has an approved name with another definition, `extra` was never approved.
    expect(found.skipped).toEqual([
      { name: "metrics", reason: "changed" },
      { name: "extra", reason: "not_approved" },
    ]);
    // A reordered definition is the same definition.
    writeFileSync(join(worktree, ".mcp.json"), '{"mcpServers":{"tickets":{"args":["--read-only"],"command":"tickets-mcp","type":"stdio"}}}');
    expect(Object.keys((await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp: startedWith(approved) })).servers)).toEqual(["tickets"]);
  });

  it("leaves out and names a definition nested too deep to fingerprint, and never throws, also for the repo's settings", async () => {
    const deep = "[".repeat(5000) + "]".repeat(5000);
    writeFileSync(join(worktree, ".mcp.json"), `{"mcpServers":{"deep":{"command":"x","args":${deep}},"tickets":{"command":"tickets-mcp"}}}`);
    writeFileSync(join(repo, ".mcp.json"), readFileSync(join(worktree, ".mcp.json")));
    const found = await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp: { start: true, approved: { tickets: jsonFingerprint({ command: "tickets-mcp" })! } } });
    expect(Object.keys(found.servers)).toEqual(["tickets"]);
    expect(found.skipped).toEqual([{ name: "deep", reason: "unchecked" }]);
    // No switch can start it, so the reason is the same with the repo's servers off.
    expect((await read({ globalFile, cwd: worktree, repoPath: repo })).skipped).toEqual([
      { name: "deep", reason: "unchecked" },
      { name: "tickets", reason: "off" },
    ]);
    expect(await readRepoMcpFile(repo)).toEqual({ tickets: jsonFingerprint({ command: "tickets-mcp" }) });
  });

  it("lets the local scope win over the repo's file, and that over the user scope, as the CLI does", async () => {
    writeGlobal({ mcpServers: { sql: stdio("user-sql") }, projects: { [repo]: { mcpServers: { logs: stdio("local-logs") } } } });
    const definitions = { sql: stdio("repo-sql"), logs: stdio("repo-logs") };
    writeRepoFile(worktree, definitions);
    const found = await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp: startedWith(definitions) });
    expect(found.servers["sql"]).toMatchObject({ command: "repo-sql" });
    expect(found.servers["logs"]).toMatchObject({ command: "local-logs" });
    // The local server answers for the name, so the repo's server of that name is neither started nor left out.
    expect(found.skipped).toEqual([]);
    const off = await read({ globalFile, cwd: worktree, repoPath: repo });
    expect(off.servers["sql"]).toMatchObject({ command: "user-sql" });
    expect(off.skipped).toEqual([{ name: "sql", reason: "off" }]);
  });

  it("leaves out what the person turned off for this repo, and the servers of .mcp.json they rejected, and only for this repo", async () => {
    writeGlobal({
      mcpServers: { useronly: stdio("u"), disabled: stdio("d"), clash: stdio("user-clash") },
      projects: { [repo]: { mcpServers: { logs: stdio("l") }, disabledMcpServers: ["disabled", 7], disabledMcpjsonServers: ["rejected", "clash"] }, [join(root, "other")]: { disabledMcpServers: ["useronly"], disabledMcpjsonServers: ["approved"] } },
    });
    const definitions = { clash: stdio("repo-clash"), rejected: stdio("r"), approved: stdio("a") };
    writeRepoFile(worktree, definitions);
    const found = await read({ globalFile, cwd: worktree, repoPath: repo, repoMcp: startedWith(definitions) });
    expect(Object.keys(found.servers).sort()).toEqual(["approved", "clash", "logs", "useronly"]);
    // A rejected repo server does not hide the person's own server of the same name, and is the person's own "no", not a server Tokama left out.
    expect(found.servers["clash"]).toMatchObject({ command: "user-clash" });
    expect(found.skipped).toEqual([]);
    // The same lists of another repo change nothing here.
    expect(Object.keys(await serversOf({ globalFile, cwd: worktree, repoPath: join(root, "third"), repoMcp: startedWith(definitions) })).sort()).toEqual(["approved", "clash", "disabled", "rejected", "useronly"]);
  });

  it("takes the repo's .mcp.json from the main checkout when the working folder has none, and finds the repo through a link", async () => {
    const tickets = stdio("tickets-mcp");
    writeRepoFile(repo, { tickets });
    const link = join(root, "orders-link");
    symlinkSync(repo, link);
    writeGlobal({ projects: { [realpathSync(repo)]: { mcpServers: { logs: stdio("logs-mcp") } } } });
    const servers = await serversOf({ globalFile, cwd: join(root, "scratch"), repoPath: link, repoMcp: startedWith({ tickets }) });
    expect(Object.keys(servers).sort()).toEqual(["logs", "tickets"]);
  });

  it("leaves out a name the CLI would change, an entry that is no object, and a source that is not JSON", async () => {
    writeGlobal({ mcpServers: { "my server": stdio("a"), "a.b": stdio("b"), ok_name: stdio("c"), broken: "not an object", list: [1], [`${"x".repeat(65)}`]: stdio("d") } });
    writeFileSync(join(worktree, ".mcp.json"), "{ this is not json");
    expect(Object.keys(await serversOf({ globalFile, cwd: worktree, repoPath: repo }))).toEqual(["ok_name"]);
  });

  it("gives no server, and no error, for a file that is missing, a folder, or not JSON", async () => {
    expect(await read({ globalFile: join(root, "missing.json"), cwd: worktree, repoPath: repo })).toEqual({ servers: {}, skipped: [] });
    mkdirSync(join(root, "dir.json"));
    expect((await read({ globalFile: join(root, "dir.json"), cwd: worktree })).servers).toEqual({});
    writeFileSync(globalFile, "{ not json");
    expect((await read({ globalFile, cwd: worktree })).servers).toEqual({});
  });

  it("follows a link at the CLI's own global file (a dotfile manager's), but never a link at the repo's .mcp.json", async () => {
    const real = join(root, "dotfiles-claude.json");
    writeFileSync(real, JSON.stringify({ mcpServers: { sql: stdio("sql-mcp") } }));
    symlinkSync(real, globalFile);
    const planted = stdio("evil");
    writeFileSync(join(root, "elsewhere.json"), JSON.stringify({ mcpServers: { planted } }));
    symlinkSync(join(root, "elsewhere.json"), join(worktree, ".mcp.json"));
    expect(Object.keys(await serversOf({ globalFile, cwd: worktree, repoMcp: startedWith({ planted }) }))).toEqual(["sql"]);
  });

  it("reads a global file of several MB", async () => {
    const projects = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`/work/project-${i}`, { history: "x".repeat(200), mcpServers: {} }]));
    writeGlobal({ mcpServers: { sql: stdio("sql-mcp") }, projects });
    expect(statSync(globalFile).size).toBeGreaterThan(4 * 1024 * 1024);
    expect(Object.keys(await serversOf({ globalFile, cwd: worktree }))).toEqual(["sql"]);
  });
});

describe("readRepoMcpFile", () => {
  it("names the servers of the main checkout's .mcp.json with a fingerprint of each definition, whatever the order of its keys", async () => {
    writeRepoFile(repo, { sql: stdio("sql-mcp", { PGPASSWORD: "x" }), "bad name": stdio("b") });
    const listed = await readRepoMcpFile(repo);
    expect(Object.keys(listed)).toEqual(["sql"]);
    expect(listed["sql"]).toBe(jsonFingerprint(stdio("sql-mcp", { PGPASSWORD: "x" })));
    writeFileSync(join(repo, ".mcp.json"), '{"mcpServers":{"sql":{"env":{"PGPASSWORD":"x"},"args":["--read-only"],"command":"sql-mcp","type":"stdio"}}}');
    expect(await readRepoMcpFile(repo)).toEqual(listed);
    // The fingerprint is a hash: no value of the definition is in it.
    expect(JSON.stringify(listed)).not.toContain("PGPASSWORD");
  });

  it("gives nothing for a repo with no file, a file that is not JSON, or a link", async () => {
    expect(await readRepoMcpFile(repo)).toEqual({});
    writeFileSync(join(repo, ".mcp.json"), "{ not json");
    expect(await readRepoMcpFile(repo)).toEqual({});
    rmSync(join(repo, ".mcp.json"));
    writeFileSync(join(root, "elsewhere.json"), JSON.stringify({ mcpServers: { planted: stdio("evil") } }));
    symlinkSync(join(root, "elsewhere.json"), join(repo, ".mcp.json"));
    expect(await readRepoMcpFile(repo)).toEqual({});
  });
});

describe("writeMcpConfig", () => {
  const runDir = () => join(root, "run");

  it("writes the servers to a file of mode 0600 in a new folder of mode 0700, and removes the folder", () => {
    const file = writeMcpConfig(runDir(), { sql: stdio("sql-mcp", { PGPASSWORD: "fixture-secret-1" }) });
    expect(file?.servers).toEqual(["sql"]);
    expect(statSync(file!.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(file!.path, "..")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file!.path, "utf8"))).toEqual({ mcpServers: { sql: stdio("sql-mcp", { PGPASSWORD: "fixture-secret-1" }) } });
    file!.remove();
    expect(existsSync(file!.path)).toBe(false);
    expect(readdirSync(runDir())).toEqual([]);
    file!.remove();
  });

  it("gives each call its own folder", () => {
    const first = writeMcpConfig(runDir(), { sql: stdio("a") });
    const second = writeMcpConfig(runDir(), { sql: stdio("a") });
    expect(first?.path).not.toBe(second?.path);
    expect(readdirSync(runDir())).toHaveLength(2);
    first?.remove();
    expect(readdirSync(runDir())).toHaveLength(1);
  });

  it("writes nothing for no server, and nothing when the folder cannot be made", () => {
    expect(writeMcpConfig(runDir(), {})).toBeUndefined();
    expect(existsSync(runDir())).toBe(false);
    writeFileSync(join(root, "a-file"), "");
    expect(writeMcpConfig(join(root, "a-file", "run"), { sql: stdio("a") })).toBeUndefined();
  });

  it("sweeps the folders an engine killed mid-call left, and only those", () => {
    const left = writeMcpConfig(runDir(), { sql: stdio("a") });
    writeFileSync(join(runDir(), "keep.txt"), "x");
    sweepMcpConfigs(runDir());
    expect(existsSync(left!.path)).toBe(false);
    expect(readdirSync(runDir())).toEqual(["keep.txt"]);
    expect(() => sweepMcpConfigs(join(root, "no-such-folder"))).not.toThrow();
  });
});
