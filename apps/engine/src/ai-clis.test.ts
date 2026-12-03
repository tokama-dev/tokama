import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentCallUsage, type AiCliAdapter, aiCliAdapters, type CliHealth, type ProcessRunner } from "@tokama/core";
import { afterEach, describe, expect, it } from "vitest";
import { aiClis, type ModelsOf, modelLists, ownSetupTokens } from "./ai-clis.js";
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

describe("shellAlwaysOn", () => {
  const runtimeOf = (id: string) => {
    const adapter = aiCliAdapters.find((candidate) => candidate.id === id);
    return adapter?.createRuntime?.({ runner: {} as ProcessRunner, tokamaHome: "/nonexistent", closedDirs: [] });
  };

  it("is true for Codex CLI, which cannot take the shell away, and absent for Claude Code", () => {
    expect(runtimeOf("codex-cli")?.shellAlwaysOn).toBe(true);
    expect(runtimeOf("claude-code")?.shellAlwaysOn).toBeUndefined();
  });

  it("states the same fact as the adapter's shell-off warning, for every adapter that runs agents", () => {
    for (const adapter of aiCliAdapters) {
      if (adapter.createRuntime === undefined) continue;
      const runtime = adapter.createRuntime({ runner: {} as ProcessRunner, tokamaHome: "/nonexistent", closedDirs: [] });
      expect(adapter.shellOffWarning !== undefined, adapter.id).toBe(runtime.shellAlwaysOn === true);
    }
  });
});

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

  it("lists what the own setup adds, measured from the calls with and without it", async () => {
    const calls = [...Array.from({ length: 3 }, (_, i) => call(i, true, 22_000)), ...Array.from({ length: 3 }, (_, i) => call(i + 3, false, 10_400))];
    const [claude, codex] = (await aiClis({ clis: [READY], agents: [], env: {}, models: NO_MODELS, ownSetup: ON, calls: () => calls })).clis;
    expect(claude).toMatchObject({ ownSetupTokens: 12_000 });
    expect(codex).not.toHaveProperty("ownSetupTokens");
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

/** A completed Claude Code call whose input (plain, cache read and cache write together) is `input` tokens. */
const call = (at: number, ownSetup: boolean | undefined, input: number, outcome: AgentCallUsage["outcome"] = "completed", agentId = "builder"): AgentCallUsage => ({
  callId: `call_${at}` as AgentCallUsage["callId"],
  stepId: "build" as AgentCallUsage["stepId"],
  attempt: 1,
  agentId: agentId as AgentCallUsage["agentId"],
  cliId: "claude-code",
  model: "sonnet",
  outcome,
  startedAt: at,
  endedAt: at + 1,
  tokens: { input: 100, output: 50, cacheRead: input - 600, cacheWrite: 500 },
  ...(ownSetup !== undefined && { ownSetup }),
});

describe("ownSetupTokens", () => {
  it("is the difference of the average input, rounded to thousands", () => {
    const calls = [call(1, true, 21_000), call(2, true, 23_000), call(3, true, 22_000), call(4, false, 10_000), call(5, false, 10_500), call(6, false, 9_500)];
    expect(ownSetupTokens(calls, "claude-code")).toBe(12_000);
  });

  it("needs three calls on each side, and skips calls that did not complete or did not say", () => {
    const few = [call(1, true, 22_000), call(2, true, 22_000), call(3, false, 10_000), call(4, false, 10_000), call(5, false, 10_000)];
    expect(ownSetupTokens(few, "claude-code")).toBeUndefined();
    const noisy = [...few, call(6, true, 22_000, "failed"), call(7, undefined, 22_000)];
    expect(ownSetupTokens(noisy, "claude-code")).toBeUndefined();
  });

  it("is an average per call, so calls of different length move it: it is a rough figure, not the setup's size", () => {
    // The same 10k setup is read on every turn: 2 turns make 40k of input with the setup and 20k without; 6 turns make 120k and 60k.
    const callsOf = (turns: number) => [1, 2, 3].flatMap((at) => [call(at, true, turns * 20_000), call(at + 10, false, turns * 10_000)]);
    expect(ownSetupTokens(callsOf(2), "claude-code")).toBe(20_000);
    expect(ownSetupTokens(callsOf(6), "claude-code")).toBe(60_000);
  });

  it("sets calls of one agent against its own only: a big agent with the setup on and small agents with it off is no measure", () => {
    const builderOn = [1, 2, 3].map((at) => call(at, true, 2_000_000, "completed", "builder"));
    const askOff = [11, 12, 13].map((at) => call(at, false, 400_000, "completed", "analyst"));
    expect(ownSetupTokens([...builderOn, ...askOff], "claude-code")).toBeUndefined();
    // Where an agent has both sides, its own difference counts, and the mean of the agents' differences is the answer.
    const builderOff = [21, 22, 23].map((at) => call(at, false, 1_980_000, "completed", "builder"));
    const analystOn = [31, 32, 33].map((at) => call(at, true, 420_000, "completed", "analyst"));
    expect(ownSetupTokens([...builderOn, ...builderOff, ...askOff, ...analystOn], "claude-code")).toBe(20_000);
  });

  it("reads the newest calls only, and says nothing when the setup added less than a thousand or nothing", () => {
    const old = Array.from({ length: 10 }, (_, i) => call(i, true, 40_000));
    const recent = [...Array.from({ length: 10 }, (_, i) => call(100 + i, true, 11_000)), ...Array.from({ length: 3 }, (_, i) => call(200 + i, false, 10_000))];
    expect(ownSetupTokens([...old, ...recent], "claude-code")).toBe(1_000);
    expect(ownSetupTokens([call(1, true, 10_300), call(2, true, 10_300), call(3, true, 10_300), call(4, false, 10_000), call(5, false, 10_000), call(6, false, 10_000)], "claude-code")).toBeUndefined();
    expect(ownSetupTokens([call(1, true, 9_000), call(2, true, 9_000), call(3, true, 9_000), call(4, false, 10_000), call(5, false, 10_000), call(6, false, 10_000)], "claude-code")).toBeUndefined();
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
