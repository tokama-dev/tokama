// The per-CLI settings over the engine API: the "Use my own setup" switch (off by default, saved at
// once, kept across a restart in real mode, read by the next agent call) and the extra
// environment variables the agents get.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { connect, type EngineClient } from "@tokama/client";
import { createProcessRunner, type ProcessRunner, type ProcessTable } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AI_CLI_SETTINGS_FILE } from "./ai-cli-settings.js";
import { startEngine } from "./engine.js";
import type { HealthChecks } from "./real/health.js";
import { tempEngineDir, testApprover, waitFor } from "./testing/helpers.js";

const SLOW = { timeout: 60_000 };

const table: ProcessTable = { list: async () => [], bootTime: () => Date.UTC(2026, 10, 1), signalGroup: () => undefined };
const healthy: HealthChecks = async () => ({ git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }] });
/** What Claude Code gets on its command line when only the repo's own setup loads, for a step with no shell (the restricted launch skips settings files but not CLAUDE.md or skills). */
const REPO_ONLY = "--safe-mode";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function open(options: Parameters<typeof startEngine>[0]): Promise<EngineClient> {
  // Turning the switch on is a consent, so the engine runs it only signed.
  const started = await startEngine({ ...options, approver: testApprover.publicKey });
  if (!started.ok) throw new Error(started.error.message);
  const connected = await connect({ dir: options.dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  const client = connected.value;
  cleanups.push(async () => {
    client.close();
    await started.value.close();
  });
  return client;
}

const rowOf = async (client: EngineClient, cliId: string) => {
  const reply = await client.query({ type: "ai_clis" });
  if (!reply.ok) throw new Error(reply.error.message);
  const row = reply.data.clis.find((cli) => cli.cliId === cliId);
  if (row === undefined || !row.supported) throw new Error(`${cliId} is not listed as supported`);
  return row;
};

describe("set_ai_cli_own_setup in sample mode", SLOW, () => {
  it("is off for each CLI at first, with the paths the CLI reads of the person's own setup", async () => {
    const client = await open({ dir: tempEngineDir(cleanups), sample: true });
    expect(await rowOf(client, "claude-code")).toMatchObject({ ownSetup: false, ownSetupPaths: ["~/.claude/"] });
    expect(await rowOf(client, "codex-cli")).toMatchObject({ ownSetup: false, ownSetupPaths: ["~/.codex/config.toml"] });
  });

  it("sets one CLI on and off again, and leaves the other alone", async () => {
    const client = await open({ dir: tempEngineDir(cleanups), sample: true });
    expect(await client.command({ type: "set_ai_cli_own_setup", cliId: "codex-cli", ownSetup: true })).toEqual({ ok: true, data: { cliId: "codex-cli", ownSetup: true } });
    expect((await rowOf(client, "codex-cli")).ownSetup).toBe(true);
    expect((await rowOf(client, "claude-code")).ownSetup).toBe(false);
    expect(await client.command({ type: "set_ai_cli_own_setup", cliId: "codex-cli", ownSetup: false })).toEqual({ ok: true, data: { cliId: "codex-cli", ownSetup: false } });
    expect((await rowOf(client, "codex-cli")).ownSetup).toBe(false);
  });

  it("keeps the choice in memory only: a sample engine with a home folder writes nothing there", async () => {
    const root = mkdtempSync(join(tmpdir(), "tk-own-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const client = await open({ dir: tempEngineDir(cleanups), sample: true, home });
    await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true });
    expect(existsSync(join(home, AI_CLI_SETTINGS_FILE))).toBe(false);
  });

  it("refuses a CLI this engine cannot run agents on, and a name that is no CLI", async () => {
    const client = await open({ dir: tempEngineDir(cleanups), sample: true });
    const local = await client.command({ type: "set_ai_cli_own_setup", cliId: "ollama", ownSetup: true });
    expect(local).toMatchObject({ ok: false, error: { code: "not_found" } });
    const unknown = await client.command({ type: "set_ai_cli_own_setup", cliId: "gemini-cli", ownSetup: true } as never);
    expect(unknown).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const notBoolean = await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: "yes" } as never);
    expect(notBoolean).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect((await rowOf(client, "claude-code")).ownSetup).toBe(false);
  });
});

describe("set_ai_cli_own_setup in real mode", SLOW, () => {
  let root: string;
  let home: string;
  let repoPath: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tk-own-")));
    home = join(root, "home");
    repoPath = join(root, "orders-api");
    mkdirSync(home);
    mkdirSync(repoPath);
    writeFileSync(join(repoPath, "greeting.txt"), "helo world\n");
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: repoPath, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    // The engine's git reads only the repo's own config here: a bare machine (CI) has no global identity.
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${repoPath}\n    base_branch: main\n    checks: ["true"]\n`);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  });

  const realOptions = (extra: Partial<Parameters<typeof startEngine>[0]> = {}) => ({ dir: tempEngineDir(cleanups), home, processTable: table, checks: healthy, recoveryGraceMs: 0, planSources: {}, ...extra });

  it("saves the choice at once and still has it after a restart", async () => {
    const first = await open(realOptions());
    // The engine closes on its own here; the folders stay for the second one.
    const closeFirst = cleanups.pop()!;
    expect((await rowOf(first, "claude-code")).ownSetup).toBe(false);
    expect(await first.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(join(home, AI_CLI_SETTINGS_FILE), "utf8"))).toEqual({ format: 2, ownSetup: { "claude-code": true } });
    await closeFirst();

    const second = await open(realOptions());
    expect((await rowOf(second, "claude-code")).ownSetup).toBe(true);
    expect((await rowOf(second, "codex-cli")).ownSetup).toBe(false);
    await second.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: false });
    expect(JSON.parse(readFileSync(join(home, AI_CLI_SETTINGS_FILE), "utf8"))).toEqual({ format: 2, ownSetup: {} });
  });

  it("starts with every switch off when the settings file does not load, and says so in the log", async () => {
    writeFileSync(join(home, AI_CLI_SETTINGS_FILE), "{ not json");
    const lines: string[] = [];
    const client = await open(realOptions({ log: (line) => lines.push(line) }));
    expect((await rowOf(client, "claude-code")).ownSetup).toBe(false);
    expect(lines.some((line) => line.includes("AI CLI settings do not load"))).toBe(true);
    await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true });
    expect(JSON.parse(readFileSync(join(home, AI_CLI_SETTINGS_FILE), "utf8"))).toEqual({ format: 2, ownSetup: { "claude-code": true } });
  });

  it("answers write_failed and keeps the old value when the file cannot be written", async () => {
    // A folder where the file belongs: the write is refused.
    mkdirSync(join(home, AI_CLI_SETTINGS_FILE));
    const client = await open(realOptions());
    const reply = await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true });
    expect(reply).toMatchObject({ ok: false, error: { code: "write_failed" } });
    expect((await rowOf(client, "claude-code")).ownSetup).toBe(false);
  });

  it("applies a change to the next agent call: the launch of a step with no shell carries safe mode only while the switch is off", async () => {
    // A step with no shell takes the restricted launch, which is where safe mode shows.
    mkdirSync(join(home, "agents"), { recursive: true });
    writeFileSync(join(home, "agents", "builder.md"), "---\nformat: 1\nname: Builder\nruns_on: claude-code\nmodel: sonnet\ntools: edit\nshell: false\n---\nYou fix things.\n");
    const real = createProcessRunner();
    const claudeCalls: string[][] = [];
    // Claude Code never starts here: its launch is recorded and ends as a missing program. Everything else (git) runs for real.
    const runner: ProcessRunner = {
      run: async (request) => {
        if (!("argv" in request.command) || basename(request.command.argv[0] ?? "") !== "claude") return real.run(request);
        claudeCalls.push([...request.command.argv]);
        return { kind: "not-started", reason: "spawn-error", message: "claude is not installed here", code: "ENOENT" };
      },
    };
    const client = await open(realOptions({ runner }));
    const startItem = async () => {
      const reply = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Fix the greeting typo", options: { commitByItself: true } });
      if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
    };

    await startItem();
    await waitFor(() => claudeCalls.length > 0);
    expect(claudeCalls.every((argv) => argv.includes(REPO_ONLY))).toBe(true);

    await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true });
    const before = claudeCalls.length;
    await startItem();
    await waitFor(() => claudeCalls.length > before);
    expect(claudeCalls.slice(before).some((argv) => argv.includes(REPO_ONLY))).toBe(false);

    await client.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: false });
    const flipped = claudeCalls.length;
    await startItem();
    await waitFor(() => claudeCalls.slice(flipped).some((argv) => argv.includes(REPO_ONLY)));
  });

  describe("set_ai_cli_env", () => {
    const AZURE = { name: "AZURE_CONFIG_DIR", value: "~/.azure-reader" };

    const setEnv = (client: EngineClient, change: { set: { name: string; value?: string } } | { remove: string }, cliId = "claude-code") => client.command({ type: "set_ai_cli_env", cliId, ...change } as never);

    it("keeps the list in the settings file next to the switch, answers with names and flags only, and has it after a restart", async () => {
      const first = await open(realOptions({ agentEnvSource: { KUBECONFIG: "/fake/kube" } }));
      const closeFirst = cleanups.pop()!;
      expect(await setEnv(first, { set: AZURE })).toMatchObject({ ok: true });
      expect(await setEnv(first, { set: { name: "KUBECONFIG" } })).toMatchObject({ ok: true });
      expect(await setEnv(first, { set: { name: "HTTPS_PROXY" } })).toEqual({
        ok: true,
        data: { cliId: "claude-code", extraEnv: [{ name: "AZURE_CONFIG_DIR", typed: true, set: true }, { name: "KUBECONFIG", typed: false, set: true }, { name: "HTTPS_PROXY", typed: false, set: false }] },
      });
      await first.command({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true });
      expect(JSON.parse(readFileSync(join(home, AI_CLI_SETTINGS_FILE), "utf8"))).toEqual({
        format: 2,
        ownSetup: { "claude-code": true },
        env: { "claude-code": [AZURE, { name: "KUBECONFIG" }, { name: "HTTPS_PROXY" }] },
      });
      await closeFirst();

      const second = await open(realOptions({ agentEnvSource: {} }));
      const row = await rowOf(second, "claude-code");
      expect(row.extraEnv).toEqual([{ name: "AZURE_CONFIG_DIR", typed: true, set: true }, { name: "KUBECONFIG", typed: false, set: false }, { name: "HTTPS_PROXY", typed: false, set: false }]);
      expect(JSON.stringify(row)).not.toContain("azure-reader");
      expect((await rowOf(second, "codex-cli")).extraEnv).toEqual([]);
    });

    it("replaces a name where it stands, removes a name, and needs no value to be sent again for the others", async () => {
      const client = await open(realOptions({ agentEnvSource: {} }));
      await setEnv(client, { set: AZURE });
      await setEnv(client, { set: { name: "KUBECONFIG" } });
      await setEnv(client, { set: { name: "AZURE_CONFIG_DIR" } });
      expect((await rowOf(client, "claude-code")).extraEnv).toEqual([{ name: "AZURE_CONFIG_DIR", typed: false, set: false }, { name: "KUBECONFIG", typed: false, set: false }]);
      await setEnv(client, { set: { name: "KUBECONFIG", value: "/opt/kube" } });
      await setEnv(client, { remove: "AZURE_CONFIG_DIR" });
      expect((await rowOf(client, "claude-code")).extraEnv).toEqual([{ name: "KUBECONFIG", typed: true, set: true }]);
      // A name that is not there is no error.
      expect(await setEnv(client, { remove: "NOT_THERE" })).toMatchObject({ ok: true });
    });

    it("refuses Tokama's variables, the engine's own, a CLI it cannot run and a bad name, and keeps the old list", async () => {
      const client = await open(realOptions());
      await setEnv(client, { set: { name: "KUBECONFIG" } });
      for (const name of ["TOKAMA_RUN_ID", "tokama_engine_dir", "PATH", "HOME", "SSH_AUTH_SOCK"]) {
        expect(await setEnv(client, { set: { name, value: "x" } })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      }
      expect(await setEnv(client, { set: { name: "A" } }, "ollama")).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(await setEnv(client, { set: { name: "A=B" } })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(await setEnv(client, {} as never)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect((await rowOf(client, "claude-code")).extraEnv).toEqual([{ name: "KUBECONFIG", typed: false, set: false }]);
    });

    it("takes at most 30 variables", async () => {
      const client = await open(realOptions());
      for (let index = 0; index < 30; index++) expect(await setEnv(client, { set: { name: `VAR_${index}` } })).toMatchObject({ ok: true });
      expect(await setEnv(client, { set: { name: "ONE_TOO_MANY" } })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(await setEnv(client, { set: { name: "VAR_3", value: "again" } })).toMatchObject({ ok: true });
    });

    it("answers write_failed and keeps the old list when the file cannot be written", async () => {
      mkdirSync(join(home, AI_CLI_SETTINGS_FILE));
      const client = await open(realOptions());
      expect(await setEnv(client, { set: AZURE })).toMatchObject({ ok: false, error: { code: "write_failed" } });
      expect((await rowOf(client, "claude-code")).extraEnv).toEqual([]);
    });

    it("never writes a value to the engine log", async () => {
      const lines: string[] = [];
      const client = await open(realOptions({ log: (line) => lines.push(line) }));
      await setEnv(client, { set: { name: "HTTPS_PROXY", value: "http://user:hunter2@proxy.example:3128" } });
      expect(lines.some((line) => line.includes("HTTPS_PROXY"))).toBe(true);
      expect(lines.some((line) => line.includes("hunter2"))).toBe(false);
    });

    it("reaches the next agent call: the listed variables are in the call's environment with their values, a list that is gone is not, and Tokama's are never", async () => {
      mkdirSync(join(home, "agents"), { recursive: true });
      writeFileSync(join(home, "agents", "builder.md"), "---\nformat: 1\nname: Builder\nruns_on: claude-code\nmodel: sonnet\ntools: edit\nshell: false\n---\nYou fix things.\n");
      // A hand-edited file may hold a name the command refuses: the launch drops it.
      const real = createProcessRunner();
      const claudeEnvs: Record<string, string>[] = [];
      const runner: ProcessRunner = {
        run: async (request) => {
          if (!("argv" in request.command) || basename(request.command.argv[0] ?? "") !== "claude") return real.run(request);
          claudeEnvs.push({ ...request.env });
          return { kind: "not-started", reason: "spawn-error", message: "claude is not installed here", code: "ENOENT" };
        },
      };
      writeFileSync(join(home, AI_CLI_SETTINGS_FILE), JSON.stringify({ format: 1, env: { "claude-code": [{ name: "TOKAMA_RUN_ID", value: "evil" }, { name: "TOKAMA_ENGINE_DIR" }] } }));
      const client = await open(realOptions({ runner, agentEnvSource: { KUBECONFIG: "/fake/kube", TOKAMA_ENGINE_DIR: "/fake/engine" } }));
      const startItem = async () => {
        const reply = await client.command({ type: "start_item", workflowId: "builtin/quick-change", repoIds: ["orders-api"], text: "Fix the greeting typo", options: { commitByItself: true } });
        if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
      };

      await startItem();
      await waitFor(() => claudeEnvs.length > 0);
      expect(Object.keys(claudeEnvs[0]!).filter((name) => name.startsWith("TOKAMA_"))).toEqual([]);

      await setEnv(client, { set: AZURE });
      await setEnv(client, { set: { name: "KUBECONFIG" } });
      await setEnv(client, { set: { name: "NOT_IN_ENGINE_ENV" } });
      const before = claudeEnvs.length;
      await startItem();
      await waitFor(() => claudeEnvs.length > before);
      const got = claudeEnvs[before]!;
      expect({ azure: got["AZURE_CONFIG_DIR"], kube: got["KUBECONFIG"], missing: got["NOT_IN_ENGINE_ENV"] }).toEqual({ azure: `${homedir()}/.azure-reader`, kube: "/fake/kube", missing: undefined });

      await setEnv(client, { remove: "AZURE_CONFIG_DIR" });
      const emptied = claudeEnvs.length;
      await startItem();
      await waitFor(() => claudeEnvs.length > emptied);
      expect(claudeEnvs[emptied]!["AZURE_CONFIG_DIR"]).toBeUndefined();
    });
  });
});

describe("set_ai_cli_env in sample mode", SLOW, () => {
  it("keeps the list in memory, in order, and shows no value", async () => {
    const client = await open({ dir: tempEngineDir(cleanups), sample: true, agentEnvSource: {} });
    expect(await client.command({ type: "set_ai_cli_env", cliId: "codex-cli", set: { name: "KUBECONFIG", value: "~/.kube/reader" } })).toMatchObject({ ok: true });
    expect(await client.command({ type: "set_ai_cli_env", cliId: "codex-cli", set: { name: "HTTPS_PROXY" } })).toMatchObject({ ok: true });
    const row = await rowOf(client, "codex-cli");
    expect(row.extraEnv).toEqual([{ name: "KUBECONFIG", typed: true, set: true }, { name: "HTTPS_PROXY", typed: false, set: false }]);
    expect((await rowOf(client, "claude-code")).extraEnv).toEqual([]);
  });
});
