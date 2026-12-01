import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AiCliAdapter, aiCliAdapters, type CliHealth, type ProcessRunner } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { aiClis, type ModelsOf, modelLists } from "./ai-clis.js";
import { KNOWN } from "./real/clis.js";
import { fakeAiCli } from "./testing/fake-ai-cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function binFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "tk-bin-"));
  dirs.push(dir);
  writeFileSync(join(dir, "claude"), "#!/bin/sh\n");
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

const READY: CliHealth = { cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" };
const NO_MODELS: ModelsOf = async () => ({ problem: "none" });
const ON = () => true;
const claudeOf = async (clis: readonly CliHealth[], env: Record<string, string | undefined> = {}, agents: { name: string; cliId: "claude-code" | "codex-cli" | "ollama" }[] = []) => {
  const result = await aiClis({ clis, agents, env, models: NO_MODELS, ownSetup: ON });
  const [first] = result.clis;
  if (first === undefined || !first.supported) throw new Error("Claude Code is not supported");
  return first;
};

describe("aiClis", () => {
  it("lists Claude Code, then Codex CLI, both supported", async () => {
    const result = await aiClis({ clis: [READY], agents: [], env: {}, models: NO_MODELS, ownSetup: ON });
    expect(result.clis.map((cli) => [cli.cliId, cli.supported])).toEqual([["claude-code", true], ["codex-cli", true]]);
  });

  it("shows the real launch arguments, how instructions are passed and the login command", async () => {
    const claude = await claudeOf([READY]);
    expect(claude.headlessArgs).toEqual(["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose"]);
    expect(claude.modelArgs).toEqual(["--model={model}"]);
    expect(claude.permissionArgs).toContain("--permission-mode=dontAsk");
    expect(claude.promptVia).toBe("stdin");
    expect(claude.roleArgs).toEqual(["--append-system-prompt={role}"]);
    expect(claude.loginCommand).toBe("claude auth login");
  });

  it("maps the health checks to a state", async () => {
    expect((await claudeOf([READY])).state).toBe("ready");
    expect(await claudeOf([{ cliId: "claude-code", installed: true, loggedIn: false, version: "2.1.331", message: "Claude Code is not logged in." }])).toMatchObject({ state: "not_logged_in", version: "2.1.331", message: "Claude Code is not logged in." });
    expect((await claudeOf([{ cliId: "claude-code", installed: false, loggedIn: false, message: "Claude Code is not installed." }])).state).toBe("not_installed");
    expect((await claudeOf([{ cliId: "claude-code", installed: true, loggedIn: false, timedOut: true }])).state).toBe("no_answer");
    expect((await claudeOf([])).state).toBe("not_checked");
  });

  it("says needs_fix, with the message, for a CLI that is installed and logged in but too old or whose sandbox does not run", async () => {
    expect(await claudeOf([{ ...READY, message: "Claude Code 2.1.294 is older than 2.1.295." }])).toMatchObject({ state: "needs_fix", message: "Claude Code 2.1.294 is older than 2.1.295." });
  });

  it("finds the path on the PATH a call gets, and leaves it out when there is none", async () => {
    const dir = binFolder();
    expect((await claudeOf([READY], { PATH: dir })).path).toBe(join(dir, "claude"));
    expect(await claudeOf([READY], { PATH: "/nonexistent" })).not.toHaveProperty("path");
  });

  it("lists agents that run on Claude Code, by name", async () => {
    const claude = await claudeOf([READY], {}, [{ name: "Builder", cliId: "claude-code" }, { name: "Reviewer", cliId: "codex-cli" }, { name: "Architect", cliId: "claude-code" }]);
    expect(claude.usedBy).toEqual(["Builder", "Architect"]);
  });

  it("carries environment names only: no value of the environment reaches the answer", async () => {
    const env = { PATH: binFolder(), HOME: "/home/secret-home-sentinel", USER: "secret-user-sentinel", ANTHROPIC_API_KEY: "sk-secret-key-sentinel", SSH_AUTH_SOCK: "/secret-socket-sentinel", OPENAI_API_KEY: "sk-other-sentinel" };
    const claude = await claudeOf([READY], env);
    expect(claude.envNames).toEqual(expect.arrayContaining(["PATH", "HOME", "USER"]));
    expect(claude.envNames).not.toContain("ANTHROPIC_API_KEY");
    const text = JSON.stringify(await aiClis({ clis: [READY], agents: [], env, models: NO_MODELS, ownSetup: ON }));
    for (const secret of ["secret-home-sentinel", "secret-user-sentinel", "sk-secret-key-sentinel", "secret-socket-sentinel", "sk-other-sentinel"]) expect(text).not.toContain(secret);
  });

  it("lists Claude Code as not supported when its adapter is removed", async () => {
    const result = await aiClis({ clis: [READY], agents: [], env: {}, models: NO_MODELS, ownSetup: ON }, []);
    expect(result.clis.map((cli) => [cli.cliId, cli.supported])).toEqual([["claude-code", false], ["codex-cli", false]]);
  });

  it("lists one supported row for each adapter, and no not-supported row for a CLI that has one", async () => {
    const codex: CliHealth = { cliId: "codex-cli", installed: true, loggedIn: false, version: "0.169.0" };
    const result = await aiClis({ clis: [READY, codex], agents: [{ name: "Reviewer", cliId: "codex-cli" }], env: {}, models: NO_MODELS, ownSetup: ON }, [...aiCliAdapters.filter((adapter) => adapter.id === "claude-code"), fakeAiCli({ name: "Codex CLI" })]);
    expect(result.clis.map((cli) => [cli.cliId, cli.supported])).toEqual([["claude-code", true], ["codex-cli", true]]);
    expect(result.clis[1]).toMatchObject({ name: "Codex CLI", state: "not_logged_in", version: "0.169.0", loginCommand: "fake-cli login", command: "fake-cli", promptVia: "argument", usedBy: ["Reviewer"] });
  });

  it("names the adapters the same as the CLIs it lists without one", async () => {
    expect(aiCliAdapters.map((adapter) => adapter.id)).toEqual(["claude-code", "codex-cli"]);
    for (const adapter of aiCliAdapters) expect(adapter).toMatchObject(KNOWN[adapter.id as keyof typeof KNOWN]);
    expect((await aiClis({ clis: [], agents: [], env: {}, models: NO_MODELS, ownSetup: ON }, [])).clis).toEqual([{ supported: false, cliId: "claude-code", ...KNOWN["claude-code"] }, { supported: false, cliId: "codex-cli", ...KNOWN["codex-cli"] }]);
  });

  it("lists each CLI's own setup switch and the paths it reads", async () => {
    const [claude, codex] = (await aiClis({ clis: [READY], agents: [], env: {}, models: NO_MODELS, ownSetup: (cliId) => cliId !== "codex-cli" })).clis;
    expect(claude).toMatchObject({ ownSetup: true, ownSetupPaths: ["~/.claude/"] });
    expect(codex).toMatchObject({ ownSetup: false, ownSetupPaths: ["~/.codex/config.toml"] });
  });

  it("lists each CLI's extra environment variables as given, none by default, and keeps the default names apart", async () => {
    const rows = [{ name: "KUBECONFIG", typed: false, set: true }];
    const [claude, codex] = (await aiClis({ clis: [READY], agents: [], env: {}, models: NO_MODELS, ownSetup: ON, extraEnv: (cliId) => (cliId === "claude-code" ? rows : []) })).clis;
    expect(claude).toMatchObject({ extraEnv: rows });
    expect(codex).toMatchObject({ extraEnv: [] });
    expect(claude).toMatchObject({ envNames: expect.arrayContaining(["PATH"]) });
    expect((await claudeOf([READY])).extraEnv).toEqual([]);
  });

  it("lists no paths for an adapter that names none", async () => {
    const [row] = (await aiClis({ clis: [], agents: [], env: {}, models: NO_MODELS, ownSetup: ON }, [fakeAiCli()])).clis;
    expect(row).toMatchObject({ ownSetup: true, ownSetupPaths: [] });
  });

  it("caps the names under a CLI at the schema's limit", async () => {
    const agents = Array.from({ length: 250 }, (_, i) => ({ name: `Agent ${i}`, cliId: "claude-code" as const }));
    expect((await claudeOf([READY], {}, agents)).usedBy).toHaveLength(200);
  });

  it("lists the models of each CLI with the default, or the reason there are none", async () => {
    const models: ModelsOf = async (adapter) =>
      adapter.id === "claude-code" ? { models: [{ id: "opus", label: "Opus" }, { id: "sonnet" }], defaultModel: "sonnet", tiers: { strong: "opus", standard: "sonnet" } } : { problem: "Codex CLI did not answer." };
    const [claude, codex] = (await aiClis({ clis: [READY], agents: [], env: {}, models, ownSetup: ON })).clis;
    expect(claude).toMatchObject({ models: [{ id: "opus", label: "Opus" }, { id: "sonnet" }], defaultModel: "sonnet", tiers: { strong: "opus", standard: "sonnet" } });
    expect(claude).not.toHaveProperty("modelsProblem");
    expect(codex).toMatchObject({ models: [], tiers: {}, modelsProblem: "Codex CLI did not answer." });
    expect(codex).not.toHaveProperty("defaultModel");
  });
});

describe("modelLists", () => {
  const runner: ProcessRunner = { run: () => Promise.reject(new Error("no process runs here")) };
  /** An adapter whose models call gives each answer in turn (the last one again after that), and counts its calls. */
  const adapter = (answers: (() => ReturnType<NonNullable<AiCliAdapter["models"]>>)[]): AiCliAdapter & { readonly calls: { count: number } } => {
    const calls = { count: 0 };
    return { ...fakeAiCli(), calls, models: () => answers[Math.min(calls.count++, answers.length - 1)]!() };
  };
  const list = { models: [{ id: "m1" }], defaultModel: "m1", tiers: { standard: "m1" } };

  it("asks once for the same CLI file and version, and again when the version changes", async () => {
    const cli = adapter([async () => list]);
    const lists = modelLists(runner);
    const health: CliHealth = { cliId: "codex-cli", installed: true, loggedIn: true, version: "0.172.0" };
    expect(await lists(cli, health, "/bin/codex")).toEqual(list);
    expect(await lists(cli, health, "/bin/codex")).toEqual(list);
    expect(cli.calls.count).toBe(1);
    await lists(cli, { ...health, version: "0.173.0" }, "/bin/codex");
    expect(cli.calls.count).toBe(2);
  });

  it("does not keep a problem: the next query asks again", async () => {
    const cli = adapter([async () => ({ problem: "slow" }), async () => list]);
    const lists = modelLists(runner);
    expect(await lists(cli, undefined, undefined)).toEqual({ problem: "slow" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await lists(cli, undefined, undefined)).toEqual(list);
    expect(cli.calls.count).toBe(2);
  });

  it("gives a problem, never a throw, when the adapter throws", async () => {
    const cli = adapter([() => Promise.reject(new Error("boom"))]);
    expect(await modelLists(runner)(cli, undefined, undefined)).toEqual({ problem: expect.stringContaining("could not read the model list") });
  });

  it("does not ask a CLI that did not answer its health check", async () => {
    const cli = adapter([async () => list]);
    const answer = await modelLists(runner)(cli, { cliId: "codex-cli", installed: true, loggedIn: false, timedOut: true }, "/bin/codex");
    expect(answer).toEqual({ problem: expect.stringContaining("could not check") });
    expect(cli.calls.count).toBe(0);
  });

  it("does not start a CLI that is not installed to ask for its models", async () => {
    const cli = adapter([async () => list]);
    const answer = await modelLists(runner)(cli, { cliId: "codex-cli", installed: false, loggedIn: false }, undefined);
    expect(answer).toEqual({ problem: expect.stringContaining("not installed") });
    expect(cli.calls.count).toBe(0);
  });

  it("says so for a CLI with no model list", async () => {
    // fakeAiCli has no `models`.
    expect(await modelLists(runner)(fakeAiCli(), undefined, undefined)).toEqual({ problem: expect.stringContaining("no model list") });
  });
});
