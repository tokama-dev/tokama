import type { AiCli } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { argLine, OWN_SETUP_OFF, OWN_SETUP_OFF_LOGIN, ownSetupCost, permissionRows, stateLine, stateWords } from "./aiClisText.js";

const supported = (state: "ready" | "needs_fix" | "not_logged_in" | "not_installed" | "no_answer" | "not_checked") => ({ supported: true, state }) as unknown as AiCli;

describe("stateWords", () => {
  it("gives every state its own symbol and a word, so colour is never the only signal", () => {
    const all = [supported("ready"), supported("needs_fix"), supported("not_logged_in"), supported("not_installed"), supported("no_answer"), supported("not_checked"), { supported: false } as unknown as AiCli].map(stateWords);
    expect(new Set(all.map((words) => words.symbol)).size).toBe(6);
    expect(all.every((words) => words.word.length > 0)).toBe(true);
    expect(all.at(-1)?.word).toBe("Not supported yet");
  });
});

const CLAUDE_ARGS = ["--permission-mode=dontAsk", "--allowedTools", "Bash", "Edit(./**)", "WebFetch", "WebSearch", "--disallowedTools", "Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Read(~/.tokama/**)", "Edit(~/.tokama/**)", "EnterWorktree"];
const codexArgs = (extendsValue: string, network: boolean, search: string) => ["-c", 'approval_policy="never"', "-c", 'default_permissions="tokama"', "-c", `permissions.tokama.extends="${extendsValue}"`, "-c", 'permissions.tokama.filesystem={ "~/.tokama" = "none", "/run/tokama" = "none" }', "-c", `permissions.tokama.network.enabled=${network}`, "-c", `web_search="${search}"`];
const claude = (permissionArgs: string[]) => ({ cliId: "claude-code", name: "Claude Code", permissionArgs, ownSetupPaths: ["~/.claude/"] }) as const;
const codex = (permissionArgs: string[]) => ({ cliId: "codex-cli", name: "Codex CLI", permissionArgs, ownSetupPaths: ["~/.codex/config.toml"] }) as const;
const byKey = (rows: ReturnType<typeof permissionRows>) => Object.fromEntries(rows.map((row) => [row.key, row]));

describe("permissionRows", () => {
  it("reads the rows of Claude Code from a full-access argument list", () => {
    const rows = permissionRows(claude(CLAUDE_ARGS));
    expect(rows.map((row) => row.key)).toEqual(["shell", "edit", "web", "denied", "closed", "setup"]);
    const by = byKey(rows);
    expect(by["shell"]?.text).toBe("Any command");
    expect(by["edit"]?.text).toBe("Files in the worktree");
    expect(by["web"]?.text).toBe("On: fetch and search");
    expect(by["denied"]).toMatchObject({ mono: "git commit, git push, gh pr create, gh pr merge", text: "and moving to another worktree. A deny rule stops the plain command; a script can get around it." });
    expect(by["closed"]).toMatchObject({ mono: "~/.tokama", text: "and the engine's socket folder: no reading or editing" });
    expect(by["setup"]).toMatchObject({ label: "Your setup", mono: "~/.claude/", text: "Your settings, CLAUDE.md, hooks and skills" });
  });

  it("follows the argument list: no shell, read only, no web and no deny rule change the words", () => {
    const args = ["--permission-mode=dontAsk", "--disallowedTools", "Bash", "Read(//run/tokama/**)", "Edit(//run/tokama/**)", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];
    const by = byKey(permissionRows(claude(args)));
    expect(by["shell"]?.text).toBe("Off: no commands");
    expect(by["edit"]?.text).toBe("Off: reads only");
    expect(by["web"]?.text).toBe("Off");
    expect(by["denied"]?.text).toBe("None");
    expect(by["closed"]?.mono).toBe("/run/tokama");
  });

  it("reads Codex CLI: sandbox first, the shell inside it, web from the network and the search, no deny rules", () => {
    const rows = permissionRows(codex(codexArgs(":workspace", true, "live")));
    expect(rows.map((row) => row.key)).toEqual(["sandbox", "shell", "edit", "web", "denied", "closed", "setup"]);
    const by = byKey(rows);
    expect(by["sandbox"]?.text).toContain("workspace sandbox");
    expect(by["shell"]?.text).toBe("Any command, inside the sandbox");
    expect(by["edit"]?.text).toBe("Files in the worktree");
    expect(by["web"]?.text).toBe("On: network and live web search");
    expect(by["denied"]?.text).toBe("None. Codex CLI has no deny rules; Tokama itself does not push or open a pull request without you.");
    expect(by["closed"]).toMatchObject({ mono: "~/.tokama, /run/tokama", text: "and the engine's socket folder" });
    expect(by["setup"]).toMatchObject({ mono: "~/.codex/config.toml", text: "Your settings, AGENTS.md, hooks and skills" });
  });

  it("reads the read-only Codex profile and the web variants", () => {
    const readOnly = byKey(permissionRows(codex(codexArgs(":read-only", false, "disabled"))));
    expect(readOnly["sandbox"]?.text).toContain("read-only sandbox");
    expect(readOnly["shell"]?.text).toBe("Off");
    expect(readOnly["edit"]?.text).toBe("Off: reads only");
    expect(readOnly["web"]?.text).toBe("Off");
    expect(byKey(permissionRows(codex(codexArgs(":workspace", true, "disabled"))))["web"]?.text).toBe("On: network");
    expect(byKey(permissionRows(codex(codexArgs(":workspace", false, "live"))))["web"]?.text).toBe("On: live web search");
  });
});

describe("stateLine", () => {
  it("says installed and logged in as two facts", () => {
    expect(stateLine("ready")).toBe("Installed · Logged in");
    expect(stateLine("not_installed")).toBe("Not found");
  });
});

describe("OWN_SETUP_OFF", () => {
  it("says what Off leaves, and that a login or provider kept only in the person's own settings is skipped too", () => {
    expect(OWN_SETUP_OFF).toBe("Off: only what's in the repo.");
    expect(OWN_SETUP_OFF_LOGIN).toContain("A login or provider you set only in your own settings (an API key helper, a base URL, a custom provider) is skipped too");
  });
});

describe("ownSetupCost", () => {
  it("rounds a measure to thousands of tokens", () => {
    expect(ownSetupCost("claude-code", 11_600)).toBe("Adds about 12k tokens to an agent call on average, roughly: your recent calls of the same agents with it, less without it.");
  });

  it("writes a big measure with the shared token format, never as thousands of thousands", () => {
    expect(ownSetupCost("claude-code", 1_600_000)).toContain("Adds about 1.60M tokens");
  });

  it("names what each CLI adds when nothing was measured", () => {
    expect(ownSetupCost("claude-code", undefined)).toBe("Adds your CLAUDE.md and skills to every turn of an agent call; usually about 10k tokens a turn.");
    expect(ownSetupCost("codex-cli", undefined)).toBe("Adds your AGENTS.md and skills to every turn of an agent call; usually about 10k tokens a turn.");
  });
});

describe("argLine", () => {
  it("joins plain words and quotes a word with a space, a quote or a shell character", () => {
    expect(argLine(["-p", "--tools=Read,Glob", "--model={model}", "Edit(./**)", "Bash(git diff:*)", 'say "hi"'])).toBe('-p --tools=Read,Glob --model={model} "Edit(./**)" "Bash(git diff:*)" "say \\"hi\\""');
  });
});
