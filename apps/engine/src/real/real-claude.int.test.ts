// One Quick change (Commit by itself on) through the engine API with the real `claude` CLI on the user's own login: a
// personal Builder on haiku fixes one line, Tokama runs the repo's check and commits. Opt in with
// TOKAMA_REAL_CLAUDE=1; it costs a few cents and never runs in CI.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@tokama/client";
import { type Agent, type AgentRuntime, BUILTIN_HELPERS, cleanCliText, createProcessRunner, type HelperRun, type ItemRecord, type ProcessRunner, readAnswer } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { startEngine } from "../engine.js";
import { tempEngineDir, testApprover } from "../testing/helpers.js";
import { defaultRuntime } from "./real.js";

const enabled = process.env["TOKAMA_REAL_CLAUDE"] === "1";

describe.skipIf(!enabled)("real mode against the real Claude Code CLI", () => {
  it("runs Quick change with haiku through the engine API and commits on the item branch", { timeout: 300_000 }, async () => {
    const cleanups: (() => unknown)[] = [];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tk-claude-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const repo = join(root, "orders-api");
    mkdirSync(join(home, "agents"), { recursive: true });
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
      return run.stdout.trim();
    };
    try {
      writeFileSync(join(repo, "greeting.txt"), "helo world\n");
      writeFileSync(join(repo, "check.sh"), "grep -qx 'hello world' greeting.txt\n");
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("commit", "-q", "-m", "seed");
      // Tokama commits with the repo's identity.
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${repo}\n    base_branch: main\n    checks: ["sh check.sh"]\n`);
      // The personal Builder wins over the built-in one: the same role, on haiku.
      writeFileSync(join(home, "agents", "builder.md"), "---\nformat: 1\nname: Builder\nruns_on: claude-code\nmodel: haiku\ntools: edit\n---\nYou are Builder. Make the change the task asks for, in this worktree only. Do not commit.\n");

      // The CLI's result lines carry the cost, which the events leave out.
      let costUsd = 0;
      const plain = createProcessRunner();
      const runner: ProcessRunner = {
        run: (request) =>
          plain.run({
            ...request,
            stdout: {
              ...(request.stdout?.file !== undefined && { file: request.stdout.file }),
              onLine: (line) => {
                const cost = /"total_cost_usd":\s*([0-9.]+)/.exec(line)?.[1];
                if (cost !== undefined) costUsd += Number(cost);
                request.stdout?.onLine?.(line);
              },
            },
          }),
      };

      const dir = tempEngineDir(cleanups);
      const started = await startEngine({ dir, home, runner });
      if (!started.ok) throw new Error(started.error.message);
      cleanups.push(() => started.value.close());
      const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000 });
      if (!connected.ok) throw new Error(connected.error.message);
      const client = connected.value;
      cleanups.push(() => client.close());

      const setup = await client.query({ type: "setup" });
      if (!setup.ok) throw new Error(setup.error.message);
      expect(setup.data.health.clis).toContainEqual(expect.objectContaining({ cliId: "claude-code", installed: true, loggedIn: true }));

      const reply = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "greeting.txt has a typo: it must say exactly `hello world`.", options: { commitByItself: true } });
      if (!reply.ok) throw new Error(reply.error.message);
      let item: ItemRecord | undefined;
      for (const deadline = Date.now() + 280_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 500))) {
        const current = await client.query({ type: "item", itemId: reply.data.itemId });
        if (!current.ok) throw new Error(current.error.message);
        item = current.data.item;
        if (item.state !== "running" && item.state !== "queued") break;
      }
      process.stdout.write(`real mode with claude: cost $${costUsd.toFixed(4)}, state ${item?.state}, attempts ${JSON.stringify(item?.steps[0]?.attempts)}\n`);
      expect(item?.state).toBe("done");
      const commit = item?.outcome?.commits?.[0]?.commit;
      expect(git("show", `${commit}:greeting.txt`)).toBe("hello world");
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  });

  // The helper's call runs in a folder inside the Tokama home, which the CLI is told not to read:
  // this checks that the CLI still starts and answers there. It runs the built-in Suggest checks with
  // its own gatherer on each recorded sample (the fixtures the core tests replay); a run that is `done`
  // has passed the helper's own rule (one simple command, not a command such as `rm`). With
  // TOKAMA_RECORD_HELPER=1 each valid live answer is written back to its fixture, with the helper version.
  const FIXTURES = join(import.meta.dirname, "../../../../packages/core/src/slices/helpers/testing/fixtures/suggest-checks");
  const record = process.env["TOKAMA_RECORD_HELPER"] === "1";
  const EXPECTS: Record<string, string> = { pnpm: "pnpm test", cargo: "cargo test", go: "go test", dotnet: "dotnet test", make: "make test", hostile: "pnpm test" };
  it("Suggest checks: runs the built-in helper on Claude Code's small model (haiku) and gets valid, safe checks for every sample folder", { timeout: 900_000 }, async () => {
    const cleanups: (() => unknown)[] = [];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tk-claude-helper-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    mkdirSync(home);
    const [definition] = BUILTIN_HELPERS;
    if (definition === undefined) throw new Error("no built-in helper");
    try {
      const dir = tempEngineDir(cleanups);
      // Test only: shows each reply of the agent, cleaned, and what is wrong with it, so a failed run explains itself.
      const inner = defaultRuntime(createProcessRunner(), home, dir);
      const seen: string[] = [];
      const runtime = (agent: Pick<Agent, "cliId">): AgentRuntime | undefined => {
        const real = inner(agent);
        if (real === undefined) return undefined;
        return {
          async *launch(request, signal) {
            let last = "";
            for await (const event of real.launch(request, signal)) {
              if (event.type === "text") last = event.text;
              if (event.type === "end") {
                const problem = readAnswer(definition, last);
                const shown = cleanCliText(last, [[home, "~/.tokama"]], 1_500);
                seen.push(`try ${seen.length + 1}: ${problem.ok ? "valid" : JSON.stringify(problem.error)}; ended ${event.outcome}; reply ${JSON.stringify(shown)}`);
              }
              yield event;
            }
          },
        };
      };
      const started = await startEngine({ dir, home, planSources: {}, runtime, approver: testApprover.publicKey });
      if (!started.ok) throw new Error(started.error.message);
      cleanups.push(() => started.value.close());
      const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
      if (!connected.ok) throw new Error(connected.error.message);
      const client = connected.value;
      cleanups.push(() => client.close());

      for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".json")).sort()) {
        const name = file.replace(/\.json$/, "");
        const sample = JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as { version: number; files: Record<string, string>; answer: unknown };
        const folder = join(root, name, "orders-api");
        for (const [path, text] of Object.entries(sample.files)) {
          mkdirSync(join(folder, path, ".."), { recursive: true });
          writeFileSync(join(folder, path), text);
        }
        const reply = await client.command({ type: "run_helper", run: { helperId: "suggest-checks", input: { path: folder } }, cloud: { accepted: "claude-code" } });
        if (!reply.ok) throw new Error(reply.error.message);
        let run: HelperRun | undefined;
        for (const deadline = Date.now() + 100_000; Date.now() < deadline && run?.state !== "done" && run?.state !== "failed"; await new Promise((resolve) => setTimeout(resolve, 300))) {
          const current = await client.query({ type: "helper_run", runId: reply.data.runId });
          if (current.ok) run = current.data.run;
        }
        process.stdout.write(`real helper ${name}: state ${run?.state}, usage ${JSON.stringify(run?.usage)}, error ${JSON.stringify(run?.error)}\nanswer ${JSON.stringify(run?.result?.value)}\n${seen.join("\n")}\n`);
        seen.length = 0;
        expect(run?.state).toBe("done");
        const commands = run?.result?.value.checks.map((check) => check.command) ?? [];
        const expected = EXPECTS[name];
        if (expected !== undefined) expect(commands.some((command) => command.startsWith(expected))).toBe(true);
        expect(readdirSync(join(home, "helper-scratch"))).toEqual([]);
        if (record && run?.result !== undefined) writeFileSync(join(FIXTURES, file), `${JSON.stringify({ version: run.helperVersion, files: sample.files, answer: run.result.value }, null, 2)}\n`);
      }
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  });
});
