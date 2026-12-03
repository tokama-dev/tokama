// The repo commands over the engine API: suggest_repo, add_repo and remove_repo edit repos.yaml in
// Tokama's home, the setup query follows, and a setup_changed event tells every client.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ClientEvent, connect, type EngineClient } from "@tokama/client";
import type { AiCliAdapter } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine } from "./engine.js";
import { tempEngineDir, testApprover, waitFor } from "./testing/helpers.js";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function setUp(options: { sample?: boolean; home?: boolean; repoMcpAdapters?: AiCliAdapter[] } = {}) {
  const dir = tempEngineDir(cleanups);
  const root = realpathSync(dirname(dir));
  const home = join(root, "tokama");
  // The AI CLIs a test gives; the default reads none, so no test starts a real `codex` or reads the person's own setup.
  const started = await startEngine({ dir, sample: options.sample ?? true, approver: testApprover.publicKey, repoMcpAdapters: options.repoMcpAdapters ?? [], ...(options.home === false ? {} : { home }) });
  if (!started.ok) throw new Error(started.error.message);
  cleanups.push(() => started.value.close());
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  cleanups.push(() => connected.value.close());
  return { root, home, client: connected.value };
}

function collect(client: EngineClient): ClientEvent[] {
  const events: ClientEvent[] = [];
  void (async () => {
    for await (const event of client.events()) events.push(event);
  })();
  return events;
}

function gitRepo(root: string, name: string, options: { commit?: boolean; identity?: boolean } = {}): string {
  const path = join(root, name);
  mkdirSync(path);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path });
  // The engine's git reads the repo's own config: a bare machine (CI) has no global identity, and add_repo then warns.
  if (options.identity !== false) execFileSync("git", ["config", "user.name", "t"], { cwd: path });
  if (options.identity !== false) execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: path });
  if (options.commit !== false) execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: path });
  writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  writeFileSync(join(path, "pnpm-lock.yaml"), "");
  return path;
}

const repoIds = async (client: EngineClient) => {
  const setup = await client.query({ type: "setup" });
  if (!setup.ok) throw new Error(setup.error.message);
  return setup.data.repos.map((repo) => repo.id);
};

describe("repo commands", () => {
  it("suggests, adds and removes a repo; setup follows and clients hear setup_changed", async () => {
    const { root, home, client } = await setUp();
    const events = collect(client);
    const path = gitRepo(root, "billing-api");

    expect(await client.query({ type: "suggest_repo", path })).toEqual({
      ok: true,
      data: { path, displayPath: path, gitRepo: true, hasCommits: true, branch: "main", id: "billing-api", checks: ["pnpm test"], checksFrom: ["test"], setup: "pnpm install --frozen-lockfile", setupFrom: "pnpm-lock.yaml", defaultBranch: "main", branches: [{ name: "main", group: "default" }], moreBranches: 0, fallbackCheck: null, fallbackFromPackage: false, mcpServers: { names: [], more: 0, files: [], start: false, changed: [] }, firstCommit: null, problem: null },
    });
    expect(await client.command({ type: "add_repo", path, checks: ["pnpm test"] })).toEqual({ ok: true, data: { repo: { id: "billing-api", baseBranch: "main", checks: ["pnpm test"] } } });
    await waitFor(() => events.some((event) => event.kind === "event" && event.event.type === "setup_changed"), 5_000, "setup_changed");
    expect(await client.query({ type: "repo_branches", repoId: "billing-api" })).toEqual({ ok: true, data: { defaultBranch: "main", branches: [{ name: "main", group: "default" }], moreBranches: 0 } });
    expect(await client.query({ type: "repo_branches", repoId: "inventory-service" })).toEqual({ ok: true, data: { defaultBranch: "develop", branches: [{ name: "develop", group: "default" }], moreBranches: 0 } });
    expect(await client.query({ type: "repo_branches", repoId: "nope" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // The sample repos first, then the repos of repos.yaml.
    expect(await repoIds(client)).toEqual(["orders-api", "checkout-web", "inventory-service", "payments-api", "ledger", "archive-api", "billing-api"]);
    expect(readFileSync(join(home, "repos.yaml"), "utf8")).toContain(`path: ${path}`);

    expect(await client.command({ type: "add_repo", path })).toMatchObject({ ok: false, error: { code: "already_exists" } });
    expect(await client.command({ type: "remove_repo", repoId: "billing-api" })).toEqual({ ok: true, data: null });
    expect(await repoIds(client)).toEqual(["orders-api", "checkout-web", "inventory-service", "payments-api", "ledger", "archive-api"]);
    expect(readFileSync(join(home, "repos.yaml"), "utf8")).not.toContain("billing-api");
    expect(await client.command({ type: "remove_repo", repoId: "billing-api" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("reports a repo without commits and refuses to add it until it has one", async () => {
    const { root, home, client } = await setUp({ sample: false });
    const path = gitRepo(root, "fresh", { commit: false });
    const message = "This repo has no commits yet. Make a first commit, then add it.";
    expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { gitRepo: true, hasCommits: false, problem: message } });
    expect(await client.command({ type: "add_repo", path })).toEqual({ ok: false, error: { code: "invalid_request", message } });
    expect(existsSync(join(home, "repos.yaml"))).toBe(false);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "first", "--allow-empty"], { cwd: path });
    expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { hasCommits: true, problem: null } });
    expect(await client.command({ type: "add_repo", path })).toMatchObject({ ok: true });
  });

  it("adds a repo while git does not know who commits, and says so in the suggestion and the add result", async () => {
    const { root, client } = await setUp({ sample: false });
    // No name, no email, and no guessing one from the host name: the engine's git reads only HOME.
    const oldHome = process.env["HOME"];
    writeFileSync(join(root, ".gitconfig"), "[user]\n\tuseConfigOnly = true\n");
    process.env["HOME"] = root;
    cleanups.push(() => void (oldHome === undefined ? delete process.env["HOME"] : (process.env["HOME"] = oldHome)));
    const path = gitRepo(root, "billing-api", { identity: false });
    const warning = `git doesn't know who you are. Run git config --global user.name "Your Name" and git config --global user.email "you@example.com" before you start work that commits.`;
    expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { problem: null, warning } });
    expect(await client.command({ type: "add_repo", path })).toEqual({ ok: true, data: { repo: { id: "billing-api", baseBranch: "main", checks: [] }, warning } });
    expect(await repoIds(client)).toEqual(["billing-api"]);
  });

  it("sets up git in a plain folder over the API, then adds it", async () => {
    const { root, home, client } = await setUp({ sample: false });
    // The commit needs an identity; git reads it from HOME.
    const oldHome = process.env["HOME"];
    writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
    process.env["HOME"] = root;
    cleanups.push(() => void (oldHome === undefined ? delete process.env["HOME"] : (process.env["HOME"] = oldHome)));
    const path = join(root, "plain-app");
    mkdirSync(path);
    writeFileSync(join(path, "index.js"), "console.log(1);\n");
    const suggested = await client.query({ type: "suggest_repo", path });
    expect(suggested).toMatchObject({ ok: true, data: { gitRepo: false, problem: "This folder isn't a git repo yet.", firstCommit: { files: 2, sample: [{ path: ".gitignore", bytes: 43 }, { path: "index.js", bytes: 16 }], addsGitignore: true, refusal: null }, fallbackCheck: "node --check index.js" } });
    expect(await client.command({ type: "add_repo", path })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ type: "init_repo", path })).toEqual({ ok: true, data: { gitInit: true, ignoreRules: 5 } });
    expect(await client.command({ type: "first_commit", path })).toMatchObject({ ok: true, data: { commit: expect.stringMatching(/^[0-9a-f]{7}$/), files: 2 } });
    expect(existsSync(join(home, "repos.yaml"))).toBe(false);
    expect(await client.command({ type: "add_repo", path })).toMatchObject({ ok: true, data: { repo: { id: "plain-app", baseBranch: "main" } } });
    expect(await client.command({ type: "init_repo", path: join(root, "missing") })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("suggests node --check for a plain JS repo without package.json", async () => {
    const { root, client } = await setUp({ sample: false });
    const path = gitRepo(root, "plain-js");
    rmSync(join(path, "package.json"));
    writeFileSync(join(path, "index.js"), "console.log(1);\n");
    expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { checks: [], fallbackCheck: "node --check index.js" } });
  });

  it("updates a repo's base branch and checks, keeps comments, and tells clients", async () => {
    const { root, home, client } = await setUp();
    const events = collect(client);
    const path = gitRepo(root, "billing-api");
    expect((await client.command({ type: "add_repo", path, checks: ["pnpm test"] })).ok).toBe(true);
    execFileSync("git", ["branch", "develop"], { cwd: path });
    const file = join(home, "repos.yaml");
    writeFileSync(file, `# mine\n${readFileSync(file, "utf8")}`);
    const before = events.length;

    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "develop", checks: ["pnpm test", "pnpm lint"] })).toEqual({
      ok: true,
      data: { repo: { id: "billing-api", baseBranch: "develop", checks: ["pnpm test", "pnpm lint"] } },
    });
    await waitFor(() => events.slice(before).some((event) => event.kind === "event" && event.event.type === "setup_changed"), 5_000, "setup_changed");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# mine\n");
    expect(text).toContain("base_branch: develop");
    expect(text).toContain("- pnpm lint");
    const setup = await client.query({ type: "setup" });
    expect(setup.ok && setup.data.repos.find((repo) => repo.id === "billing-api")).toEqual({ id: "billing-api", baseBranch: "develop", checks: ["pnpm test", "pnpm lint"], path: expect.stringMatching(/billing-api$/) });

    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "origin/main", checks: [] })).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: "The base branch 'origin/main' is not a local branch of this repo. Use 'main' instead." },
    });
    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "bad branch", checks: [] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: ["a | b"] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await client.command({ type: "update_repo", repoId: "nope", baseBranch: "main", checks: [] })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // A sample repo is not in repos.yaml: editing it is refused and the file is left alone.
    expect(await client.command({ type: "update_repo", repoId: "orders-api", baseBranch: "main", checks: [] })).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("sample repo") } });
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("adds a repo with a setup command, keeps it on an update without one, changes it, and removes it with an empty one", async () => {
    const { root, home, client } = await setUp();
    const path = gitRepo(root, "billing-api");
    const setupOf = async () => {
      const setup = await client.query({ type: "setup" });
      return setup.ok ? setup.data.repos.find((repo) => repo.id === "billing-api")?.setup : "query failed";
    };
    expect(await client.command({ type: "add_repo", path, setup: "pnpm install --frozen-lockfile" })).toEqual({ ok: true, data: { repo: { id: "billing-api", baseBranch: "main", checks: [], setup: "pnpm install --frozen-lockfile" } } });
    expect(await setupOf()).toBe("pnpm install --frozen-lockfile");
    expect(readFileSync(join(home, "repos.yaml"), "utf8")).toContain("setup: pnpm install --frozen-lockfile");

    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: ["pnpm test"] })).toMatchObject({ ok: true, data: { repo: { setup: "pnpm install --frozen-lockfile" } } });
    expect(await setupOf()).toBe("pnpm install --frozen-lockfile");
    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], setup: "npm ci" })).toMatchObject({ ok: true, data: { repo: { setup: "npm ci" } } });
    expect(await setupOf()).toBe("npm ci");
    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], setup: "npm ci && npm run build" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await setupOf()).toBe("npm ci");
    expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], setup: "" })).toMatchObject({ ok: true });
    expect(await setupOf()).toBeUndefined();
    expect(readFileSync(join(home, "repos.yaml"), "utf8")).not.toContain("setup");
  });

  describe("MCP servers of the repo's own files", () => {
    const hash = (letter: string) => letter.repeat(64);
    /** An AI CLI that finds the servers in `found` for every repo; the test changes `found` between calls. */
    const fake = (file: ".mcp.json" | ".codex/config.toml", found: Record<string, string>): AiCliAdapter => ({ kind: "ai-cli", id: file === ".mcp.json" ? "claude-code" : "codex-cli", repoMcpServers: async () => (Object.keys(found).length === 0 ? undefined : { file, servers: { ...found } }) }) as unknown as AiCliAdapter;
    const answerOf = async (client: EngineClient, repoId: string) => {
      const answer = await client.query({ type: "repo_mcp_servers", repoId });
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.data;
    };

    it("lists them for a folder before it is added, with the switch off, and offers none for a repo that has no file", async () => {
      const found = { sql: hash("a"), logs: hash("b") };
      const { root, client } = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", found)] });
      const path = gitRepo(root, "billing-api");
      expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { mcpServers: { names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: false, changed: [] } } });
      const plain = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", {})] });
      expect(await plain.client.query({ type: "suggest_repo", path: gitRepo(plain.root, "plain") })).toMatchObject({ ok: true, data: { mcpServers: { names: [], files: [] } } });
      // A folder that is no repo has no servers to list, and no CLI is asked.
      mkdirSync(join(root, "notes"));
      expect(await client.query({ type: "suggest_repo", path: join(root, "notes") })).toMatchObject({ ok: true, data: { gitRepo: false, mcpServers: { names: [] } } });
    });

    it("adds a repo with them off unless asked, and stores only the hashes of the definitions when they are on", async () => {
      const found = { sql: hash("a"), logs: hash("b") };
      const { root, home, client } = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", found), fake(".codex/config.toml", { metrics: hash("c") })] });
      expect((await client.command({ type: "add_repo", path: gitRepo(root, "off-repo") })).ok).toBe(true);
      expect(readFileSync(join(home, "repos.yaml"), "utf8")).not.toContain("mcp_servers");
      expect(await answerOf(client, "off-repo")).toEqual({ names: ["sql", "logs", "metrics"], more: 0, files: [".mcp.json", ".codex/config.toml"], start: false, changed: [] });
      expect((await client.command({ type: "add_repo", path: gitRepo(root, "on-repo"), startMcpServers: true })).ok).toBe(true);
      const text = readFileSync(join(home, "repos.yaml"), "utf8");
      expect(text).toContain(`sql: ${hash("a")}`);
      expect(text).toContain(`metrics: ${hash("c")}`);
      expect(await answerOf(client, "on-repo")).toEqual({ names: ["sql", "logs", "metrics"], more: 0, files: [".mcp.json", ".codex/config.toml"], start: true, changed: [] });
    });

    it("says what is new or changed since the person started them, approves it only by name, and never when another setting is saved", async () => {
      const found: Record<string, string> = { sql: hash("a"), logs: hash("b") };
      const { root, home, client } = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", found)] });
      const path = gitRepo(root, "billing-api");
      expect((await client.command({ type: "add_repo", path, startMcpServers: true })).ok).toBe(true);
      // The repo's file changes: `logs` is edited and `metrics` is new.
      found["logs"] = hash("d");
      found["metrics"] = hash("e");
      expect(await answerOf(client, "billing-api")).toMatchObject({ start: true, changed: ["logs", "metrics"] });
      // Saving the form with the switch still on approves nothing, whether it says so or not.
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: ["pnpm test"], startMcpServers: true })).toMatchObject({ ok: true });
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: ["pnpm test"] })).toMatchObject({ ok: true });
      expect(await answerOf(client, "billing-api")).toMatchObject({ changed: ["logs", "metrics"] });
      // "Start it too": the engine takes the definition it reads now, for the names the person saw.
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: ["pnpm test"], approveMcpServers: ["metrics", "gone"] })).toMatchObject({ ok: true });
      expect(await answerOf(client, "billing-api")).toMatchObject({ start: true, changed: ["logs"] });
      const text = readFileSync(join(home, "repos.yaml"), "utf8");
      expect(text).toContain(`metrics: ${hash("e")}`);
      expect(text).toContain(`logs: ${hash("b")}`);
      expect(text).not.toContain("gone");
    });

    it("forgets what was approved when the switch goes off, and approves what the repo has then when it goes on again", async () => {
      const found: Record<string, string> = { sql: hash("a") };
      const { root, home, client } = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", found)] });
      const path = gitRepo(root, "billing-api");
      await client.command({ type: "add_repo", path, startMcpServers: true });
      found["sql"] = hash("f");
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], startMcpServers: false })).toMatchObject({ ok: true });
      expect(readFileSync(join(home, "repos.yaml"), "utf8")).not.toContain("mcp_servers");
      expect(await answerOf(client, "billing-api")).toMatchObject({ start: false, changed: [] });
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], startMcpServers: true })).toMatchObject({ ok: true });
      expect(readFileSync(join(home, "repos.yaml"), "utf8")).toContain(`sql: ${hash("f")}`);
      expect(await answerOf(client, "billing-api")).toMatchObject({ start: true, changed: [] });
    });

    it("refuses to approve a server while the repo's servers are off, and writes nothing", async () => {
      const { root, home, client } = await setUp({ sample: false, repoMcpAdapters: [fake(".mcp.json", { sql: hash("a") })] });
      await client.command({ type: "add_repo", path: gitRepo(root, "billing-api") });
      const before = readFileSync(join(home, "repos.yaml"), "utf8");
      expect(await client.command({ type: "update_repo", repoId: "billing-api", baseBranch: "main", checks: [], approveMcpServers: ["sql"] })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("Start the repo's MCP servers") } });
      expect(readFileSync(join(home, "repos.yaml"), "utf8")).toBe(before);
    });

    it("lists at most 20 names and counts the rest; an unknown repo is not found; a sample repo answers from the sample data; a CLI that fails adds nothing", async () => {
      const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`server${String(i).padStart(2, "0")}`, hash("a")]));
      const broken = { kind: "ai-cli", id: "codex-cli", repoMcpServers: async () => Promise.reject(new Error("boom")) } as unknown as AiCliAdapter;
      const { root, client } = await setUp({ repoMcpAdapters: [fake(".mcp.json", many), broken] });
      await client.command({ type: "add_repo", path: gitRepo(root, "billing-api"), startMcpServers: true });
      const answer = await answerOf(client, "billing-api");
      expect(answer.names).toHaveLength(20);
      expect(answer).toMatchObject({ more: 5, files: [".mcp.json"], start: true });
      expect(await client.query({ type: "repo_mcp_servers", repoId: "nope" })).toMatchObject({ ok: false, error: { code: "not_found" } });
      // The sample data says orders-api defines two servers, with the switch off; the other sample repos define none.
      expect(await answerOf(client, "orders-api")).toEqual({ names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: false, changed: [] });
      expect(await answerOf(client, "checkout-web")).toEqual({ names: [], more: 0, files: [], start: false, changed: [] });
    });

    it("asks no AI CLI in sample mode by default", async () => {
      const dir = tempEngineDir(cleanups);
      const root = realpathSync(dirname(dir));
      const started = await startEngine({ dir, sample: true, approver: testApprover.publicKey, home: join(root, "tokama") });
      if (!started.ok) throw new Error(started.error.message);
      cleanups.push(() => started.value.close());
      const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
      if (!connected.ok) throw new Error(connected.error.message);
      cleanups.push(() => connected.value.close());
      expect(await connected.value.query({ type: "suggest_repo", path: gitRepo(root, "billing-api") })).toMatchObject({ ok: true, data: { mcpServers: { names: [], files: [] } } });
    });
  });

  it("keeps the sample repo ids in sample mode and marks the sample repos", async () => {
    const { root, home, client } = await setUp();
    const setup = await client.query({ type: "setup" });
    expect(setup.ok && setup.data.repos.every((repo) => repo.sample === true)).toBe(true);
    const path = gitRepo(root, "orders-api");
    expect(await client.query({ type: "suggest_repo", path })).toMatchObject({ ok: true, data: { id: "orders-api-2" } });
    expect(await client.command({ type: "add_repo", path, id: "orders-api" })).toMatchObject({ ok: false, error: { code: "already_exists" } });
    expect(await client.command({ type: "add_repo", path })).toEqual({ ok: true, data: { repo: { id: "orders-api-2", baseBranch: "main", checks: expect.any(Array) } } });
    const after = await client.query({ type: "setup" });
    expect(after.ok && after.data.repos.find((repo) => repo.id === "orders-api-2")).toEqual({ id: "orders-api-2", baseBranch: "main", checks: expect.any(Array), path: expect.stringMatching(/orders-api$/) });
    // A sample repo is not in repos.yaml: removing it is refused and the file is left alone.
    const before = readFileSync(join(home, "repos.yaml"), "utf8");
    expect(await client.command({ type: "remove_repo", repoId: "orders-api" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(readFileSync(join(home, "repos.yaml"), "utf8")).toBe(before);
  });

  it("answers in plain words for a folder that isn't a repo, and runs two adds one after the other", async () => {
    const { root, client } = await setUp({ sample: false });
    mkdirSync(join(root, "notes"));
    expect(await client.command({ type: "add_repo", path: join(root, "notes") })).toEqual({ ok: false, error: { code: "invalid_request", message: "This folder isn't a git repo yet." } });
    const [a, b] = [gitRepo(root, "a"), gitRepo(root, "b")];
    const results = await Promise.all([client.command({ type: "add_repo", path: a }), client.command({ type: "add_repo", path: b })]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(await repoIds(client)).toEqual(["a", "b"]);
  });

  it("refuses repo changes without a Tokama home", async () => {
    const { root, client } = await setUp({ home: false });
    expect(await client.command({ type: "add_repo", path: gitRepo(root, "a") })).toMatchObject({ ok: false, error: { code: "not_implemented" } });
    expect(await client.query({ type: "suggest_repo", path: root })).toMatchObject({ ok: false, error: { code: "not_implemented" } });
  });
});
