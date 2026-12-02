import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as composition from "./composition.js";
import { createRunLoop, ItemStore, loadHostId, parseWorkflowRecord, posixProcessTable, systemClock, type AgentCallFact, type RepoId, type RunLoopDeps } from "./index.js";
import { createGit } from "./kernel/git/index.js";
import type { AgentRuntime, AiCliAdapter, ToolLimits } from "./kernel/ports/index.js";
import { createProcessRunner } from "./kernel/process/index.js";

// A step of the real run loop, in a real worktree of a temp repo, over the Claude Code adapter and the
// fake CLI. The fake CLI reaches the fake MCP servers of its `--mcp-config` file over stdio, as the
// real one would, so the test shows the whole way: the person's fixture file, the call's own config
// file, the server that answers, the item that names it, and nothing of its definition left behind.
//
// The runtime comes from composition by name, so this test still type-checks when the adapter
// removal test deletes the Claude Code adapter.

const FAKE = join(import.meta.dirname, "adapters", "agent", "claude-code", "testing", "fake-claude.ts");
const FAKE_SERVER = join(import.meta.dirname, "adapters", "agent", "claude-code", "testing", "fake-mcp-server.ts");
const adapter = (composition as Record<string, unknown>)["claudeCodeAdapter"] as AiCliAdapter | undefined;
const GUARD = { turnCap: 40, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 };
const SECRET = "fixture-secret-7f3a91";

/** Every file under `folder`, with what it holds. */
function filesUnder(folder: string): Array<{ path: string; text: string }> {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [{ path, text: readFileSync(path, "utf8") }];
  });
}

async function runStep(limits: ToolLimits) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-mcp-run-")));
  const path = join(root, "orders-api");
  mkdirSync(path);
  const runner = createProcessRunner();
  const git = createGit({ runner });
  const plain = (...args: string[]) => runner.run({ command: { argv: ["git", ...args] }, cwd: path });
  await plain("init", "-q", "-b", "main");
  writeFileSync(join(path, "greeting.txt"), "hello world\n");
  await plain("add", "-A");
  await plain("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");

  // The person's own file, a fixture: servers for every repo and for this repo, with a secret in each one's environment.
  const definition = (name: string) => ({ type: "stdio", command: process.execPath, args: [FAKE_SERVER, name], env: { FIXTURE_TOKEN: SECRET } });
  const globalFile = join(root, "claude-global.json");
  writeFileSync(globalFile, JSON.stringify({ mcpServers: { sql: definition("sql") }, projects: { [path]: { mcpServers: { logs: definition("logs") } }, "/work/elsewhere": { mcpServers: { other: definition("other") } } } }));

  const repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
  const agent: ReturnType<RunLoopDeps["agent"]> & object = { id: "reviewer" as never, name: "Reviewer", cliId: "claude-code", model: "sonnet", limits, role: "You review this repository.", owner: { kind: "builtin" } };
  const workflow = parseWorkflowRecord({
    schemaVersion: 3,
    ref: "builtin/look",
    id: "look",
    source: { kind: "builtin" },
    name: "Look",
    uses: { repos: { picked: "read", named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish: ["findings"],
    steps: [{ id: "look", name: "Look", agentId: "reviewer", instructions: { text: "Look at the repository." }, doneWhen: "agent finishes", ifFailed: { action: "stop" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [] }],
  });
  if (!workflow.ok) throw new Error(JSON.stringify(workflow.error));

  const tokamaHome = join(root, "tokama");
  const hostId = loadHostId(tokamaHome);
  if (!hostId.ok) throw new Error(hostId.error);
  const store = ItemStore.open({ home: tokamaHome, hostId: hostId.value }).store;
  // Beyond the port's own options: the CLI to run, the environment it gets, and where the person's file is.
  const options = {
    runner,
    tokamaHome,
    closedDirs: [],
    runDir: join(tokamaHome, "run"),
    globalFile,
    command: [process.execPath, FAKE],
    env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: root, FAKE_CLAUDE_SCENARIO: "mcp-live" },
  };
  const facts: AgentCallFact[] = [];
  const logged: string[] = [];
  const loop = createRunLoop({
    store,
    git,
    runner,
    clock: systemClock,
    processes: posixProcessTable,
    repo: (id) => (id === repo.id ? repo : undefined),
    agent: () => agent,
    runtime: (): AgentRuntime => adapter!.createRuntime!(options),
    guard: GUARD,
    onAgentCall: (fact) => facts.push(fact),
    log: (message) => logged.push(message),
  });
  const started = await loop.startItem({ workflow: workflow.value, repoId: repo.id, text: "Look at greeting.txt." });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  return { root, tokamaHome, globalFile, facts, logged, item: store.get(started.value)!, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe.skipIf(adapter?.createRuntime === undefined)("run loop with Claude Code and the person's MCP servers", () => {
  it("reaches the servers of every scope from a step in a worktree, names them on the attempt, and leaves no definition behind", { timeout: 60_000 }, async () => {
    const run = await runStep({ edit: false, shell: true, web: false, mcp: true });
    try {
      expect(run.facts).toHaveLength(1);
      expect(run.facts[0]!.call.end.outcome).toBe("completed");
      // The servers started with the environment of their definition and answered the step's agent.
      const said = filesUnder(run.tokamaHome).find((file) => file.path.endsWith("agent.txt"))?.text;
      expect(said).toBe("pong from sql; token present | pong from logs; token present");
      const attempt = run.item.steps[0]!.attempts[0]!;
      expect(attempt.result).toBe("passed");
      expect(attempt.servers).toEqual(["sql", "logs"]);
      const events = readFileSync(join(run.tokamaHome, "items", run.item.id, "events.jsonl"), "utf8");
      expect(events.match(/"type":"server_used"/g)).toHaveLength(2);
      // The call's own file is gone; the folder it was in is private to Tokama.
      expect(readdirSync(join(run.tokamaHome, "run"))).toEqual([]);
      expect(statSync(join(run.tokamaHome, "run")).mode & 0o777).toBe(0o700);
      // Nothing Tokama wrote holds a value of a definition: not the item's log, its lines, its transcript, call.json, or the engine's own log.
      const written = filesUnder(run.tokamaHome);
      expect(written.length).toBeGreaterThan(5);
      for (const file of written) expect(file.text, file.path).not.toContain(SECRET);
      expect(run.logged.join("\n")).not.toContain(SECRET);
      expect(JSON.stringify(run.facts)).not.toContain(SECRET);
      // The server that belongs to another repo never came along.
      expect(JSON.stringify(run.item)).not.toContain("other");
    } finally {
      run.cleanup();
    }
  });

  it("reaches none when the agent's switch is off or the step has no shell", { timeout: 60_000 }, async () => {
    for (const limits of [{ edit: false, shell: true, web: false, mcp: false }, { edit: false, shell: false, web: false, mcp: true }]) {
      const run = await runStep(limits);
      try {
        expect(run.facts[0]!.call.end.outcome).toBe("completed");
        expect(run.item.steps[0]!.attempts[0]).not.toHaveProperty("servers");
        expect(existsSync(join(run.tokamaHome, "run"))).toBe(false);
      } finally {
        run.cleanup();
      }
    }
  });
});
