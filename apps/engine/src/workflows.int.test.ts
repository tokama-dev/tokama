// The workflows and workflow_detail queries through the real client and socket.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect, type EngineClient } from "@tokama/client";
import type { ProcessTable } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine } from "./engine.js";
import type { HealthChecks } from "./real/health.js";
import { tempEngineDir } from "./testing/helpers.js";

let cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const table: ProcessTable = { list: async () => [], bootTime: () => Date.UTC(2026, 10, 1), signalGroup: () => undefined };
const healthy: HealthChecks = async () => ({ git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }] });

async function client(options: { sample?: boolean; home?: string; dir?: string } = {}): Promise<EngineClient> {
  const dir = options.dir ?? tempEngineDir(cleanups);
  const started = await startEngine({ dir, processTable: table, checks: healthy, ...options });
  if (!started.ok) throw new Error(started.error.message);
  cleanups.push(() => started.value.close());
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000 });
  if (!connected.ok) throw new Error(connected.error.message);
  cleanups.push(() => connected.value.close());
  return connected.value;
}

describe("the workflows queries in sample mode", () => {
  it("lists the sample workflows with their problem counts", async () => {
    const reply = await (await client({ sample: true })).query({ type: "workflows" });
    expect(reply.ok && reply.data.workflows.map((entry) => [entry.ref, entry.problemCount, entry.openable])).toEqual([
      ["orders-api/plan-and-build", 0, false],
      ["checkout-web/flaky-test-fix", 2, false],
    ]);
  });

  it("gives one file in full", async () => {
    const reply = await (await client({ sample: true })).query({ type: "workflow_detail", origin: "checkout-web", file: ".tokama/workflows/flaky-test-fix.yaml" });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.data.problems.map((problem) => problem.line)).toEqual([20, 24]);
    expect(reply.data.text).toContain("agent: reviewr");
    expect(reply.data.path).toBeNull();
  });

  it("answers not_found for a file it does not have", async () => {
    const reply = await (await client({ sample: true })).query({ type: "workflow_detail", origin: "orders-api", file: ".tokama/workflows/gone.yaml" });
    expect(reply).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

const GOOD = `format: 1
name: Docs fix
uses:
  repos: edit
start:
  needs: [text, repo]
steps:
  - id: fix
    name: Fix
    agent: builder
    instructions: Fix the docs.
    done_when: checks pass
    checks: from-repo
    if_failed: retry
    max_attempts: 2
    data: repo-and-diff
finish: [commit]
`;

describe("the workflows queries in real mode", () => {
  it("serves a configured repo's workflows, valid or not, and the built-ins, with the files' paths", async () => {
    const dir = tempEngineDir(cleanups);
    const root = realpathSync(dirname(dir));
    const home = join(root, "tokama");
    const repo = join(root, "billing-api");
    mkdirSync(join(repo, ".tokama", "workflows"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, ".tokama", "workflows", "docs-fix.yaml"), GOOD);
    writeFileSync(join(repo, ".tokama", "workflows", "broken.yaml"), GOOD.replace("agent: builder", "agent: buildr"));
    writeFileSync(join(repo, ".tokama", "workflows", "asks.yaml"), GOOD.replace("needs: [text, repo]", "needs: [text, repo]\n  ask_before_cloud: true"));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${repo}\n    base_branch: main\n    checks: ["true"]\n`);
    const engine = await client({ dir, home });

    const list = await engine.query({ type: "workflows" });
    if (!list.ok) throw new Error(list.error.message);
    const byFile = new Map(list.data.workflows.map((entry) => [`${entry.origin}:${entry.file}`, entry]));
    expect(byFile.get("billing-api:.tokama/workflows/docs-fix.yaml")).toMatchObject({ ref: "billing-api/docs-fix", name: "Docs fix", problemCount: 0, openable: true });
    expect(byFile.get("billing-api:.tokama/workflows/broken.yaml")).toMatchObject({ problemCount: 1, openable: true });
    // The built-ins ship with Tokama: they load against the built-in agents and never open in an editor.
    for (const id of ["quick-fix", "plan-and-build", "review-only", "ask"]) expect(byFile.get(`builtin:builtin/${id}`), id).toMatchObject({ problemCount: 0, openable: false });

    const broken = await engine.query({ type: "workflow_detail", origin: "billing-api", file: ".tokama/workflows/broken.yaml" });
    if (!broken.ok) throw new Error(broken.error.message);
    expect(broken.data.problems).toEqual([{ line: 10, message: expect.stringContaining('"buildr"') }]);
    expect(broken.data.path).toBe(join(repo, ".tokama", "workflows", "broken.yaml"));

    // A workflow that loads but cannot start now says why.
    const asks = await engine.query({ type: "workflow_detail", origin: "billing-api", file: ".tokama/workflows/asks.yaml" });
    expect(asks.ok && asks.data.warnings).toEqual([expect.stringContaining("asks before each cloud step")]);

    // An edit shows on the next query, without a restart.
    writeFileSync(join(repo, ".tokama", "workflows", "broken.yaml"), GOOD);
    const fixed = await engine.query({ type: "workflow_detail", origin: "billing-api", file: ".tokama/workflows/broken.yaml" });
    expect(fixed.ok && fixed.data.problems).toEqual([]);
    expect(fixed.ok && fixed.data.workflow?.steps.map((step) => step.doneWhen)).toEqual(["checks pass"]);
  });

  it("says a read workflow's agent may run commands when its agent file gives it commands, as the setup's step access does", async () => {
    const dir = tempEngineDir(cleanups);
    const root = realpathSync(dirname(dir));
    const home = join(root, "tokama");
    const repo = join(root, "billing-api");
    mkdirSync(join(repo, ".tokama", "workflows"), { recursive: true });
    mkdirSync(join(home, "agents"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const readWorkflow = (agent: string) => GOOD.replace("repos: edit", "repos: read").replace("agent: builder", `agent: ${agent}`).replace("finish: [commit]", "finish: [findings]").replace("done_when: checks pass\n    checks: from-repo\n    if_failed: retry\n    max_attempts: 2", "done_when: agent finishes\n    if_failed: ask");
    writeFileSync(join(repo, ".tokama", "workflows", "with-commands.yaml"), readWorkflow("runner"));
    writeFileSync(join(repo, ".tokama", "workflows", "no-commands.yaml"), readWorkflow("architect"));
    // An agent shared by the repo, with commands of its own.
    mkdirSync(join(repo, ".tokama", "agents"), { recursive: true });
    writeFileSync(join(repo, ".tokama", "agents", "shared-runner.md"), "---\nformat: 1\nname: Shared runner\nruns_on: claude-code\nmodel: sonnet\ntools: read-only\ncommands: [node]\n---\nRun the script.\n");
    writeFileSync(join(repo, ".tokama", "workflows", "with-shared.yaml"), readWorkflow("shared-runner"));
    // One rule longer than the 200 characters the setup carries: it is cut, not dropped.
    writeFileSync(join(home, "agents", "long-runner.md"), `---\nformat: 1\nname: Long runner\nruns_on: claude-code\nmodel: sonnet\ntools: read-only\ncommands: ["node ${"x".repeat(210)}"]\n---\nRun the script.\n`);
    writeFileSync(join(repo, ".tokama", "workflows", "with-long-rule.yaml"), readWorkflow("long-runner"));
    writeFileSync(join(home, "agents", "runner.md"), "---\nformat: 1\nname: Runner\nruns_on: claude-code\nmodel: sonnet\ntools: read-only\ncommands: [node]\n---\nRun the script.\n");
    writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${repo}\n    base_branch: main\n    checks: ["true"]\n`);
    const engine = await client({ dir, home });

    const detail = async (file: string) => {
      const reply = await engine.query({ type: "workflow_detail", origin: "billing-api", file: `.tokama/workflows/${file}.yaml` });
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    };
    expect((await detail("with-commands")).problems).toEqual([]);
    expect((await detail("with-commands")).agentsRunCommands).toBe(true);
    expect((await detail("no-commands")).agentsRunCommands).toBe(false);
    expect((await detail("with-shared")).agentsRunCommands).toBe(true);
    expect((await detail("with-long-rule")).agentsRunCommands).toBe(true);
    // Each step carries what its agent may do, the same fact the tooltip on the flow shows.
    const access = (await detail("with-commands")).workflow?.steps[0]?.agentAccess;
    expect(access).toMatchObject({ name: "Runner", owner: "personal", edit: false, commands: ["node"] });
    expect((await detail("with-shared")).workflow?.steps[0]?.agentAccess).toMatchObject({ owner: "repo", repoId: "billing-api" });

    // New work reads the same fact from the step's agent access.
    const setup = await engine.query({ type: "setup" });
    if (!setup.ok) throw new Error(setup.error.message);
    const commandsOf = (ref: string) => setup.data.workflows.find((workflow) => workflow.id === ref)?.steps.map((step) => step.agentAccess?.commands ?? []);
    expect(commandsOf("billing-api/with-commands")).toEqual([["node"]]);
    expect(commandsOf("billing-api/no-commands")).toEqual([[]]);
    expect(commandsOf("billing-api/with-shared")).toEqual([["node"]]);
    const long = commandsOf("billing-api/with-long-rule");
    expect(long).toHaveLength(1);
    expect(long?.[0]).toHaveLength(1);
    expect(long?.[0]?.[0]?.length).toBeLessThanOrEqual(200);
  });
});
