// @vitest-environment happy-dom
import type { AgentsListResult, AiClisResult } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { NOW, setup } from "../testing/sample.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const $$ = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

const cli = (cliId: string, name: string, over: object = {}) => ({
  supported: true,
  cliId,
  name,
  description: "A coding agent CLI.",
  state: "ready",
  version: cliId === "codex-cli" ? "0.172.0" : "2.1.332",
  loginCommand: cliId === "codex-cli" ? "codex login" : "claude auth login",
  command: cliId === "codex-cli" ? "codex" : "claude",
  headlessArgs: [],
  modelArgs: [],
  permissionArgs: [],
  promptVia: "stdin",
  roleArgs: [],
  resumeArgs: [],
  envNames: [],
  ownSetup: true,
  ownSetupPaths: [cliId === "codex-cli" ? "~/.codex/config.toml" : "~/.claude/"],
  models: cliId === "codex-cli" ? [{ id: "gpt-5-codex" }, { id: "gpt-5" }, { id: "gpt-5-mini", label: "GPT-5 mini" }, { id: "gpt-5-astra" }] : [{ id: "opus" }, { id: "sonnet" }, { id: "haiku" }],
  defaultModel: cliId === "codex-cli" ? "gpt-5-codex" : "sonnet",
  tiers: cliId === "codex-cli" ? { strong: "gpt-5-astra", standard: "gpt-5-codex" } : { strong: "opus", standard: "sonnet", light: "haiku" },
  usedBy: [],
  ...over,
});
const CLAUDE = cli("claude-code", "Claude Code");
const CODEX = cli("codex-cli", "Codex CLI");
const clisOf = (...list: object[]) => ({ clis: list }) as unknown as AiClisResult;

const agent = (id: string, name: string, over: object = {}) => ({
  id,
  name,
  cliId: "claude-code",
  model: "sonnet",
  runsOn: "cloud",
  limits: { edit: true, shell: true, web: true },
  role: "Do it.",
  roleCut: false,
  replacesBuiltin: false,
  owner: { kind: "builtin" },
  source: `builtin/${id}.md`,
  ...over,
});
const list = (...agents: object[]) => ({ agents, broken: [], problems: [] }) as unknown as AgentsListResult;

interface Setup {
  readonly agents: AgentsListResult;
  readonly clis?: AiClisResult | undefined;
  readonly command?: (command: { type: string }) => Reply;
}
const open = async ({ agents, clis = clisOf(CLAUDE, CODEX), command }: Setup) => {
  const fake = fakeBridge(CONNECTED, {
    reply: (query) => (query.type === "agents_list" ? { ok: true, data: agents } : query.type === "ai_clis" ? { ok: true, data: clis } : query.type === "setup" ? { ok: true, data: structuredClone(setup) } : undefined),
    ...(command !== undefined && { commandReply: command }),
  });
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  await click($$(".rail button").find((button) => /^Settings/.test(button.getAttribute("aria-label") ?? "")));
  return fake;
};
const toolField = () => $(".agent-field button.combobox-trigger")!;
const fields = () => $$(".agent-field").map((field) => field.querySelector(".agent-field-label")?.textContent);
const options = () => $$('[role="option"]');
const pickOption = (text: string) => click(options().find((option) => option.textContent?.includes(text)));
const detail = () => $(".agent-detail")?.textContent ?? "";
/** The switches of the open agent: what each decides, aria-checked, the word beside it, and whether it is locked. */
const switches = () => $$(".agent-detail [role='switch']").map((el) => [el.closest(".switch")?.firstElementChild?.textContent, el.getAttribute("aria-checked"), el.querySelector(".switch-word")?.textContent, (el as HTMLButtonElement).disabled]);
const shellSwitch = () => $$(".agent-detail [role='switch']")[0]!;
const webSwitch = () => $$(".agent-detail [role='switch']")[1]!;

describe("Settings > Agents: AI tool and model", () => {
  it("shows the tool and the model as two lists, with the tool's state in words, and no Runs on field", async () => {
    await open({ agents: list(agent("builder", "Builder")) });
    expect(fields().slice(0, 2)).toEqual(["AI tool", "Model"]);
    expect(fields()).not.toContain("Runs on");
    // A tool is its official icon and its name, in the button and in each row; the agent has no tool mark.
    expect(toolField().textContent).toBe("Claude Code▾");
    expect(toolField().querySelector("img.backend-mark")).not.toBeNull();
    // In the list row the tool is its icon alone, named for assistive tech; the model stays as text.
    expect($(".agent-row-line img")?.getAttribute("alt")).toBe("Claude Code");
    expect($(".agent-row-line")?.textContent?.trim()).toBe("· sonnet");
    expect($(".agent-tool-state")?.textContent).toContain("2.1.332 · ready");
    await click(toolField());
    expect(options().map((option) => option.textContent)).toEqual(["✓Claude Code2.1.332 · ready", "Codex CLI0.172.0 · ready"]);
    expect(options().every((option) => option.querySelector("img.backend-mark") !== null)).toBe(true);
  });

  it("lists the models of the tool, marks its default, and keeps a model the file names that the tool does not list", async () => {
    await open({ agents: list(agent("builder", "Builder", { model: "sonnet-preview" })) });
    await click($$(".agent-field button.combobox-trigger")[1]);
    expect(options().map((option) => option.textContent)).toEqual(["✓sonnet-preview· from the file", "opus", "sonnet· tool default", "haiku"]);
  });

  it("saves a new tool at once to the agent's file, with the tool's default model, and says so", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder")), command: () => ({ ok: true, data: { source: "agents/builder.md" } }) });
    await click(toolField());
    await pickOption("Codex CLI");
    expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "builder", cliId: "codex-cli", model: "gpt-5-codex" });
    expect($(".agent-saved")?.textContent).toContain("Saved as your own copy. The built-in Builder is unchanged. Model set to gpt-5-codex, the default of Codex CLI.");
    // What was saved shows at once, with no wait for the agents to be read again, and no Save button.
    expect(toolField().textContent).toBe("Codex CLI▾");
    expect($$("button").filter((el) => el.textContent === "Save")).toEqual([]);
  });

  describe("a built-in agent with a tier", () => {
    const toCodex = async (agents: AgentsListResult, clis = clisOf(CLAUDE, CODEX)) => {
      const fake = await open({ agents, clis, command: () => ({ ok: true, data: { source: "agents/x.md" } }) });
      await click(toolField());
      await pickOption("Codex CLI");
      return fake;
    };

    it("gets the tool's strong model for planning and review, and the save line says why", async () => {
      const fake = await toCodex(list(agent("reviewer", "Reviewer", { tier: "strong", model: "opus" })));
      expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "reviewer", cliId: "codex-cli", model: "gpt-5-astra" });
      expect($(".agent-saved")?.textContent).toContain("Saved as your own copy. The built-in Reviewer is unchanged. Model set to gpt-5-astra, Codex CLI’s model for planning and review.");
    });

    it("gets the tool's standard model for building and answering", async () => {
      const fake = await toCodex(list(agent("builder", "Builder", { tier: "standard" })));
      expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "builder", cliId: "codex-cli", model: "gpt-5-codex" });
      expect($(".agent-saved")?.textContent).toContain("Model set to gpt-5-codex, Codex CLI’s model for building and answering.");
    });

    it("gets the tool's light model for small tasks", async () => {
      const claudeOnly = cli("claude-code", "Claude Code", { tiers: { strong: "opus", standard: "sonnet", light: "haiku" } });
      const fake = await open({ agents: list(agent("scout", "Scout", { tier: "light", cliId: "codex-cli", model: "gpt-5-codex" })), clis: clisOf(claudeOnly, CODEX), command: () => ({ ok: true, data: { source: "agents/scout.md" } }) });
      await click(toolField());
      await pickOption("Claude Code");
      expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "scout", cliId: "claude-code", model: "haiku" });
      expect($(".agent-saved")?.textContent).toContain("Model set to haiku, Claude Code’s model for small tasks.");
    });

    it("gets the tool's default, said as before, when the tool has no model for its tier", async () => {
      const fake = await toCodex(list(agent("architect", "Architect", { tier: "strong" })), clisOf(CLAUDE, cli("codex-cli", "Codex CLI", { tiers: { standard: "gpt-5-codex" } })));
      expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "architect", cliId: "codex-cli", model: "gpt-5-codex" });
      expect($(".agent-saved")?.textContent).toContain("Model set to gpt-5-codex, the default of Codex CLI.");
    });

    it("gets the tool's default when the tool has no tiers at all", async () => {
      const fake = await toCodex(list(agent("reviewer", "Reviewer", { tier: "strong" })), clisOf(CLAUDE, cli("codex-cli", "Codex CLI", { tiers: {} })));
      expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "reviewer", cliId: "codex-cli", model: "gpt-5-codex" });
      expect($(".agent-saved")?.textContent).toContain("the default of Codex CLI.");
    });

    it("keeps the model list whole: any model of the tool can still be picked", async () => {
      await open({ agents: list(agent("reviewer", "Reviewer", { tier: "strong", cliId: "codex-cli", model: "gpt-5-astra" })) });
      await click($$(".agent-field button.combobox-trigger")[1]);
      expect(options().map((option) => option.textContent)).toEqual(["gpt-5-codex· tool default", "gpt-5", "GPT-5 mini", "✓gpt-5-astra"]);
    });
  });

  it("saves a new model on the same tool", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { owner: { kind: "personal" }, source: "agents/builder.md" })), command: () => ({ ok: true, data: { source: "agents/builder.md" } }) });
    await click($$(".agent-field button.combobox-trigger")[1]);
    await pickOption("haiku");
    expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_tool", agentId: "builder", cliId: "claude-code", model: "haiku" });
    expect($(".agent-saved")?.textContent).toContain("Saved.");
    expect($(".agent-saved")?.textContent).not.toContain("own copy");
  });

  it("says what went wrong in the engine's words and offers to try again, and the lists keep the file's values", async () => {
    let calls = 0;
    const fake = await open({
      agents: list(agent("builder", "Builder")),
      command: () => (++calls === 1 ? { ok: false, error: { code: "write_failed", message: "EACCES: permission denied, open '~/.tokama/agents/builder.md'" } } : { ok: true, data: { source: "agents/builder.md" } }),
    });
    await click(toolField());
    await pickOption("Codex CLI");
    expect($(".agent-save-failed")?.textContent).toContain("Could not save: EACCES: permission denied");
    expect(toolField().textContent).toBe("Claude Code▾");
    await click($(".agent-save-failed button"));
    expect(fake.command).toHaveBeenCalledTimes(2);
    expect($(".agent-save-failed")).toBeNull();
  });

  it("offers Codex CLI to an agent with the shell on or off, as the agent file says", async () => {
    await open({ agents: list(agent("builder", "Builder", { limits: { edit: true, shell: false, web: false } })) });
    await click(toolField());
    const codex = options().find((option) => option.textContent?.includes("Codex CLI"))!;
    expect(codex.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("lists a tool that is not installed, off, with its state", async () => {
    await open({ agents: list(agent("builder", "Builder")), clis: clisOf(CLAUDE, cli("codex-cli", "Codex CLI", { state: "not_installed", version: undefined })) });
    await click(toolField());
    const codex = options().find((option) => option.textContent?.includes("Codex CLI"))!;
    expect(codex.getAttribute("aria-disabled")).toBe("true");
    expect(codex.textContent).toContain("not installed");
  });

  it("says a missing tool in words with how to fix it, and changes nothing by itself", async () => {
    const fake = await open({ agents: list(agent("architect", "Architect", { limits: { edit: false, shell: true, web: false } })), clis: clisOf(cli("claude-code", "Claude Code", { state: "not_installed", version: undefined }), CODEX) });
    expect($(".agent-tool-state")?.textContent).toBe("✕ Claude Code is not installed. Steps that Architect runs can’t start.");
    expect($(".agent-fix a")?.getAttribute("href")).toBe("https://tokama.dev/docs/install-claude-code");
    expect($(".agent-row-line")?.textContent?.replace(/\s+/g, " ")).toContain("✕ · sonnet");
    expect($(".agent-row-line img")?.getAttribute("alt")).toBe("Claude Code");
    expect(fake.command).not.toHaveBeenCalled();
  });

  it("gives a logged-out tool its login command to copy", async () => {
    await open({ agents: list(agent("builder", "Builder", { cliId: "codex-cli", model: "gpt-5" })), clis: clisOf(CLAUDE, cli("codex-cli", "Codex CLI", { state: "not_logged_in" })) });
    expect($(".agent-tool-state")?.textContent).toContain("Codex CLI is logged out.");
    expect($(".agent-fix code")?.textContent).toBe("codex login");
  });

  it("says Files, Shell and Web from the agent file, and carries no note for an agent that edits on Codex CLI", async () => {
    await open({ agents: list(agent("builder", "Builder", { cliId: "codex-cli", model: "gpt-5-codex" }), agent("reviewer", "Reviewer", { cliId: "codex-cli", model: "gpt-5", limits: { edit: false, shell: false, web: false } })) });
    expect($(".agent-row-line .cx-mark")).toBeNull();
    // The list says what is off: Reviewer has no shell and no web, and on Codex CLI that earns the warning mark.
    const lineOf = (name: string) => $$(".agent-row").find((row) => row.textContent?.includes(name))!.querySelector(".agent-row-line")!;
    expect([...lineOf("Reviewer").querySelectorAll(".pill")].map((el) => el.textContent)).toEqual(["no shell", "no web"]);
    expect(lineOf("Reviewer").querySelector(".agent-row-warn")?.getAttribute("aria-label")).toBe("Codex CLI can't turn its shell off. This agent will run with shell on.");
    expect(lineOf("Builder").querySelector(".pill")).toBeNull();
    expect(lineOf("Builder").querySelector(".agent-row-warn")).toBeNull();
    expect($(".agent-tool-row .cx-bang")).toBeNull();
    // One heading over Files, Shell, Web and MCP servers says whose rules they are.
    const fields = $$(".agent-field").map((field) => field.textContent ?? "");
    const heading = fields.findIndex((text) => text.startsWith("What this agent may do"));
    expect(fields[heading]).toBe("What this agent may doTokama’s rules for this agent. Your AI CLI setup (Settings › AI CLIs) does not change them.");
    expect(fields[heading + 1]?.startsWith("Files")).toBe(true);
    expect(switches()).toEqual([["Runs commands with your access", "true", "On", true], ["Searches and opens web pages", "true", "On", false], [CODEX_SERVERS, "true", "On", false]]);
    await click($$(".agent-row").find((row) => row.textContent?.includes("Reviewer")));
    expect($$(".agent-field").find((field) => field.textContent?.startsWith("Files"))?.textContent).toContain("Read-only");
    expect(switches()).toEqual([["Runs commands with your access", "true", "On", true], ["Searches and opens web pages", "false", "Off", false], [CODEX_SERVERS, "true", "On", false]]);
  });

  it("turns both lists off for an agent a repo shares, and names the file to change", async () => {
    const fake = await open({ agents: list(agent("orders-builder", "Orders builder", { owner: { kind: "repo", repoId: "orders-api" }, source: "orders-api/.tokama/agents/orders-builder.md" })) });
    expect($$(".agent-field button.combobox-trigger")).toEqual([]);
    expect(detail()).toContain("Shared in orders-api. Tokama never changes files in a repo: set runs_on and model in .tokama/agents/orders-builder.md there.");
    expect(fake.command).not.toHaveBeenCalled();
  });

  it("shows a local model's tool and model as text only", async () => {
    await open({ agents: list(agent("local", "Local investigator", { cliId: "ollama", drivenBy: "claude-code", model: "qwen3-coder:30b", runsOn: "local" })), clis: clisOf(CLAUDE, CODEX, cli("ollama", "Ollama", { models: [] })) });
    expect($$(".agent-field button.combobox-trigger")).toEqual([]);
    expect(detail()).toContain("This agent runs a local model.");
  });

  it("says when the model list could not be read, shows the model as text, and checks again on request", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { cliId: "codex-cli", model: "gpt-5" })), clis: clisOf(CLAUDE, cli("codex-cli", "Codex CLI", { models: [], defaultModel: undefined, modelsProblem: "codex printed something Tokama did not understand." })) });
    expect($$(".agent-field button.combobox-trigger")).toHaveLength(1);
    expect(detail()).toContain("Could not read the models of Codex CLI. codex printed something Tokama did not understand.");
    const before = fake.query.mock.calls.filter(([q]) => q.type === "ai_clis").length;
    await click($$(".agent-field button").find((button) => button.textContent === "Check again"));
    expect(fake.query.mock.calls.filter(([q]) => q.type === "ai_clis").length).toBe(before + 1);
    expect(fake.query.mock.calls.map(([q]) => q).filter((q) => q.type === "ai_clis").at(-1)).toEqual({ type: "ai_clis", fresh: true });
  });

  it("offers Reset to built-in on a personal copy of a built-in, asks once, and removes only that file", async () => {
    const fake = await open({ agents: list(agent("architect", "Architect", { owner: { kind: "personal" }, replacesBuiltin: true, source: "agents/architect.md" })), command: () => ({ ok: true, data: {} }) });
    await click($$(".agent-stored button").find((button) => button.textContent === "Reset to built-in"));
    expect($(".agent-stored")?.textContent).toContain("Remove your copy of Architect?");
    expect(fake.command).not.toHaveBeenCalled();
    await click($$(".agent-stored button").find((button) => button.textContent === "Remove it"));
    expect(fake.command).toHaveBeenCalledWith({ type: "reset_agent", agentId: "architect" });
  });

  it("keeps Reset to built-in off while a save runs, so the two cannot overlap", async () => {
    const fake = await open({ agents: list(agent("architect", "Architect", { owner: { kind: "personal" }, replacesBuiltin: true, source: "agents/architect.md" })), command: () => ({ ok: true, data: {} }) });
    let finish: (reply: Reply) => void = () => undefined;
    fake.command.mockImplementationOnce(() => new Promise<Reply>((resolve) => (finish = resolve)));
    const reset = () => $$(".agent-stored button").find((button) => button.textContent === "Reset to built-in") as HTMLButtonElement;
    expect(reset().disabled).toBe(false);
    await click(toolField());
    await pickOption("Codex CLI");
    expect(reset().disabled).toBe(true);
    await act(async () => finish({ ok: true, data: { source: "agents/architect.md" } }));
    expect(reset().disabled).toBe(false);
  });

  it("offers no Reset on a built-in that was never changed", async () => {
    await open({ agents: list(agent("architect", "Architect")) });
    expect($(".agent-reset")).toBeNull();
  });
});

const CLAUDE_SERVERS = "Your Claude Code servers. A repo’s own servers only when you started them for that repo.";
const CODEX_SERVERS = "Your Codex CLI servers. A repo’s own servers only when you started them for that repo.";

describe("Settings > Agents: MCP servers", () => {
  const saved = () => ({ ok: true, data: { source: "agents/builder.md" } }) as const;
  const mcpSwitch = () => $$(".agent-detail [role='switch']")[2] as HTMLButtonElement;

  it("turns MCP servers off and back on, each flip saved on its own, with a line that says what Off means", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { owner: { kind: "personal" }, source: "agents/builder.md" })), command: saved });
    expect(detail()).not.toContain("call no MCP server");
    // While On, one line says what a server that reads a key from the environment needs.
    expect(detail()).toContain("A server that reads a key from an environment variable needs that variable added in Settings › AI CLIs, under Environment and models.");
    await click(mcpSwitch());
    expect(fake.command).toHaveBeenLastCalledWith({ type: "set_agent_limits", agentId: "builder", mcp: false });
    expect(mcpSwitch().getAttribute("aria-checked")).toBe("false");
    expect(detail()).toContain("Steps this agent runs call no MCP server.");
    expect(detail()).not.toContain("A server that reads a key from an environment variable");
    expect($(".agent-saved")?.textContent).toContain("Saved.");
    await click(mcpSwitch());
    expect(fake.command).toHaveBeenLastCalledWith({ type: "set_agent_limits", agentId: "builder", mcp: true });
    expect(mcpSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("shows the saved choice as Off, locked, while there is no shell, and keeps the choice for when there is", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { limits: { edit: true, shell: false, web: true, mcp: true } })), command: saved });
    expect(mcpSwitch().getAttribute("aria-checked")).toBe("false");
    expect(mcpSwitch().hasAttribute("disabled")).toBe(true);
    await click(mcpSwitch());
    expect(fake.command).not.toHaveBeenCalled();
  });

  it("shows the list chip only for a choice made: not for an agent that has no shell, and for a Codex CLI agent that has one anyway", async () => {
    await open({
      agents: list(
        agent("builder", "Builder", { limits: { edit: true, shell: true, web: true, mcp: false } }),
        agent("reviewer", "Reviewer", { limits: { edit: false, shell: false, web: true, mcp: false } }),
        agent("codexer", "Codexer", { cliId: "codex-cli", model: "gpt-5-codex", limits: { edit: false, shell: false, web: true, mcp: false } }),
        agent("analyst", "Analyst"),
      ),
    });
    const chips = (name: string) => [...$$(".agent-row").find((row) => row.textContent?.includes(name))!.querySelectorAll(".pill")].map((el) => el.textContent);
    expect(chips("Builder")).toEqual(["no MCP"]);
    expect(chips("Reviewer")).toEqual(["no shell"]);
    expect(chips("Codexer")).toEqual(["no shell", "no MCP"]);
    expect(chips("Analyst")).toEqual([]);
  });
});

describe("Settings > Agents: Shell and Web", () => {
  const saved = () => ({ ok: true, data: { source: "agents/builder.md" } }) as const;

  it("turns Shell off on a Claude Code agent at once, says what is left, and sends only that switch", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder")), command: saved });
    expect(switches()).toEqual([["Runs commands with your access", "true", "On", false], ["Searches and opens web pages", "true", "On", false], [CLAUDE_SERVERS, "true", "On", false]]);
    expect($$(".agent-help").some((el) => el.textContent?.includes("Only reads"))).toBe(false);
    await click(shellSwitch());
    expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_limits", agentId: "builder", shell: false });
    expect(shellSwitch().getAttribute("aria-checked")).toBe("false");
    expect(shellSwitch().textContent).toContain("Off");
    expect(webSwitch().getAttribute("aria-checked")).toBe("true");
    // No shell, no MCP servers: the switch is Off and locked, and says why.
    expect(switches()[2]).toEqual([CLAUDE_SERVERS, "false", "Off", true]);
    expect(detail()).toContain("Needs Shell. An agent without a shell calls no MCP server.");
    expect(detail()).toContain("Only reads and edits files in the worktree. Checks still run after the step.");
    expect($(".agent-saved")?.textContent).toContain("Saved as your own copy. The built-in Builder is unchanged.");
  });

  it("says reads, not reads and edits, for a read-only agent with Shell off", async () => {
    await open({ agents: list(agent("reviewer", "Reviewer", { limits: { edit: false, shell: false, web: true } })) });
    expect(detail()).toContain("Only reads files in the worktree. Checks still run after the step.");
    expect(detail()).not.toContain("reads and edits");
  });

  it("turns Web off and back on, each flip saved on its own", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { owner: { kind: "personal" }, source: "agents/builder.md" })), command: saved });
    await click(webSwitch());
    expect(fake.command).toHaveBeenLastCalledWith({ type: "set_agent_limits", agentId: "builder", web: false });
    expect(webSwitch().getAttribute("aria-checked")).toBe("false");
    expect($(".agent-saved")?.textContent).toContain("Saved.");
    expect($(".agent-saved")?.textContent).not.toContain("own copy");
    await click(webSwitch());
    expect(fake.command).toHaveBeenLastCalledWith({ type: "set_agent_limits", agentId: "builder", web: true });
    expect(webSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("shows the list chip when Shell is off, once the agents are read again", async () => {
    await open({ agents: list(agent("builder", "Builder", { limits: { edit: true, shell: false, web: true } }), agent("reviewer", "Reviewer")) });
    const lineOf = (name: string) => $$(".agent-row").find((row) => row.textContent?.includes(name))!.querySelector(".agent-row-line")!;
    expect([...lineOf("Builder").querySelectorAll(".pill")].map((el) => el.textContent)).toEqual(["no shell"]);
    expect(lineOf("Reviewer").querySelector(".pill")).toBeNull();
  });

  it("locks the Shell switch On for a Codex CLI agent, says why, and keeps Web working", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder", { cliId: "codex-cli", model: "gpt-5-codex" })), command: saved });
    // A Codex CLI agent always has a shell, so its MCP switch always works.
    expect(switches()).toEqual([["Runs commands with your access", "true", "On", true], ["Searches and opens web pages", "true", "On", false], [CODEX_SERVERS, "true", "On", false]]);
    expect(detail()).toContain("Codex CLI can’t turn its shell off yet");
    expect($(".agent-limit-warn")).toBeNull();
    await click(shellSwitch());
    expect(fake.command).not.toHaveBeenCalled();
    await click(webSwitch());
    expect(fake.command).toHaveBeenCalledWith({ type: "set_agent_limits", agentId: "builder", web: false });
  });

  it("warns about an agent file with shell off whose tool is Codex CLI, with the switch still On", async () => {
    await open({ agents: list(agent("builder", "Builder", { cliId: "codex-cli", model: "gpt-5-codex", limits: { edit: true, shell: false, web: true } })) });
    expect($(".agent-limit-warn")?.textContent).toContain("Codex CLI can't turn its shell off. This agent will run with shell on.");
    expect(shellSwitch().getAttribute("aria-checked")).toBe("true");
    expect(shellSwitch().hasAttribute("disabled")).toBe(true);
  });

  it("locks both switches for an agent a repo shares, and names where to set them", async () => {
    const fake = await open({ agents: list(agent("orders-builder", "Orders builder", { owner: { kind: "repo", repoId: "orders-api" }, source: "orders-api/.tokama/agents/orders-builder.md", limits: { edit: true, shell: false, web: true } })), command: saved });
    expect(switches()).toEqual([["Runs commands with your access", "false", "Off", true], ["Searches and opens web pages", "true", "On", true], [CLAUDE_SERVERS, "false", "Off", true]]);
    expect(detail()).toContain("Shared in orders-api. Tokama never changes files in a repo: set shell, web and mcp in the agent file there.");
    await click(webSwitch());
    expect(fake.command).not.toHaveBeenCalled();
  });

  it("locks both switches for an agent on a local model", async () => {
    await open({ agents: list(agent("local", "Local investigator", { cliId: "ollama", drivenBy: "claude-code", model: "qwen3-coder:30b", runsOn: "local" })), clis: clisOf(CLAUDE, CODEX, cli("ollama", "Ollama", { models: [] })) });
    expect(switches().map((row) => row[3])).toEqual([true, true, true]);
    expect(detail()).toContain("This agent runs a local model. Change shell, web and mcp in the agent file");
  });

  it("says what went wrong in the engine's words, and the switch goes back to what the file says", async () => {
    await open({ agents: list(agent("builder", "Builder")), command: () => ({ ok: false, error: { code: "write_failed", message: "agents/builder.md can't be written (EACCES)." } }) });
    await click(shellSwitch());
    expect($(".agent-save-failed")?.textContent).toContain("Could not save: agents/builder.md can't be written (EACCES).");
    expect(shellSwitch().getAttribute("aria-checked")).toBe("true");
    expect($(".agent-saved")).toBeNull();
  });

  it("shows the new tool's switches as soon as the tool is saved, before the agents are read again", async () => {
    // The fake engine keeps answering with the Claude Code agent: the page has not yet read the change.
    const fake = await open({ agents: list(agent("builder", "Builder")), command: saved });
    expect(shellSwitch().hasAttribute("disabled")).toBe(false);
    await click(toolField());
    await pickOption("Codex CLI");
    expect(toolField().textContent).toBe("Codex CLI▾");
    expect(switches()[0]).toEqual(["Runs commands with your access", "true", "On", true]);
    expect(detail()).toContain("Codex CLI can’t turn its shell off yet");
    fake.command.mockClear();
    await click(shellSwitch());
    expect(fake.command).not.toHaveBeenCalled();
  });

  it("keeps the switches off while another save runs, so two writes of one file cannot overlap", async () => {
    const fake = await open({ agents: list(agent("builder", "Builder")), command: saved });
    let finish: (reply: Reply) => void = () => undefined;
    fake.command.mockImplementationOnce(() => new Promise<Reply>((resolve) => (finish = resolve)));
    await click(toolField());
    await pickOption("Codex CLI");
    expect(switches().map((row) => row[3])).toEqual([true, true, true]);
    await act(async () => finish(saved()));
    // Web and MCP servers are free again; Shell stays locked because the agent now runs on Codex CLI.
    expect(switches().map((row) => row[3])).toEqual([true, false, false]);
  });
});
