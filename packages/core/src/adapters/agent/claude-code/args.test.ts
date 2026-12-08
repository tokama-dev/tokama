import { describe, expect, it } from "vitest";
import type { AgentCallRequest, ToolLimits } from "../../../kernel/ports/index.js";
import { argGroups, buildArgs, userMessage, type ClaudeArgsOptions } from "./args.js";

const FULL: ToolLimits = { edit: true, shell: true, web: true };
const NONE: ToolLimits = { edit: false, shell: false, web: false };

const request = (limits?: ToolLimits, extra: Partial<AgentCallRequest> = {}): AgentCallRequest => ({
  model: "claude-haiku-5-5",
  prompt: "hi",
  cwd: "/tmp/repo",
  ...(limits !== undefined && { limits }),
  ...extra,
});

function args(req: AgentCallRequest, options?: ClaudeArgsOptions): string[] {
  const result = buildArgs(req, options);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** The words after `flag` up to the next flag. */
function list(argv: string[], flag: string): string[] {
  const start = argv.indexOf(flag);
  if (start === -1) return [];
  const end = argv.findIndex((word, i) => i > start && word.startsWith("--"));
  return argv.slice(start + 1, end === -1 ? undefined : end);
}

const value = (argv: string[], flag: string) => argv.find((word) => word.startsWith(`${flag}=`))?.slice(flag.length + 1);

const GIT_RULES = ["Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)"];

describe("Claude Code args, agent step", () => {
  it("runs headless with stream-json in and out, the model, and dontAsk", () => {
    const argv = args(request(FULL));
    expect(argv.slice(0, 4)).toEqual(["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose"]);
    expect(value(argv, "--model")).toBe("claude-haiku-5-5");
    expect(value(argv, "--permission-mode")).toBe("dontAsk");
  });

  it("runs as the person would: no restricted mode, no tool list, no safe mode", () => {
    for (const limits of [FULL, { edit: false, shell: true, web: false }, { edit: true, shell: true, web: true }]) {
      const argv = args(request(limits, { role: "You build." }), { ownSetup: true, closedDirs: ["/run/tokama"] });
      expect(argv).not.toContain("--restricted");
      expect(args(request(limits), { ownSetup: false })).not.toContain("--restricted");
      expect(argv).not.toContain("--safe-mode");
      expect(argv.some((word) => word.startsWith("--tools"))).toBe(false);
    }
  });

  it("passes no settings of its own: the commands run without a sandbox, the deny rules are the guard", () => {
    for (const limits of [FULL, NONE, { edit: false, shell: true, web: false }]) {
      for (const ownSetup of [true, false]) expect(args(request(limits), { ownSetup }).some((word) => word.startsWith("--settings"))).toBe(false);
    }
  });

  it("allows the shell, edits in the working directory and the web when the limits say so", () => {
    expect(list(args(request(FULL)), "--allowedTools")).toEqual(["Bash", "Edit(./**)", "WebFetch", "WebSearch"]);
    expect(list(args(request({ edit: true, shell: true, web: false })), "--allowedTools")).toEqual(["Bash", "Edit(./**)"]);
    expect(list(args(request({ edit: false, shell: true, web: false })), "--allowedTools")).toEqual(["Bash"]);
    expect(list(args(request({ edit: false, shell: true, web: true })), "--allowedTools")).toEqual(["Bash", "WebFetch", "WebSearch"]);
  });

  it("denies the four commands that end an item's work when the shell is on", () => {
    const denied = list(args(request(FULL)), "--disallowedTools");
    for (const rule of GIT_RULES) expect(denied).toContain(rule);
    expect(denied).not.toContain("Bash");
  });

  it("denies Tokama's folder and each closed folder for Read and Edit, absolute ones with the double slash", () => {
    const denied = list(args(request(FULL), { tokamaHome: "/home/northwind-dev/.tokama", closedDirs: ["/run/user/1000/tokama", "/srv/orders-api-data"] }), "--disallowedTools");
    for (const dir of ["//home/northwind-dev/.tokama", "//run/user/1000/tokama", "//srv/orders-api-data"]) {
      expect(denied).toContain(`Read(${dir}/**)`);
      expect(denied).toContain(`Edit(${dir}/**)`);
    }
    const byDefault = list(args(request(FULL)), "--disallowedTools");
    expect(byDefault).toContain("Read(~/.tokama/**)");
    expect(byDefault).toContain("Edit(~/.tokama/**)");
  });

  it("closes the home folder, not the scratch folder beside it that only shares its prefix", () => {
    const denied = list(args(request(FULL, { cwd: "/home/northwind-dev/.tokama-scratch/item_a" }), { tokamaHome: "/home/northwind-dev/.tokama" }), "--disallowedTools");
    expect(denied).toContain("Read(//home/northwind-dev/.tokama/**)");
    // The rule ends in a slash before the glob, so it covers the home folder's files and nothing named `.tokama-scratch`.
    expect(denied.filter((rule) => rule.includes(".tokama-scratch"))).toEqual([]);
    expect(denied.some((rule) => rule.startsWith("Read(//home/northwind-dev/.tokama*"))).toBe(false);
  });

  it("denies EnterWorktree on every agent step", () => {
    for (const limits of [FULL, { edit: false, shell: true, web: false }]) expect(list(args(request(limits)), "--disallowedTools")).toContain("EnterWorktree");
  });

  it("denies the file-writing tools by name when the step may not edit, and not when it may", () => {
    const readOnly = list(args(request({ edit: false, shell: true, web: true })), "--disallowedTools");
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(readOnly).toContain(tool);
    expect(readOnly).not.toContain("Edit(./**)");
    const editing = list(args(request(FULL)), "--disallowedTools");
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(editing).not.toContain(tool);
  });

  it("with the shell off, uses the restricted launch: no Bash in the tool list, no git rules, no MCP servers", () => {
    const argv = args(request({ edit: true, shell: false, web: true }), { ownSetup: false });
    expect(argv).toContain("--restricted");
    expect(argv).toContain("--strict-mcp-config");
    expect(value(argv, "--tools")).toBe("Read,Glob,Grep,Edit,Write,WebFetch,WebSearch");
    expect(list(argv, "--allowedTools")).toEqual(["Edit(./**)", "WebFetch", "WebSearch"]);
    const denied = list(argv, "--disallowedTools");
    expect(denied).toEqual(["Read(~/.tokama/**)", "Edit(~/.tokama/**)"]);
    for (const rule of GIT_RULES) expect(denied).not.toContain(rule);
    expect(argv.some((word) => word.startsWith("--setting-sources"))).toBe(false);
  });

  it("with the shell off, a read-only step without web gets three read tools and the web denied, and its own folders closed", () => {
    const argv = args(request({ edit: false, shell: false, web: false }), { tokamaHome: "/home/northwind-dev/.tokama", closedDirs: ["/run/tokama"] });
    expect(value(argv, "--tools")).toBe("Read,Glob,Grep");
    expect(argv).not.toContain("--allowedTools");
    expect(list(argv, "--disallowedTools")).toEqual(["Read(//home/northwind-dev/.tokama/**)", "Edit(//home/northwind-dev/.tokama/**)", "Read(//run/tokama/**)", "Edit(//run/tokama/**)", "WebFetch", "WebSearch"]);
    expect(value(argv, "--permission-mode")).toBe("dontAsk");
  });

  it("denies WebFetch and WebSearch when the web is off, and not when it is on", () => {
    const off = list(args(request({ edit: true, shell: true, web: false })), "--disallowedTools");
    expect(off).toContain("WebFetch");
    expect(off).toContain("WebSearch");
    const on = list(args(request(FULL)), "--disallowedTools");
    expect(on).not.toContain("WebFetch");
    expect(on).not.toContain("WebSearch");
  });

  it("is read only, with no shell, by default: the restricted launch", () => {
    const argv = args(request());
    expect(argv).toContain("--restricted");
    expect(value(argv, "--tools")).toBe("Read,Glob,Grep");
    expect(argv).not.toContain("--allowedTools");
    expect(list(argv, "--disallowedTools")).toEqual(["Read(~/.tokama/**)", "Edit(~/.tokama/**)", "WebFetch", "WebSearch"]);
  });

  it("a plain call is the shell-off launch plus safe mode, and nothing else", () => {
    for (const limits of [NONE, { edit: true, shell: false, web: true }]) {
      const shellOff = args(request(limits));
      expect(args(request(limits, { plain: true }))).toEqual([...shellOff, "--safe-mode"]);
    }
  });

  it("limits the settings to the repo's own only when the person's own setup is off", () => {
    expect(args(request(FULL))).not.toContain("--setting-sources=project,local");
    expect(args(request(FULL), { ownSetup: true })).not.toContain("--setting-sources=project,local");
    expect(args(request(FULL), { ownSetup: false })).toContain("--setting-sources=project,local");
    expect(args(request(FULL), { ownSetup: false }).some((word) => word.startsWith("--setting-sources") && word !== "--setting-sources=project,local")).toBe(false);
  });

  describe("MCP servers of an agent with a shell", () => {
    const WITH_MCP: ClaudeArgsOptions = { mcp: { configFile: "/run/tokama/mcp-x/config.json", servers: ["sql", "logs"] } };

    it("take only the servers Tokama passes, whatever the person's own setup says", () => {
      for (const ownSetup of [undefined, true, false]) {
        const off = args(request(FULL), { ...(ownSetup !== undefined && { ownSetup }) });
        expect(off).toContain("--strict-mcp-config");
        expect(off.some((word) => word.startsWith("--mcp-config"))).toBe(false);
        expect(list(off, "--allowedTools").some((word) => word.startsWith("mcp__"))).toBe(false);
        const on = args(request({ ...FULL, mcp: true }), { ...WITH_MCP, ...(ownSetup !== undefined && { ownSetup }) });
        expect(on).toContain("--strict-mcp-config");
        expect(on).toContain("--mcp-config=/run/tokama/mcp-x/config.json");
        expect(list(on, "--allowedTools")).toEqual(expect.arrayContaining(["Bash", "mcp__sql", "mcp__logs"]));
      }
    });

    it("allow each tool of a connection by name, one by one, and never the whole server", () => {
      const mcp = { configFile: "/run/tokama/mcp-x/config.json", servers: ["sql"], connections: { "northwind-prod": ["list_orders", "get.order-1"], tickets: ["search"] } };
      const argv = args(request({ ...FULL, mcp: true }), { mcp });
      const allowed = list(argv, "--allowedTools");
      expect(allowed).toEqual(expect.arrayContaining(["mcp__sql", "mcp__northwind-prod__list_orders", "mcp__northwind-prod__get.order-1", "mcp__tickets__search"]));
      expect(allowed).not.toContain("mcp__northwind-prod");
      expect(allowed).not.toContain("mcp__tickets");
      expect(argv).toContain("--strict-mcp-config");
      expect(argv).toContain("--mcp-config=/run/tokama/mcp-x/config.json");
    });

    it("deny the MCP resource tools when the call has a connection, and each tool of it that is not allowed, by the name the call gives the server", () => {
      const mcp = { configFile: "/run/tokama/mcp-x/config.json", servers: ["sql"], connections: { "tk1a2b3c_northwind-prod": ["list_orders"] }, deniedTools: { "tk1a2b3c_northwind-prod": ["delete_order", "get_order"] } };
      const argv = args(request({ ...FULL, mcp: true }), { mcp });
      const denied = list(argv, "--disallowedTools");
      expect(denied).toEqual(expect.arrayContaining(["ListMcpResourcesTool", "ReadMcpResourceTool", "mcp__tk1a2b3c_northwind-prod__delete_order", "mcp__tk1a2b3c_northwind-prod__get_order"]));
      expect(list(argv, "--allowedTools")).toContain("mcp__tk1a2b3c_northwind-prod__list_orders");
      // Deny rules are a flag of their own: they come after the allowed tools, and never name an allowed tool.
      expect(denied).not.toContain("mcp__tk1a2b3c_northwind-prod__list_orders");
    });

    it("leave the MCP resource tools alone when the call has servers of the person's own and no connection", () => {
      const argv = args(request({ ...FULL, mcp: true }), { mcp: { configFile: "/run/tokama/mcp-x/config.json", servers: ["sql"] } });
      expect(list(argv, "--disallowedTools")).not.toContain("ListMcpResourcesTool");
      expect(list(argv, "--disallowedTools")).not.toContain("ReadMcpResourceTool");
    });

    it("never reach a step with no shell, or a call that answers from its prompt alone", () => {
      for (const extra of [{ limits: NONE }, { limits: { ...NONE, mcp: true }, plain: true }]) {
        const argv = args(request(extra.limits, "plain" in extra ? { plain: true } : {}), WITH_MCP);
        expect(argv.some((word) => word.startsWith("--mcp-config"))).toBe(false);
        expect(argv.some((word) => word.includes("mcp__"))).toBe(false);
        expect(argv).toContain("--strict-mcp-config");
      }
    });

    it("allow a server by name in the rules and never deny it", () => {
      const argv = args(request(FULL), WITH_MCP);
      expect(list(argv, "--disallowedTools").some((word) => word.startsWith("mcp__"))).toBe(false);
    });
  });

  it("with the shell off and the person's own setup off, adds safe mode: `--restricted` skips the settings files but not CLAUDE.md, skills or plugins", () => {
    for (const limits of [NONE, { edit: true, shell: false, web: true }]) {
      const on = args(request(limits), { ownSetup: true });
      const off = args(request(limits), { ownSetup: false });
      expect(on).not.toContain("--safe-mode");
      expect(args(request(limits))).not.toContain("--safe-mode");
      expect(off).toEqual([...on, "--safe-mode"]);
      expect(off.at(-1)).toBe("--safe-mode");
    }
    // With the shell on, the setting sources do that job and safe mode stays off.
    expect(args(request(FULL), { ownSetup: false })).not.toContain("--safe-mode");
  });

  it("appends the role to the system prompt as one value, even when it starts with a dash", () => {
    const argv = args(request(undefined, { role: "--dangerously-skip-permissions\nYou review code." }));
    expect(argv.at(-1)).toBe("--append-system-prompt=--dangerously-skip-permissions\nYou review code.");
    expect(args(request()).some((word) => word.startsWith("--append-system-prompt"))).toBe(false);
  });

  it("never passes a flag or mode that skips permission checks, for any limits and any option", () => {
    for (const limits of [FULL, NONE]) {
      for (const plain of [false, true]) {
        const req = request(plain && limits.shell ? NONE : limits, { role: "x", plain });
        for (const argv of [args(req), args(req, { ownSetup: false, closedDirs: ["/run/tokama"] })]) {
          for (const word of argv) {
            expect(word).not.toMatch(/dangerously-skip-permissions/);
            expect(word).not.toMatch(/bypassPermissions/);
            expect(word).not.toMatch(/^--permission-mode=(?!dontAsk$)/);
          }
        }
      }
    }
  });

  it("continues an earlier session with --resume=<id> after the headless flags, and only when asked to", () => {
    const argv = args(request(FULL, { resume: { sessionId: "3f2c9a10-0b4e-4c55-9d1a-7e6f5a4b3c21" } }));
    expect(argv.slice(0, 5)).toEqual(["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose", "--resume=3f2c9a10-0b4e-4c55-9d1a-7e6f5a4b3c21"]);
    expect(args(request(FULL)).some((word) => word.startsWith("--resume"))).toBe(false);
    // Only an id the CLI wrote (a UUID) continues a session: not a flag, not a session's name, not an empty word.
    for (const bad of ["--dangerously-skip-permissions", "my-session", "{session}", ""]) expect(buildArgs(request(FULL, { resume: { sessionId: bad } })).ok).toBe(false);
  });

  it("refuses a model that could be read as a flag, or an empty one", () => {
    expect(buildArgs(request(undefined, { model: "--dangerously-skip-permissions" })).ok).toBe(false);
    expect(buildArgs(request(undefined, { model: "" })).ok).toBe(false);
  });
});

describe("Claude Code args, plain call", () => {
  it("keeps the restricted launch: three read tools, no MCP servers, safe mode, Tokama's data and the web denied", () => {
    const argv = args(request(undefined, { plain: true }));
    expect(argv).toContain("--restricted");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--safe-mode");
    expect(value(argv, "--permission-mode")).toBe("dontAsk");
    expect(value(argv, "--tools")).toBe("Read,Glob,Grep");
    expect(argv).not.toContain("--allowedTools");
    expect(list(argv, "--disallowedTools")).toEqual(["Read(~/.tokama/**)", "Edit(~/.tokama/**)", "WebFetch", "WebSearch"]);
    expect(argv.some((word) => word.startsWith("--settings"))).toBe(false);
  });

  it("is the same argv whatever the own-setup option says", () => {
    const req = request(undefined, { plain: true });
    expect(args(req, { ownSetup: false })).toEqual(args(req));
    expect(args(req, { ownSetup: false }).some((word) => word.startsWith("--setting-sources"))).toBe(false);
  });

  it("adds edit and web tools only when the limits say so, and the flag ends the deny list", () => {
    const argv = args(request({ edit: true, shell: false, web: true }, { plain: true }));
    expect(value(argv, "--tools")).toBe("Read,Glob,Grep,Edit,Write,WebFetch,WebSearch");
    expect(list(argv, "--allowedTools")).toEqual(["Edit(./**)", "WebFetch", "WebSearch"]);
    expect(list(argv, "--disallowedTools")).toEqual(["Read(~/.tokama/**)", "Edit(~/.tokama/**)"]);
    expect(argv.at(-1)).toBe("--safe-mode");
  });

  it("denies an absolute Tokama folder with the double slash, which a single slash would turn project-relative", () => {
    const argv = args(request(undefined, { plain: true }), { tokamaHome: "/home/northwind-dev/.tokama" });
    expect(list(argv, "--disallowedTools")).toEqual(["Read(//home/northwind-dev/.tokama/**)", "Edit(//home/northwind-dev/.tokama/**)", "WebFetch", "WebSearch"]);
  });

  it("refuses a plain call that may run commands, because safe mode turns hooks off", () => {
    const result = buildArgs(request({ edit: false, shell: true, web: false }, { plain: true }));
    expect(result).toEqual({ ok: false, error: "a plain call cannot be allowed to run commands" });
    expect(buildArgs(request({ edit: false, shell: false, web: false }, { plain: true })).ok).toBe(true);
    expect(buildArgs(request({ edit: false, shell: true, web: false })).ok).toBe(true);
  });
});

describe("userMessage", () => {
  it("sends the prompt as one stream-json user message line", () => {
    const line = userMessage("fix the bug\nplease");
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({ type: "user", message: { role: "user", content: [{ type: "text", text: "fix the bug\nplease" }] } });
  });
});

describe("argGroups", () => {
  it("flattens in group order into the argv buildArgs returns, for every kind of limits", () => {
    for (const limits of [NONE, FULL]) {
      const req = request(limits, { role: "Be brief." });
      const options = { ownSetup: false };
      const groups = argGroups(req, options);
      const whole = buildArgs(req, options);
      if (!groups.ok || !whole.ok) throw new Error("expected both to build");
      const { headless, resume, model, permission, instructions } = groups.value;
      expect(resume).toEqual([]);
      expect([...headless, ...resume, ...model, ...permission, ...instructions]).toEqual(whole.value);
      expect(instructions).toEqual(["--append-system-prompt=Be brief."]);
      // With a shell, the call limits the settings itself; without one the restricted launch already ignores them.
      expect(permission.includes("--setting-sources=project,local")).toBe(limits.shell);
    }
  });

  it("leaves the instructions empty without a role", () => {
    const groups = argGroups(request());
    expect(groups.ok && groups.value.instructions).toEqual([]);
  });
});
