import { describe, expect, it } from "vitest";
import { AgentToolSchema, AiCliListSchema, API_VERSION, CommandSchema, parseClientMessage, parseCommandResult, parseQueryResult, WorkflowStepSchema, WorkflowStepViewSchema } from "./index.js";

describe("set_agent_tool and reset_agent", () => {
  const message = (command: unknown) => parseClientMessage({ apiVersion: API_VERSION, requestId: "r1", kind: "command", command });

  it("round-trips both commands and their replies", () => {
    for (const command of [
      { type: "set_agent_tool", agentId: "builder", cliId: "codex-cli", model: "gpt-6.2-sol" },
      { type: "reset_agent", agentId: "builder" },
    ]) expect(message(command)).toMatchObject({ ok: true, value: { command } });
    expect(parseCommandResult("set_agent_tool", { source: "agents/builder.md" })).toMatchObject({ ok: true });
    expect(parseCommandResult("reset_agent", {})).toMatchObject({ ok: true });
    expect(parseCommandResult("set_agent_tool", { source: "agents/builder.md", path: "/home/me/.tokama/agents/builder.md" }).ok).toBe(false);
  });

  it("takes no path from a client: the agent id is an id, the CLI one Tokama knows, the model short", () => {
    const parse = (fields: Record<string, unknown>) => CommandSchema.safeParse({ type: "set_agent_tool", agentId: "builder", cliId: "claude-code", model: "opus", ...fields }).success;
    expect(parse({})).toBe(true);
    for (const agentId of ["../builder", "a/b", "/etc/passwd", "Builder", "", "builder.md"]) expect(parse({ agentId })).toBe(false);
    expect(parse({ cliId: "gemini-cli" })).toBe(false);
    expect(parse({ model: "" })).toBe(false);
    expect(parse({ model: "m".repeat(101) })).toBe(false);
    expect(parse({ path: "/tmp/x.md" })).toBe(false);
    expect(CommandSchema.safeParse({ type: "reset_agent", agentId: "../x" }).success).toBe(false);
    expect(CommandSchema.safeParse({ type: "reset_agent", agentId: "builder", path: "x" }).success).toBe(false);
  });
});

describe("set_agent_limits", () => {
  const parse = (fields: Record<string, unknown>) => CommandSchema.safeParse({ type: "set_agent_limits", agentId: "builder", ...fields }).success;

  it("takes an agent id and shell, web or both as booleans, and its reply names the file", () => {
    expect(parse({ shell: false })).toBe(true);
    expect(parse({ web: true })).toBe(true);
    expect(parse({ shell: false, web: false })).toBe(true);
    expect(parseCommandResult("set_agent_limits", { source: "agents/builder.md" })).toMatchObject({ ok: true });
    expect(parseCommandResult("set_agent_limits", { source: "agents/builder.md", path: "/home/me/.tokama/agents/builder.md" }).ok).toBe(false);
  });

  it("takes no path from a client, and no value that is not a boolean", () => {
    for (const agentId of ["../builder", "a/b", "Builder", ""]) expect(parse({ agentId, shell: false })).toBe(false);
    expect(parse({ shell: "false" })).toBe(false);
    expect(parse({ shell: false, path: "/tmp/x.md" })).toBe(false);
  });
});

describe("agentTool", () => {
  it("is the CLI, its state and an optional sentence", () => {
    expect(AgentToolSchema.safeParse({ cliId: "codex-cli", state: "ready" }).success).toBe(true);
    expect(AgentToolSchema.safeParse({ cliId: "codex-cli", state: "needs_fix", problem: "Builder runs on Codex CLI 0.169.0, which is too old. Tokama needs 0.172.0 or newer." }).success).toBe(true);
    expect(AgentToolSchema.safeParse({ cliId: "codex-cli", state: "broken" }).success).toBe(false);
    expect(AgentToolSchema.safeParse({ cliId: "codex-cli", state: "ready", problem: "" }).success).toBe(false);
  });

  it("is on the step of the setup and on the step of the workflow detail", () => {
    const tool = { cliId: "claude-code", state: "not_installed", problem: "Builder runs on Claude Code, which is not installed." };
    expect(WorkflowStepSchema.parse({ name: "Fix", stage: "working", agentId: "builder", data: "none", agentTool: tool }).agentTool).toEqual(tool);
    expect(WorkflowStepViewSchema.shape.agentTool.safeParse(tool).success).toBe(true);
  });
});

describe("set_ai_cli_env", () => {
  const parse = (change: Record<string, unknown>) => CommandSchema.safeParse({ type: "set_ai_cli_env", cliId: "claude-code", ...change });

  it("takes one step: a name with or without a typed value to set, or a name to remove", () => {
    expect(parse({ set: { name: "AZURE_CONFIG_DIR", value: "~/.azure-reader" } }).success).toBe(true);
    expect(parse({ set: { name: "KUBECONFIG" } }).success).toBe(true);
    expect(parse({ set: { name: "NO_PROXY", value: "" } }).success).toBe(true);
    expect(parse({ remove: "KUBECONFIG" }).success).toBe(true);
  });

  it("takes exactly one of set and remove", () => {
    expect(parse({}).success).toBe(false);
    expect(parse({ set: { name: "A" }, remove: "A" }).success).toBe(false);
  });

  it("refuses a name that is no variable name, a value with a NUL and an unknown key", () => {
    expect(parse({ set: { name: "A=B" } }).success).toBe(false);
    expect(parse({ set: { name: "1A" } }).success).toBe(false);
    expect(parse({ remove: "A B" }).success).toBe(false);
    expect(parse({ set: { name: "A", value: "x\u0000y" } }).success).toBe(false);
    expect(parse({ set: { name: "A", secret: true } }).success).toBe(false);
    expect(parse({ vars: [{ name: "A" }] }).success).toBe(false);
  });

  it("answers with names and flags, never a value", () => {
    expect(parseCommandResult("set_ai_cli_env", { cliId: "claude-code", extraEnv: [{ name: "KUBECONFIG", typed: false, set: true }] })).toMatchObject({ ok: true });
    expect(parseCommandResult("set_ai_cli_env", { cliId: "claude-code", extraEnv: [{ name: "KUBECONFIG", typed: true, set: true, value: "x" }] }).ok).toBe(false);
  });
});

describe("ai_clis models", () => {
  const row = { supported: true, cliId: "codex-cli", name: "Codex CLI", description: "x", state: "needs_fix", message: "Too old.", loginCommand: "codex login", command: "codex", headlessArgs: [], modelArgs: [], permissionArgs: [], promptVia: "stdin", roleArgs: [], resumeArgs: [], envNames: [], extraEnv: [], ownSetup: true, ownSetupPaths: ["~/.codex/config.toml"], usedBy: [], tiers: {} };

  it("lists the models, the default, the model of each tier and the reason a list is missing; needs_fix is a state", () => {
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { id: "x" }], defaultModel: "gpt-6.2-sol", tiers: { strong: "x", standard: "gpt-6.2-sol" } }] }).success).toBe(true);
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [], modelsProblem: "Codex CLI did not answer in time." }] }).success).toBe(true);
    expect(parseQueryResult("ai_clis", { clis: [{ ...row, models: [] }] }).ok).toBe(true);
  });

  it("requires the models field, which may be empty, and refuses an unknown key in a model", () => {
    expect(AiCliListSchema.safeParse({ clis: [row] }).success).toBe(false);
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [{ id: "x", price: 1 }] }] }).success).toBe(false);
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [{ id: "" }] }] }).success).toBe(false);
  });

  it("requires the tiers field, which may be empty, and refuses an unknown tier and an empty model", () => {
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, tiers: undefined, models: [] }] }).success).toBe(false);
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [], tiers: { heavy: "x" } }] }).success).toBe(false);
    expect(AiCliListSchema.safeParse({ clis: [{ ...row, models: [], tiers: { strong: "" } }] }).success).toBe(false);
  });
});
