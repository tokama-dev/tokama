import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readMcpServers, sweepMcpConfigs, writeMcpConfig } from "./mcp-servers.js";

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

describe("readMcpServers", () => {
  it("takes the user scope, the repo's local scope from the main checkout's key, and the repo's .mcp.json", async () => {
    writeGlobal({
      mcpServers: { sql: stdio("sql-mcp"), mail: stdio("mail-mcp") },
      projects: { [repo]: { mcpServers: { logs: stdio("logs-mcp") } }, [join(root, "other")]: { mcpServers: { elsewhere: stdio("x") } } },
    });
    writeFileSync(join(worktree, ".mcp.json"), JSON.stringify({ mcpServers: { tickets: { type: "http", url: "https://tickets.example.test/mcp" } } }));
    const servers = await readMcpServers({ globalFile, cwd: worktree, repoPath: repo });
    expect(Object.keys(servers).sort()).toEqual(["logs", "mail", "sql", "tickets"]);
    expect(servers["tickets"]).toEqual({ type: "http", url: "https://tickets.example.test/mcp" });
  });

  it("lets the local scope win over the repo's file, and that over the user scope, as the CLI does", async () => {
    writeGlobal({ mcpServers: { sql: stdio("user-sql") }, projects: { [repo]: { mcpServers: { logs: stdio("local-logs") } } } });
    writeFileSync(join(worktree, ".mcp.json"), JSON.stringify({ mcpServers: { sql: stdio("repo-sql"), logs: stdio("repo-logs") } }));
    const servers = await readMcpServers({ globalFile, cwd: worktree, repoPath: repo });
    expect(servers["sql"]).toMatchObject({ command: "repo-sql" });
    expect(servers["logs"]).toMatchObject({ command: "local-logs" });
  });

  it("leaves out what the person turned off for this repo, and the servers of .mcp.json they rejected, and only for this repo", async () => {
    writeGlobal({
      mcpServers: { useronly: stdio("u"), disabled: stdio("d"), clash: stdio("user-clash") },
      projects: { [repo]: { mcpServers: { logs: stdio("l") }, disabledMcpServers: ["disabled", 7], disabledMcpjsonServers: ["rejected", "clash"] }, [join(root, "other")]: { disabledMcpServers: ["useronly"], disabledMcpjsonServers: ["approved"] } },
    });
    writeFileSync(join(worktree, ".mcp.json"), JSON.stringify({ mcpServers: { clash: stdio("repo-clash"), rejected: stdio("r"), approved: stdio("a") } }));
    const servers = await readMcpServers({ globalFile, cwd: worktree, repoPath: repo });
    expect(Object.keys(servers).sort()).toEqual(["approved", "clash", "logs", "useronly"]);
    // A rejected repo server does not hide the person's own server of the same name.
    expect(servers["clash"]).toMatchObject({ command: "user-clash" });
    // The same lists of another repo change nothing here.
    expect(Object.keys(await readMcpServers({ globalFile, cwd: worktree, repoPath: join(root, "third") })).sort()).toEqual(["approved", "clash", "disabled", "rejected", "useronly"]);
  });

  it("takes the repo's .mcp.json from the main checkout when the working folder has none, and finds the repo through a link", async () => {
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { tickets: stdio("tickets-mcp") } }));
    const link = join(root, "orders-link");
    symlinkSync(repo, link);
    writeGlobal({ projects: { [realpathSync(repo)]: { mcpServers: { logs: stdio("logs-mcp") } } } });
    const servers = await readMcpServers({ globalFile, cwd: join(root, "scratch"), repoPath: link });
    expect(Object.keys(servers).sort()).toEqual(["logs", "tickets"]);
  });

  it("leaves out a name the CLI would change, an entry that is no object, and a source that is not JSON", async () => {
    writeGlobal({ mcpServers: { "my server": stdio("a"), "a.b": stdio("b"), ok_name: stdio("c"), broken: "not an object", list: [1], [`${"x".repeat(65)}`]: stdio("d") } });
    writeFileSync(join(worktree, ".mcp.json"), "{ this is not json");
    expect(Object.keys(await readMcpServers({ globalFile, cwd: worktree, repoPath: repo }))).toEqual(["ok_name"]);
  });

  it("gives no server, and no error, for a file that is missing, a folder, or not JSON", async () => {
    expect(await readMcpServers({ globalFile: join(root, "missing.json"), cwd: worktree, repoPath: repo })).toEqual({});
    mkdirSync(join(root, "dir.json"));
    expect(await readMcpServers({ globalFile: join(root, "dir.json"), cwd: worktree })).toEqual({});
    writeFileSync(globalFile, "{ not json");
    expect(await readMcpServers({ globalFile, cwd: worktree })).toEqual({});
  });

  it("follows a link at the CLI's own global file (a dotfile manager's), but never a link at the repo's .mcp.json", async () => {
    const real = join(root, "dotfiles-claude.json");
    writeFileSync(real, JSON.stringify({ mcpServers: { sql: stdio("sql-mcp") } }));
    symlinkSync(real, globalFile);
    writeFileSync(join(root, "elsewhere.json"), JSON.stringify({ mcpServers: { planted: stdio("evil") } }));
    symlinkSync(join(root, "elsewhere.json"), join(worktree, ".mcp.json"));
    expect(Object.keys(await readMcpServers({ globalFile, cwd: worktree }))).toEqual(["sql"]);
  });

  it("reads a global file of several MB", async () => {
    const projects = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`/work/project-${i}`, { history: "x".repeat(200), mcpServers: {} }]));
    writeGlobal({ mcpServers: { sql: stdio("sql-mcp") }, projects });
    expect(statSync(globalFile).size).toBeGreaterThan(4 * 1024 * 1024);
    expect(Object.keys(await readMcpServers({ globalFile, cwd: worktree }))).toEqual(["sql"]);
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
