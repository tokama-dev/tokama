// @vitest-environment happy-dom
import type { AiClisResult } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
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

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const type = (input: Element, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const CLAUDE = {
  supported: true,
  cliId: "claude-code",
  name: "Claude Code",
  description: "Coding agent CLI from Anthropic.",
  state: "ready",
  version: "2.1.331",
  path: "/opt/homebrew/bin/claude",
  loginCommand: "claude auth login",
  command: "claude",
  headlessArgs: ["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose"],
  modelArgs: ["--model={model}"],
  permissionArgs: ["--permission-mode=dontAsk", "--allowedTools", "Bash", "Edit(./**)", "WebFetch", "WebSearch", "--disallowedTools", "Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Read(~/.tokama/**)", "Edit(~/.tokama/**)", "EnterWorktree"],
  promptVia: "stdin",
  roleArgs: ["--append-system-prompt={role}"],
  resumeArgs: ["--resume={session}"],
  envNames: ["PATH", "HOME", "USER"],
  extraEnv: [],
  ownSetup: false,
  ownSetupPaths: ["~/.claude/"],
  usedBy: ["Architect", "Builder <b>x</b>"],
} as const;
const CODEX = {
  ...CLAUDE,
  cliId: "codex-cli",
  name: "Codex CLI",
  description: "Coding agent CLI from OpenAI.",
  version: "0.172.0",
  command: "codex",
  loginCommand: "codex login",
  permissionArgs: ["-c", 'approval_policy="never"', "-c", 'default_permissions="tokama"', "-c", 'permissions.tokama.extends=":workspace"', "-c", 'permissions.tokama.filesystem={"~/.tokama"="none"}', "-c", "permissions.tokama.network.enabled=true", "-c", 'web_search="live"'],
  ownSetupPaths: ["~/.codex/config.toml"],
  usedBy: [],
} as const;
const OTHERS = [
  { supported: false, cliId: "codex-cli", name: "Codex CLI", description: "Coding agent CLI from OpenAI." },
] as const;
const answer = (claude: object = CLAUDE) => ({ clis: [claude, ...OTHERS] }) as unknown as AiClisResult;

const withClis = (reply: (n: number) => Reply = () => ({ ok: true, data: answer() }), commandReply?: (command: { type: string }) => Reply) => {
  let calls = 0;
  const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "ai_clis" ? reply(++calls) : query.type === "setup" ? { ok: true, data: structuredClone(setup) } : undefined), ...(commandReply !== undefined && { commandReply }) });
  return { ...fake, calls: () => calls, forget: () => void (calls = 0) };
};
const open = async (fake: { bridge: TokamaBridge; forget?: () => void }) => {
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  await click($$(".rail button").find((button) => /^Settings/.test(button.getAttribute("aria-label") ?? "")));
  // Settings opens on Agents, which reads the tools too: count from the AI CLIs page on.
  fake.forget?.();
  await click($$(".settings-entry").find((el) => el.textContent === "AI CLIs"));
};
const detail = () => $(".ai-cli-detail")?.textContent ?? "";
const rowNames = () => $$(".ai-cli-row-name").map((el) => el.textContent);

describe("Settings > AI CLIs", () => {
  it("opens from the Engine group in the settings nav and asks the engine for ai_clis", async () => {
    const fake = withClis();
    await open(fake);
    expect($('nav[aria-label="Settings"] [aria-current="page"]')?.textContent).toBe("AI CLIs");
    expect(fake.query).toHaveBeenCalledWith({ type: "ai_clis" });
    expect(rowNames()).toEqual(["Claude Code", "Codex CLI"]);
  });

  it("shows status, version and state, and hides the call until Show the command", async () => {
    await open(withClis());
    expect($(".ai-cli-head-text h2")?.textContent).toBe("Claude Code");
    expect($(".ai-cli-status")?.textContent).toContain("● Logged in");
    expect($(".ai-cli-status")?.textContent).toContain("2.1.331");
    expect(detail()).toContain("Installed · Logged in");
    expect($$(".ai-cli-env li").map((el) => el.textContent)).toEqual(["PATH", "HOME", "USER"]);
    expect(detail()).toContain("Architect · Builder <b>x</b>");
    expect($(".ai-cli-detail article b")).toBeNull();
    // The raw call is closed by default.
    for (const word of ["Found at", "Non-interactive args", "Model arg", "Permission args", "Step prompt: stdin", "--allowedTools"]) expect(detail()).not.toContain(word);
    const toggle = () => $$(".ai-cli-show")[0]!;
    expect(toggle().textContent).toContain("Show the command");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await click(toggle());
    expect(toggle().textContent).toContain("Hide the command");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(detail()).toContain("The exact call Tokama starts, as text.");
    expect(detail()).toContain("Found at /opt/homebrew/bin/claude.");
    expect(detail()).toContain("-p --input-format=stream-json --output-format=stream-json --verbose");
    expect(detail()).toContain("--model={model}");
    expect(detail()).toContain('--permission-mode=dontAsk --allowedTools Bash "Edit(./**)" WebFetch WebSearch --disallowedTools "Bash(git commit:*)"');
    expect(detail()).toContain("Tokama never adds a skip-all-permissions flag.");
    expect(detail()).toContain("Step prompt: stdin");
    expect(detail()).toContain("Agent role: argument --append-system-prompt={role}");
    await click(toggle());
    expect(detail()).not.toContain("Non-interactive args");
  });

  it("says once, above the tools, how Tokama starts the CLI and what it never does", async () => {
    await open(withClis());
    expect($$(".ai-clis-note")).toHaveLength(1);
    expect($(".ai-clis-note")?.textContent).toContain("Tokama starts your AI CLI the way you would in that folder: with your settings, and with your access.");
    expect($(".ai-clis-note")?.textContent).toContain("never commits to your branch, merges, pushes or opens a pull request without you");
    expect($(".ai-clis-note")?.textContent).toContain("It never uses a skip-all-permissions flag.");
  });

  it("lists the permission rows of Claude Code, read from its argument list", async () => {
    await open(withClis());
    const rows = $$(".ai-cli-perm-row").map((el) => [el.querySelector("dt")?.textContent, el.querySelector("dd")?.textContent]);
    expect(rows.map(([label]) => label)).toEqual(["Shell", "Edit", "Web", "Denied", "Closed", "Your setup"]);
    expect(Object.fromEntries(rows)["Shell"]).toBe("Any command");
    expect(Object.fromEntries(rows)["Denied"]).toContain("git commit, git push, gh pr create, gh pr merge and moving to another worktree.");
    expect(Object.fromEntries(rows)["Closed"]).toContain("~/.tokama and the engine's socket folder: no reading or editing");
    expect(Object.fromEntries(rows)["Your setup"]).toContain("~/.claude/ Uses your own Claude Code settings, CLAUDE.md, hooks, skills and MCP servers");
    expect(detail()).toContain("Shell off: Claude Code runs restricted, with files in the work folder only and no shell.");
    expect(detail()).toContain("Runs steps: reads, edits, runs commands, web");
    expect(detail()).toContain("Runs AI suggestions: Suggest with AI in Add repo (plain call: no tools, none of your setup)");
    expect(detail()).toContain("~/.claude/ · in the repo: .claude/ · in the repo: CLAUDE.md");
    expect(detail()).not.toContain("Holds an agent to its list of commands");
  });

  describe("the switch Your setup", () => {
    const switchEl = () => $(".ai-cli-detail [role='switch']") as HTMLButtonElement;
    const sent = (fake: { bridge: TokamaBridge }) => (fake.bridge.command as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0]);

    it("is off by default, with the word Off, and saves at once when pressed", async () => {
      const fake = withClis();
      await open(fake);
      expect(switchEl().getAttribute("aria-checked")).toBe("false");
      expect(switchEl().textContent).toContain("Off");
      expect(switchEl().getAttribute("aria-labelledby")).toBeTruthy();
      expect(detail()).toContain("Use your own Claude Code setup");
      expect(detail()).toContain("Off: Tokama's agents skip your own settings, hooks and MCP servers, and use the repo's own setup.");
      await click(switchEl());
      expect(sent(fake)).toEqual([{ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true }]);
    });

    it("shows On without the line for Off once saved, and turns off again", async () => {
      const fake = withClis(undefined, () => ({ ok: true, data: {} }));
      await open(fake);
      await click(switchEl());
      expect(switchEl().getAttribute("aria-checked")).toBe("true");
      expect(switchEl().textContent).toContain("On");
      expect(detail()).not.toContain("Off: Tokama's agents skip your own settings, hooks and MCP servers, and use the repo's own setup.");
      await click(switchEl());
      expect(sent(fake)).toEqual([
        { type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true },
        { type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: false },
      ]);
      expect(switchEl().getAttribute("aria-checked")).toBe("false");
    });

    it("keeps the state and shows the error when saving fails", async () => {
      const fake = withClis(undefined, () => ({ ok: false, error: { code: "internal", message: "disk full" } }));
      await open(fake);
      await click(switchEl());
      expect(switchEl().getAttribute("aria-checked")).toBe("false");
      expect($(".ai-cli-setup-failed")?.getAttribute("role")).toBe("alert");
      expect($(".ai-cli-setup-failed")?.textContent).toContain("Could not save that. disk full");
    });

    it("reflects what the engine says after a reload, per CLI", async () => {
      let on = false;
      const fake = withClis(() => ({ ok: true, data: { clis: [{ ...CLAUDE, ownSetup: on }, CODEX] } as unknown as AiClisResult }));
      await open(fake);
      expect(switchEl().getAttribute("aria-checked")).toBe("false");
      on = true;
      await fake.pushEvent({ type: "setup_changed" });
      expect(switchEl().getAttribute("aria-checked")).toBe("true");
      expect(detail()).not.toContain("Off: Tokama's agents skip your own settings, hooks and MCP servers, and use the repo's own setup.");
      // The other CLI keeps its own switch, still off.
      await click($$(".ai-cli-row").find((el) => el.textContent?.includes("Codex CLI")));
      expect(switchEl().getAttribute("aria-checked")).toBe("false");
      expect(detail()).toContain("Use your own Codex CLI setup");
    });

    it("says next to the switch what the own setup costs, as a note while the engine has no measure", async () => {
      await open(withClis());
      expect($(".ai-cli-setup-cost")?.textContent).toBe("Adds your CLAUDE.md, skills and MCP servers to every turn of an agent call; usually about 10k tokens a turn.");
    });

    it("says the measured cost once the engine has one", async () => {
      await open(withClis(() => ({ ok: true, data: { clis: [{ ...CLAUDE, ownSetupTokens: 11_800 }, CODEX] } as unknown as AiClisResult })));
      expect($(".ai-cli-setup-cost")?.textContent).toBe("Adds about 12k tokens to an agent call on average, roughly: your recent calls of the same agents with it, less without it.");
    });
  });

  describe("extra variables for agents", () => {
    const sent = (fake: { bridge: TokamaBridge }) => (fake.bridge.command as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0]);
    const nameInput = () => $('input[aria-label="Variable name"]')!;
    const valueInput = () => $('input[aria-label="Value (optional)"]')!;
    const addButton = () => $$(".ai-cli-extra-add button")[0] as HTMLButtonElement;
    const rows = () => $$(".ai-cli-extra-list li").map((li) => li.textContent);
    const withRows = (extraEnv: object[], commandReply: () => Reply = () => ({ ok: true, data: {} })) => withClis(() => ({ ok: true, data: answer({ ...CLAUDE, extraEnv }) }), commandReply);

    it("sits under the default names, says what it is and gives the example, and starts empty", async () => {
      await open(withClis());
      expect($(".ai-cli-env-block .ai-cli-extra")).not.toBeNull();
      expect($(".ai-cli-extra-title")?.textContent).toBe("Extra variables for agents");
      expect($(".ai-cli-extra")?.textContent).toContain("AZURE_CONFIG_DIR=~/.azure-reader gives investigations a Reader-only login");
      expect($(".ai-cli-extra")?.textContent).toContain("Without a value, Tokama passes the variable from its own environment at each launch");
      expect($(".ai-cli-extra-none")?.textContent).toBe("None. Agents get only the variables above.");
      expect($(".ai-cli-extra-list")).toBeNull();
      // The default names stay the only items of their own list.
      expect($$(".ai-cli-env li").map((el) => el.textContent)).toEqual(["PATH", "HOME", "USER"]);
    });

    it("lists each name with a word for where its value comes from, and never a value", async () => {
      await open(withRows([{ name: "AZURE_CONFIG_DIR", typed: true, set: true }, { name: "KUBECONFIG", typed: false, set: true }, { name: "HTTPS_PROXY", typed: false, set: false }]));
      expect(rows()).toEqual([
        "AZURE_CONFIG_DIRvalue setRemove",
        "KUBECONFIGfrom Tokama's environmentRemove",
        "HTTPS_PROXY! not set in Tokama's environment: nothing is passedRemove",
      ]);
    });

    it("removes a name with one command", async () => {
      const fake = withRows([{ name: "KUBECONFIG", typed: false, set: true }]);
      await open(fake);
      await click($('button[aria-label="Remove KUBECONFIG"]'));
      expect(sent(fake)).toEqual([{ type: "set_ai_cli_env", cliId: "claude-code", remove: "KUBECONFIG" }]);
    });

    it("adds a name with a typed value, then clears the fields; a blank value is left out", async () => {
      const fake = withClis(undefined, () => ({ ok: true, data: {} }));
      await open(fake);
      expect(addButton().disabled).toBe(true);
      await type(nameInput(), "AZURE_CONFIG_DIR");
      await type(valueInput(), "~/.azure-reader");
      await click(addButton());
      expect(sent(fake)).toEqual([{ type: "set_ai_cli_env", cliId: "claude-code", set: { name: "AZURE_CONFIG_DIR", value: "~/.azure-reader" } }]);
      expect((nameInput() as HTMLInputElement).value).toBe("");
      expect((valueInput() as HTMLInputElement).value).toBe("");
      await type(nameInput(), " KUBECONFIG ");
      await click(addButton());
      expect(sent(fake).at(-1)).toEqual({ type: "set_ai_cli_env", cliId: "claude-code", set: { name: "KUBECONFIG" } });
    });

    it("refuses a value of only spaces, and never turns a typed name into a name-only one", async () => {
      const fake = withRows([{ name: "AZURE_CONFIG_DIR", typed: true, set: true }]);
      await open(fake);
      await type(nameInput(), "KUBECONFIG");
      await type(valueInput(), "   ");
      await click(addButton());
      expect($(".ai-cli-extra [role='alert']")?.textContent).toContain("A value of only spaces is not accepted");
      await type(nameInput(), "AZURE_CONFIG_DIR");
      await type(valueInput(), "");
      await click(addButton());
      expect($(".ai-cli-extra [role='alert']")?.textContent).toContain("AZURE_CONFIG_DIR already has a value");
      expect(sent(fake)).toEqual([]);
    });

    it("shows the engine's reason for a name it refuses, and keeps the name typed", async () => {
      const fake = withClis(undefined, () => ({ ok: false, error: { code: "invalid_request", message: "TOKAMA_RUN_ID is one of Tokama's own variables (TOKAMA_*), which never reach an agent." } }));
      await open(fake);
      await type(nameInput(), "TOKAMA_RUN_ID");
      await click(addButton());
      expect($(".ai-cli-extra [role='alert']")?.textContent).toContain("Tokama's own variables (TOKAMA_*), which never reach an agent.");
      expect((nameInput() as HTMLInputElement).value).toBe("TOKAMA_RUN_ID");
    });

    it("keeps the fields and shows the engine's reason when saving fails", async () => {
      const fake = withClis(undefined, () => ({ ok: false, error: { code: "write_failed", message: "disk full" } }));
      await open(fake);
      await type(nameInput(), "KUBECONFIG");
      await click(addButton());
      expect($(".ai-cli-extra [role='alert']")?.textContent).toContain("Could not save that. disk full");
      expect((nameInput() as HTMLInputElement).value).toBe("KUBECONFIG");
    });

    it("shows the list of the CLI that is picked", async () => {
      const claude = { ...CLAUDE, extraEnv: [{ name: "KUBECONFIG", typed: false, set: true }] };
      await open(withClis(() => ({ ok: true, data: { clis: [claude, CODEX] } as unknown as AiClisResult })));
      await click($$(".ai-cli-row").find((el) => el.textContent?.includes("Codex CLI")));
      expect($(".ai-cli-extra-list")).toBeNull();
      expect($(".ai-cli-extra-none")).not.toBeNull();
    });
  });

  it("lists Codex as not supported yet, with a symbol and a word", async () => {
    await open(withClis());
    expect($$(".ai-cli-row-state").map((el) => [el.textContent, el.getAttribute("aria-label")])).toEqual([["●", "Logged in"], ["–", "Not supported yet"]]);
    await click($$(".ai-cli-row").find((el) => el.textContent?.includes("Codex")));
    expect($(".ai-cli-head-text h2")?.textContent).toBe("Codex CLI");
    expect($(".ai-cli-status")?.textContent).toContain("– Not supported yet");
    expect(detail()).toContain("Tokama cannot run this CLI yet.");
    expect($$(".ai-cli-row-field")).toEqual([]);
    expect($$(".ai-cli-detail button")).toEqual([]);
    expect($$(".ai-cli-detail [role='switch']")).toEqual([]);
  });

  it("says how to log in when Claude Code is not logged in, and when it is not found", async () => {
    await open(withClis(() => ({ ok: true, data: answer({ ...CLAUDE, state: "not_logged_in", message: "Claude Code is not logged in. Run `claude auth login` in a terminal, then check again." }) })));
    expect($(".ai-cli-status")?.textContent).toContain("○ Not logged in");
    expect($(".ai-cli-login")?.textContent).toBe("How to log in: run claude auth login in a terminal, then check again.");
    expect($(".ai-cli-login code")?.textContent).toBe("claude auth login");
    act(() => root.unmount());
    root = createRoot(container);
    const withoutPath: Record<string, unknown> = { ...CLAUDE };
    delete withoutPath["path"];
    await open(withClis(() => ({ ok: true, data: answer({ ...withoutPath, state: "not_installed", message: "Claude Code is not installed, or `claude` is not on the PATH." }) })));
    expect($(".ai-cli-status")?.textContent).toContain("✕ Not found");
    expect($(".ai-cli-login")?.textContent).toContain("is not installed");
    await click($(".ai-cli-show"));
    expect(detail()).toContain("Not found on the PATH Tokama passes to it.");
  });

  it("lists the permission rows of Codex CLI, read from its argument list, with its own notes and no warning", async () => {
    await open(withClis(() => ({ ok: true, data: { clis: [CLAUDE, CODEX] } as unknown as AiClisResult })));
    await click($$(".ai-cli-row").find((el) => el.textContent?.includes("Codex CLI")));
    const rows = Object.fromEntries($$(".ai-cli-perm-row").map((el) => [el.querySelector("dt")?.textContent, el.querySelector("dd")?.textContent]));
    expect(Object.keys(rows)).toEqual(["Sandbox", "Shell", "Edit", "Web", "Denied", "Closed", "Your setup"]);
    expect(rows["Sandbox"]).toBe("Codex CLI's workspace sandbox: commands write in the worktree and the temp folder, nowhere else");
    expect(rows["Shell"]).toBe("Any command, inside the sandbox");
    expect(rows["Web"]).toBe("On: network and live web search");
    expect(rows["Denied"]).toBe("None. Codex CLI has no deny rules; Tokama itself does not push or open a pull request without you.");
    expect(rows["Closed"]).toBe("~/.tokama and the engine's socket folder");
    expect(rows["Your setup"]).toContain("~/.codex/config.toml Uses your own Codex CLI settings, AGENTS.md, hooks, skills and MCP servers");
    expect(detail()).toContain("Your Codex config decides which server gets the prompt.");
    expect(detail()).toContain("Codex CLI cannot install packages into your home caches (for example ~/.npm); Tokama's setup step does the installs.");
    expect(detail()).toContain("Codex CLI cannot turn the shell off yet.");
    expect($(".ai-cli-can .cx-bang")).toBeNull();
    expect($$(".ai-cli-can-list li").map((li) => li.textContent)).toEqual(["✓Runs steps: reads, edits, runs commands, web", "✓Runs AI suggestions: Suggest with AI in Add repo (read-only sandbox, network off, your config and rules not loaded; your own ~/.codex/AGENTS.md can still be read)", "–Not yet: plan limits in Insights"]);
  });

  it("says where to install a missing tool", async () => {
    // A tool that is not installed links to its install page.
    const missing: Record<string, unknown> = { ...CODEX, state: "not_installed", message: "Codex CLI is not installed." };
    delete missing["path"];
    act(() => root.unmount());
    root = createRoot(container);
    await open(withClis(() => ({ ok: true, data: { clis: [CLAUDE, missing] } as unknown as AiClisResult })));
    await click($$(".ai-cli-row").find((el) => el.textContent?.includes("Codex CLI")));
    expect($(".ai-cli-install a")?.getAttribute("href")).toBe("https://tokama.dev/docs/install-codex-cli");
  });

  it("shows the message of a ready CLI next to Logged in, and no login line", async () => {
    const message = "Codex CLI 0.169.0 is older than 0.172.0. Update it (for example with `npm install -g @openai/codex@latest`).";
    await open(withClis(() => ({ ok: true, data: answer({ ...CLAUDE, state: "ready", message }) })));
    expect($(".ai-cli-status")?.textContent).toContain("● Logged in");
    expect($$(".ai-cli-login").map((el) => el.textContent)).toEqual([message]);
  });

  it("has no sandbox state: a CLI is Installed and Logged in, or says what is wrong", async () => {
    await open(withClis());
    expect($(".ai-cli-head")?.textContent).not.toMatch(/sandbox/i);
    expect($(".ai-cli-head")?.textContent).not.toContain("Needs a fix");
    expect(detail()).toContain("Installed · Logged in");
  });

  it("checks again: keeps the answer on screen, then shows the new one", async () => {
    const fake = withClis((n) => ({ ok: true, data: answer(n === 1 ? { ...CLAUDE, state: "not_logged_in" } : CLAUDE) }));
    await open(fake);
    expect($(".ai-cli-status")?.textContent).toContain("Not logged in");
    const asks = () => fake.query.mock.calls.map(([q]) => q).filter((q) => q.type === "ai_clis");
    expect(asks().at(-1)).toEqual({ type: "ai_clis" });
    await click($(".ai-cli-check"));
    expect(fake.calls()).toBe(2);
    // Check again asks the engine to run its checks now; the read when the page opened did not.
    expect(asks().at(-1)).toEqual({ type: "ai_clis", fresh: true });
    expect($(".ai-cli-status")?.textContent).toContain("● Logged in");
  });

  it("filters the list and says when nothing matches", async () => {
    await open(withClis());
    const filter = $('input[aria-label="Filter CLIs"]')!;
    await type(filter, "codex");
    expect(rowNames()).toEqual(["Codex CLI"]);
    expect($(".ai-cli-head-text h2")?.textContent).toBe("Codex CLI");
    await type(filter, "zzz");
    expect(rowNames()).toEqual([]);
    expect($(".ai-clis-list-pane .placeholder")?.textContent).toBe("No CLI matches");
    expect(detail()).toBe("");
  });

  it("shows a failed load with Retry, and loads again", async () => {
    const fake = withClis((n) => (n === 1 ? { ok: false, error: { code: "internal", message: "the engine failed" } } : { ok: true, data: answer() }));
    await open(fake);
    expect($(".failure")?.textContent).toContain("Could not load the AI CLIs");
    expect($(".failure .detail")?.textContent).toBe("the engine failed");
    await click($(".failure .retry"));
    expect($(".failure")).toBeNull();
    expect(rowNames()).toHaveLength(2);
  });

  it("reads the list again after a setup change", async () => {
    const fake = withClis();
    await open(fake);
    expect(fake.calls()).toBe(1);
    await fake.pushEvent({ type: "setup_changed" });
    expect(fake.calls()).toBe(2);
  });
});
