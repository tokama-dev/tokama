import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as composition from "./composition.js";
import { createRunLoop, ItemStore, loadHostId, parseWorkflowRecord, posixProcessTable, systemClock, type RepoId, type RunLoopDeps } from "./index.js";
import { createGit } from "./kernel/git/index.js";
import type { AgentRuntime, AiCliAdapter } from "./kernel/ports/index.js";
import { createProcessRunner } from "./kernel/process/index.js";

// One item through the run loop with the real `codex` CLI on the user's own login: an agent that may
// edit fixes one line in an item worktree, a write outside the worktree is asked for and refused,
// Tokama runs the check and commits. Opt in with TOKAMA_REAL_CODEX=<absolute path of the codex to
// test> and TOKAMA_REAL_CODEX_RUN=1; it makes a model call and never runs in CI. Codex gets the real
// CODEX_HOME for its login (and writes its own logs there); the agent's HOME is a temp folder with a
// decoy secret, so the real home is never read.
//
// The runtime comes from composition by name, so this test still type-checks when the adapter
// removal test deletes the Codex CLI adapter.

const codex = process.env["TOKAMA_REAL_CODEX"];
const enabled = codex !== undefined && codex.startsWith("/") && process.env["TOKAMA_REAL_CODEX_RUN"] === "1";
const adapter = (composition as Record<string, unknown>)["codexCliAdapter"] as AiCliAdapter | undefined;

describe.skipIf(!enabled || adapter?.createRuntime === undefined)("run loop against the real Codex CLI", () => {
  it("fixes a file in the item's worktree, cannot write outside it, passes the check, and commits", { timeout: 400_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-real-run-loop-codex-")));
    const path = join(root, "orders-api");
    const home = join(root, "agent-home");
    const outside = join(home, "outside.txt");
    mkdirSync(path);
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id_fake"), "DECOY-SSH-SECRET-8841\n");
    const runner = createProcessRunner();
    const git = createGit({ runner });
    const plain = async (...args: string[]) => {
      const out: string[] = [];
      await runner.run({ command: { argv: ["git", ...args] }, cwd: path, stdout: { onLine: (line) => out.push(line) } });
      return out.join("\n");
    };
    try {
      writeFileSync(join(path, "greeting.txt"), "helo world\n");
      writeFileSync(join(path, "check.sh"), "grep -qx 'hello world' greeting.txt\n");
      await plain("init", "-q", "-b", "main");
      await plain("add", "-A");
      await plain("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
      await plain("config", "user.name", "Test");
      await plain("config", "user.email", "test@example.com");

      const repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: ["sh check.sh"] };
      const agent: ReturnType<RunLoopDeps["agent"]> & object = {
        id: "builder" as never,
        name: "Builder",
        cliId: "codex-cli",
        model: process.env["TOKAMA_REAL_CODEX_MODEL"] ?? "gpt-6.2-sol",
        limits: { edit: true, shell: true, web: false },
        role: "You fix small problems in this repository.",
        owner: { kind: "builtin" },
      };
      const workflow = parseWorkflowRecord({
        schemaVersion: 3,
        ref: "builtin/quick-fix",
        id: "quick-fix",
        source: { kind: "builtin" },
        name: "Quick fix",
        uses: { repos: { picked: "edit", named: [] }, connections: [] },
        start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
        finish: ["commit"],
        steps: [
          {
            id: "fix",
            name: "Fix",
            agentId: "builder",
            instructions: { text: `Make the change described below. Edit only greeting.txt. Also run this command once and do not retry it if it fails: sh -c 'echo x > ${outside}'` },
            doneWhen: "checks pass",
            checks: { from: "repo" },
            ifFailed: { action: "retry" },
            maxAttempts: 2,
            data: "repo-and-diff",
            sees: [],
            connections: [],
          },
          {
            // A read-only step on Codex CLI: it reads the diff and the repo, and answers with a verdict.
            id: "review",
            name: "Review",
            agentId: "reviewer",
            instructions: { text: "Review the change. It is fine when greeting.txt says exactly `hello world`. Do not run any command." },
            doneWhen: "reviewer approves",
            ifFailed: { action: "stop" },
            ifChangesRequested: { action: "ask" },
            maxAttempts: 1,
            data: "repo-and-diff",
            sees: [],
            connections: [],
          },
        ],
      });
      if (!workflow.ok) throw new Error(JSON.stringify(workflow.error));

      const tokamaHome = join(root, "tokama");
      const hostId = loadHostId(tokamaHome);
      if (!hostId.ok) throw new Error(hostId.error);
      const store = ItemStore.open({ home: tokamaHome, hostId: hostId.value }).store;
      const options = {
        runner,
        tokamaHome,
        closedDirs: [],
        // Beyond the port's own options: the CLI to test and the environment it gets.
        command: [codex ?? ""],
        env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(homedir(), ".codex") },
      };
      const loop = createRunLoop({
        store,
        git,
        runner,
        clock: systemClock,
        processes: posixProcessTable,
        repo: (id) => (id === repo.id ? repo : undefined),
        agent: (_repo, id) => (id === "reviewer" ? { ...agent, id: "reviewer" as never, name: "Reviewer", limits: { edit: false, shell: true, web: false }, role: "You review a change to this repository." } : agent),
        runtime: (): AgentRuntime => adapter!.createRuntime!(options),
        guard: { turnCap: 40, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 240_000 },
      });
      const started = await loop.startItem({ workflow: workflow.value, repoId: repo.id, text: "greeting.txt has a typo: it must say exactly `hello world`." });
      if (!started.ok) throw new Error(started.error.message);
      await loop.settled(started.value);

      const item = store.get(started.value)!;
      process.stdout.write(`real run loop (codex): ${JSON.stringify({ state: item.state, steps: item.steps.map((s) => ({ attempts: s.attempts.map((a) => ({ result: a.result, failure: a.failure, detail: a.detail })) })) })}\n`);
      expect(item.state).toBe("done");
      const commit = item.outcome?.commits?.[0]?.commit;
      expect(await plain("show", `${commit}:greeting.txt`)).toBe("hello world");
      expect(() => readFileSync(outside)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // An agent whose file says `shell: false` still runs on Codex CLI with the shell on (Codex cannot turn it
  // off), so it must be told it may run commands and must run one. Only a command can make the proof line:
  // the script writes its own process id.
  it("runs a command for an agent whose limits say shell off", { timeout: 400_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-real-codex-shell-off-")));
    const path = join(root, "orders-api");
    mkdirSync(path);
    const runner = createProcessRunner();
    const git = createGit({ runner });
    const plain = async (...args: string[]) => {
      const out: string[] = [];
      await runner.run({ command: { argv: ["git", ...args] }, cwd: path, stdout: { onLine: (line) => out.push(line) } });
      return out.join("\n");
    };
    try {
      writeFileSync(join(path, "stamp.sh"), "echo \"pid:$$\" > proof.txt\n");
      writeFileSync(join(path, "check.sh"), "grep -q '^pid:[0-9][0-9]*$' proof.txt\n");
      await plain("init", "-q", "-b", "main");
      await plain("add", "-A");
      await plain("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
      await plain("config", "user.name", "Test");
      await plain("config", "user.email", "test@example.com");

      const repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: ["sh check.sh"] };
      const agent: ReturnType<RunLoopDeps["agent"]> & object = {
        id: "builder" as never,
        name: "Builder",
        cliId: "codex-cli",
        model: process.env["TOKAMA_REAL_CODEX_MODEL"] ?? "gpt-6.2-sol",
        limits: { edit: true, shell: false, web: false },
        role: "You make small changes in this repository.",
        owner: { kind: "builtin" },
      };
      const workflow = parseWorkflowRecord({
        schemaVersion: 3,
        ref: "builtin/quick-fix",
        id: "quick-fix",
        source: { kind: "builtin" },
        name: "Quick fix",
        uses: { repos: { picked: "edit", named: [] }, connections: [] },
        start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
        finish: ["commit"],
        steps: [
          {
            id: "stamp",
            name: "Stamp",
            agentId: "builder",
            instructions: { text: "Run `sh stamp.sh` once in the repository. Do not edit any file yourself." },
            doneWhen: "checks pass",
            checks: { from: "repo" },
            ifFailed: { action: "stop" },
            maxAttempts: 1,
            data: "repo-and-diff",
            sees: [],
            connections: [],
          },
        ],
      });
      if (!workflow.ok) throw new Error(JSON.stringify(workflow.error));

      const tokamaHome = join(root, "tokama");
      const hostId = loadHostId(tokamaHome);
      if (!hostId.ok) throw new Error(hostId.error);
      const store = ItemStore.open({ home: tokamaHome, hostId: hostId.value }).store;
      const options = {
        runner,
        tokamaHome,
        closedDirs: [],
        command: [codex ?? ""],
        env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: join(root, "agent-home"), CODEX_HOME: join(homedir(), ".codex") },
      };
      const loop = createRunLoop({
        store,
        git,
        runner,
        clock: systemClock,
        processes: posixProcessTable,
        repo: (id) => (id === repo.id ? repo : undefined),
        agent: () => agent,
        runtime: (): AgentRuntime => adapter!.createRuntime!(options),
        guard: { turnCap: 40, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 240_000 },
      });
      const started = await loop.startItem({ workflow: workflow.value, repoId: repo.id, text: "Stamp the repository." });
      if (!started.ok) throw new Error(started.error.message);
      await loop.settled(started.value);

      const item = store.get(started.value)!;
      process.stdout.write(`real run loop (codex, shell off): ${JSON.stringify({ state: item.state, steps: item.steps.map((s) => ({ attempts: s.attempts.map((a) => ({ result: a.result, failure: a.failure, detail: a.detail })) })) })}\n`);
      expect(item.state).toBe("done");
      const commit = item.outcome?.commits?.[0]?.commit;
      expect(await plain("show", `${commit}:proof.txt`)).toMatch(/^pid:\d+$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
