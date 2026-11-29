import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as composition from "./composition.js";
import { createRunLoop, ItemStore, loadHostId, parseTemplateRecord, posixProcessTable, systemClock, type AgentCallFact, type RepoId, type RunLoopDeps } from "./index.js";
import { createGit } from "./kernel/git/index.js";
import type { AgentRuntime, AiCliAdapter } from "./kernel/ports/index.js";
import { createProcessRunner } from "./kernel/process/index.js";

// A run loop over the Codex CLI adapter and the fake CLI, which replays a stream of eight waits with
// no sub-agent named (what a multi-agent v2 model sends). Waits must not trip the repeat limit; the
// turn cap still stops a wait loop.
//
// The runtime comes from composition by name, so this test still type-checks when the adapter
// removal test deletes the Codex CLI adapter.

const FAKE = join(import.meta.dirname, "adapters", "agent", "codex-cli", "testing", "fake-codex.ts");
const adapter = (composition as Record<string, unknown>)["codexCliAdapter"] as AiCliAdapter | undefined;
const GUARD = { turnCap: 40, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 };

async function runWaits(guard: typeof GUARD): Promise<AgentCallFact> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-codex-waits-")));
  const path = join(root, "orders-api");
  mkdirSync(path);
  const runner = createProcessRunner();
  const git = createGit({ runner });
  const plain = (...args: string[]) => runner.run({ command: { argv: ["git", ...args] }, cwd: path });
  try {
    writeFileSync(join(path, "greeting.txt"), "hello world\n");
    await plain("init", "-q", "-b", "main");
    await plain("add", "-A");
    await plain("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");

    const repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
    const agent: ReturnType<RunLoopDeps["agent"]> & object = {
      id: "reviewer" as never,
      name: "Reviewer",
      cliId: "codex-cli",
      model: "gpt-6.2-sol",
      limits: { edit: false, commands: [], web: false },
      role: "You review this repository.",
      owner: { kind: "builtin" },
    };
    const template = parseTemplateRecord({
      schemaVersion: 2,
      ref: "builtin/look",
      id: "look",
      source: { kind: "builtin" },
      name: "Look",
      uses: { repos: { picked: "read", named: [] }, connections: [], commands: [] },
      start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
      finish: ["findings"],
      steps: [{ id: "look", name: "Look", agentId: "reviewer", instructions: { text: "Look at the repository." }, doneWhen: "agent finishes", ifFailed: { action: "stop" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [], commands: [] }],
    });
    if (!template.ok) throw new Error(JSON.stringify(template.error));

    const tokamaHome = join(root, "tokama");
    const hostId = loadHostId(tokamaHome);
    if (!hostId.ok) throw new Error(hostId.error);
    const store = ItemStore.open({ home: tokamaHome, hostId: hostId.value }).store;
    const options = {
      runner,
      tokamaHome,
      closedDirs: [],
      // Beyond the port's own options: the CLI to run and the environment it gets.
      command: [process.execPath, FAKE],
      sandboxCheck: async () => ({ ok: true as const }),
      env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: root, FAKE_CODEX_SCENARIO: "subagent-waits" },
    };
    const facts: AgentCallFact[] = [];
    const loop = createRunLoop({
      store,
      git,
      runner,
      clock: systemClock,
      processes: posixProcessTable,
      repo: (id) => (id === repo.id ? repo : undefined),
      agent: () => agent,
      runtime: (): AgentRuntime => adapter!.createRuntime!(options),
      guard,
      onAgentCall: (fact) => facts.push(fact),
    });
    const started = await loop.startItem({ template: template.value, repoId: repo.id, text: "Look at greeting.txt." });
    if (!started.ok) throw new Error(started.error.message);
    await loop.settled(started.value);
    expect(facts).toHaveLength(1);
    return facts[0]!;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(adapter?.createRuntime === undefined)("run loop with a Codex CLI that waits for sub-agents", () => {
  it("lets eight waits with no sub-agent named pass at a repeat limit of 6", { timeout: 60_000 }, async () => {
    const fact = await runWaits(GUARD);
    expect(fact.call.guard.stop).toBeNull();
    expect(fact.call.end.outcome).toBe("completed");
  });

  it("still stops the same stream at the turn cap", { timeout: 60_000 }, async () => {
    const fact = await runWaits({ ...GUARD, turnCap: 5 });
    expect(fact.call.guard.stop).toBe("turn_cap");
  });
});
