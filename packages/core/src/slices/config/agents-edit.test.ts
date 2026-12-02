import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_AGENT_FILES, loadAgents } from "./agents.js";
import { type AgentEditOptions, resetAgent, setAgentLimits, setAgentTool, withLimits, withTool } from "./agents-edit.js";

const adapters: AgentEditOptions["adapters"] = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex-cli", name: "Codex CLI" },
];

let root: string;
let home: string;
let options: AgentEditOptions;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-agents-edit-")));
  home = join(root, "tokama-home");
  mkdirSync(home);
  options = { tokamaHome: home, adapters };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const agentFile = (id: string) => join(home, "agents", `${id}.md`);
const writeAgent = (id: string, text: string) => {
  mkdirSync(join(home, "agents"), { recursive: true });
  writeFileSync(agentFile(id), text);
};
const set = (agentId: string, cliId: string, model: string) => setAgentTool(options, { agentId, cliId, model });
const mode = (path: string) => statSync(path).mode & 0o777;
/** A repo in repos.yaml with one shared agent. */
function repoWithAgent(id: string, agent: string) {
  const path = join(root, id);
  mkdirSync(join(path, ".tokama", "agents"), { recursive: true });
  writeFileSync(join(path, ".tokama", "agents", `${agent}.md`), `---\nformat: 1\nname: Shared\nruns_on: claude-code\nmodel: sonnet\ntools: edit\n---\nShared role.\n`);
  writeFileSync(join(home, "repos.yaml"), `format: 1\nrepos:\n  - id: ${id}\n    path: ${path}\n    base_branch: main\n`);
  return path;
}

const PERSONAL = `---
format: 1
name: My builder # shown in the lists
runs_on: claude-code   # the CLI
model: "sonnet"
tools: edit
icon: hammer
web: true
---
You build things.

Keep the diff small.
`;

describe("withTool", () => {
  it("changes the two lines and keeps every other byte, a comment on the line included", () => {
    const text = withTool(PERSONAL, "codex-cli", "gpt-6.2-sol");
    expect(text).toBe(PERSONAL.replace("runs_on: claude-code   # the CLI", "runs_on: codex-cli   # the CLI").replace('model: "sonnet"', "model: gpt-6.2-sol"));
  });

  it("keeps Windows line ends", () => {
    const text = withTool(PERSONAL.replaceAll("\n", "\r\n"), "codex-cli", "m");
    expect(text).toBe(PERSONAL.replaceAll("\n", "\r\n").replace("runs_on: claude-code   # the CLI", "runs_on: codex-cli   # the CLI").replace('model: "sonnet"', "model: m"));
  });

  it("gives up on a file whose lines are not the plain form, or that has a line twice, or no settings", () => {
    expect(withTool("---\nruns_on: [claude-code]\nmodel: x\n---\n", "codex-cli", "m")).toBeUndefined();
    expect(withTool("---\nruns_on: a\nruns_on: b\nmodel: x\n---\n", "codex-cli", "m")).toBeUndefined();
    expect(withTool("---\nruns_on: a\n---\n", "codex-cli", "m")).toBeUndefined();
    expect(withTool("no front matter", "codex-cli", "m")).toBeUndefined();
  });

  it("leaves a key of the same name in the role text alone", () => {
    const text = withTool("---\nruns_on: claude-code\nmodel: sonnet\n---\nmodel: keep this\nruns_on: and this\n", "codex-cli", "m");
    expect(text).toBe("---\nruns_on: codex-cli\nmodel: m\n---\nmodel: keep this\nruns_on: and this\n");
  });
});

describe("setAgentTool", () => {
  it("gives a built-in agent a full personal copy with the two values changed, mode 0600 in a 0700 folder", async () => {
    expect(await set("builder", "codex-cli", "gpt-6.2-sol")).toEqual({ ok: true, value: { source: "agents/builder.md" } });
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(BUILTIN_AGENT_FILES["builder"]!.replace("runs_on: claude-code", "runs_on: codex-cli").replace("model: sonnet", "model: gpt-6.2-sol"));
    expect(mode(agentFile("builder"))).toBe(0o600);
    expect(mode(join(home, "agents"))).toBe(0o700);
    const loaded = await loadAgents({ tokamaHome: home });
    expect(loaded.agents.find((agent) => agent.id === "builder")).toMatchObject({ cliId: "codex-cli", model: "gpt-6.2-sol", owner: { kind: "personal" }, limits: { edit: true, shell: true, web: true } });
  });

  it("changes only the runs_on and model lines of a personal file: its other keys, comments and role stay byte for byte", async () => {
    writeAgent("builder", PERSONAL);
    expect((await set("builder", "codex-cli", "gpt-6.2-sol")).ok).toBe(true);
    const after = readFileSync(agentFile("builder"), "utf8");
    const changed = after.split("\n").flatMap((line, index) => (line === PERSONAL.split("\n")[index] ? [] : [line]));
    expect(changed).toEqual(["runs_on: codex-cli   # the CLI", "model: gpt-6.2-sol"]);
    expect(after.split("\n")).toHaveLength(PERSONAL.split("\n").length);
  });

  it("can change a personal file again, and back to Claude Code", async () => {
    writeAgent("builder", PERSONAL);
    await set("builder", "codex-cli", "gpt-6.2-sol");
    expect((await set("builder", "claude-code", "opus")).ok).toBe(true);
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(PERSONAL.replace('model: "sonnet"', "model: opus"));
  });

  it("takes any model name of the allowed characters, listed or not", async () => {
    for (const model of ["opus", "claude-sonnet-4-5-20250929", "qwen3-coder:30b", "org/model-1.2", "gpt-6.3-preview"]) {
      expect(await set("architect", "claude-code", model)).toMatchObject({ ok: true });
      expect(await loadAgents({ tokamaHome: home })).toMatchObject({ agents: expect.arrayContaining([expect.objectContaining({ id: "architect", model })]) });
    }
  });

  it.each([["two words"], ["-flag"], ["a\nrunsOn: x"], ["a: b #c"], ["{a}"], ["'quoted'"], ["x#y"], ["!tag"], [""], ["a".repeat(101)], ["é"]])("refuses the model %j and writes nothing", async (model) => {
    expect(await set("builder", "codex-cli", model)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(existsSync(join(home, "agents"))).toBe(false);
  });

  it.each([["../builder"], ["a/b"], ["Builder"], [""], ["builder.md"], ["..\\x"], ["a".repeat(65)]])("refuses the agent id %j and writes nothing, in or outside the home", async (agentId) => {
    expect(await set(agentId, "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(readdirSync(root).sort()).toEqual(["tokama-home"]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("refuses an id no agent has", async () => {
    expect(await set("nobody", "codex-cli", "m")).toEqual({ ok: false, error: { code: "invalid_request", message: "No agent has the id nobody." } });
  });

  it("refuses a CLI Tokama cannot run", async () => {
    expect(await set("builder", "ollama", "qwen3")).toEqual({ ok: false, error: { code: "invalid_request", message: "Tokama cannot run agents on ollama yet." } });
    expect(await set("builder", "nonsense", "m")).toMatchObject({ ok: false });
    expect(existsSync(join(home, "agents"))).toBe(false);
  });

  it("refuses an agent a repo shares, with the repo and the file, and leaves the home alone", async () => {
    repoWithAgent("orders-api", "orders-builder");
    const result = await set("orders-builder", "codex-cli", "m");
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("shared by the repo orders-api, in .tokama/agents/orders-builder.md") } });
    expect(existsSync(join(home, "agents"))).toBe(false);
  });

  it("refuses a built-in id that a repo also shares: a personal copy would shadow the team's agent", async () => {
    repoWithAgent("orders-api", "builder");
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("shared by the repo orders-api") } });
    expect(existsSync(join(home, "agents"))).toBe(false);
  });

  it("allows the change when the personal file already replaces the repo's agent", async () => {
    repoWithAgent("orders-api", "builder");
    writeAgent("builder", PERSONAL);
    expect((await set("builder", "codex-cli", "m")).ok).toBe(true);
  });

  it("refuses a personal file that does not load, and does not touch it", async () => {
    const broken = "---\nformat: 1\nname: Builder\nruns_on: claude-code\nmodel: sonnet\ntools: everything\n---\n";
    writeAgent("builder", broken);
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("agents/builder.md doesn't load") } });
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(broken);
  });

  it("refuses a personal file that is a link, and the file behind it stays as it was", async () => {
    mkdirSync(join(home, "agents"));
    const target = join(root, "dotfiles-builder.md");
    writeFileSync(target, PERSONAL);
    symlinkSync(target, agentFile("builder"));
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("agents/builder.md is a link") } });
    expect(readFileSync(target, "utf8")).toBe(PERSONAL);
    expect(lstatSync(agentFile("builder")).isSymbolicLink()).toBe(true);
  });

  it("refuses when the agents folder is a link, for a personal file and for a built-in, and writes nothing behind it", async () => {
    const behind = join(root, "dotfiles-agents");
    mkdirSync(behind);
    symlinkSync(behind, join(home, "agents"));
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { message: expect.stringContaining("agents is a link") } });
    writeFileSync(join(behind, "reviewer.md"), PERSONAL);
    expect(await set("reviewer", "codex-cli", "m")).toMatchObject({ ok: false, error: { message: expect.stringContaining("agents is a link") } });
    expect(readdirSync(behind)).toEqual(["reviewer.md"]);
    expect(readFileSync(join(behind, "reviewer.md"), "utf8")).toBe(PERSONAL);
  });

  it("takes Codex CLI for any agent, whatever its shell and web say", async () => {
    writeAgent("builder", PERSONAL.replace("web: true", "web: false\nshell: false"));
    expect((await set("builder", "codex-cli", "m")).ok).toBe(true);
  });

  it("keeps the shell and web lines of a personal file when the CLI changes", async () => {
    writeAgent("builder", PERSONAL.replace("web: true", "web: false\nshell: false"));
    expect((await set("builder", "codex-cli", "gpt-6.2-sol")).ok).toBe(true);
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(PERSONAL.replace("web: true", "web: false\nshell: false").replace("runs_on: claude-code", "runs_on: codex-cli").replace('model: "sonnet"', "model: gpt-6.2-sol"));
    expect((await loadAgents({ tokamaHome: home })).agents.find((agent) => agent.id === "builder")?.limits).toEqual({ edit: true, shell: false, web: false, mcp: true });
  });

  it("refuses an agent that runs a local model, and one with driven_by, and says to change the file", async () => {
    writeAgent("local", "---\nformat: 1\nname: Local\nruns_on: ollama\ndriven_by: claude-code\nmodel: qwen3-coder:30b\ntools: read-only\n---\nLocal role.\n");
    expect(await set("local", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("Change its file by hand") } });
  });

  it("refuses a file whose settings are not plain lines, and leaves it as it was", async () => {
    const folded = "---\nformat: 1\nname: Builder\nruns_on: claude-code\nmodel: >\n  sonnet\ntools: edit\n---\nRole.\n";
    writeAgent("builder", folded);
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(folded);
    const flow = "---\nformat: 1\nname: Builder\nruns_on: [claude-code]\nmodel: sonnet\ntools: edit\n---\n";
    writeAgent("architect", flow);
    expect(await set("architect", "codex-cli", "m")).toMatchObject({ ok: false });
  });

  it("refuses while repos.yaml has problems, because shared agents cannot be told apart", async () => {
    writeFileSync(join(home, "repos.yaml"), "format: 1\nrepos: nonsense\n");
    expect(await set("builder", "codex-cli", "m")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("repos.yaml has problems") } });
  });

  it("leaves no temp file behind", async () => {
    await set("builder", "codex-cli", "m");
    expect(readdirSync(join(home, "agents"))).toEqual(["builder.md"]);
  });
});

describe("withLimits", () => {
  it("changes an existing line and keeps every other byte, a comment on the line included", () => {
    expect(withLimits("---\nname: A\nshell: true   # all commands\nweb: true\n---\nRole.\n", { shell: false })).toBe("---\nname: A\nshell: false   # all commands\nweb: true\n---\nRole.\n");
  });

  it("adds a line the file lacks at the end of the front matter, with the file's own line ends", () => {
    expect(withLimits("---\nname: A\n---\nRole.\n", { shell: false, web: false })).toBe("---\nname: A\nshell: false\nweb: false\n---\nRole.\n");
    expect(withLimits("---\r\nname: A\r\n---\r\nRole.\r\n", { web: false })).toBe("---\r\nname: A\r\nweb: false\r\n---\r\nRole.\r\n");
  });

  it("leaves a line it was not asked about, and a key of the same name in the role text, alone", () => {
    expect(withLimits("---\nname: A\nweb: false\n---\nshell: keep this\n", { shell: true })).toBe("---\nname: A\nweb: false\nshell: true\n---\nshell: keep this\n");
  });

  it("gives up on a line that is not the plain form, a line twice, or no front matter", () => {
    expect(withLimits("---\nshell: [true]\n---\n", { shell: false })).toBeUndefined();
    expect(withLimits("---\nshell: true\nshell: false\n---\n", { shell: false })).toBeUndefined();
    expect(withLimits("---\nname: A\n", { shell: false })).toBeUndefined();
    expect(withLimits("no front matter", { shell: false })).toBeUndefined();
  });
});

describe("setAgentLimits", () => {
  const limitsOf = async (id: string) => (await loadAgents({ tokamaHome: home })).agents.find((agent) => agent.id === id)?.limits;

  it("gives a built-in agent a personal copy with the line changed, mode 0600, and leaves the tool and model alone", async () => {
    expect(await setAgentLimits(options, { agentId: "builder", shell: false })).toEqual({ ok: true, value: { source: "agents/builder.md" } });
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(BUILTIN_AGENT_FILES["builder"]!.replace("icon: hammer\n", "icon: hammer\nshell: false\n"));
    expect(mode(agentFile("builder"))).toBe(0o600);
    const loaded = await loadAgents({ tokamaHome: home });
    expect(loaded.agents.find((agent) => agent.id === "builder")).toMatchObject({ cliId: "claude-code", model: "sonnet", owner: { kind: "personal" }, limits: { edit: true, shell: false, web: true } });
  });

  it("changes only the shell and web lines of a personal file, each on its own, and turns them back on", async () => {
    writeAgent("builder", PERSONAL);
    expect((await setAgentLimits(options, { agentId: "builder", web: false })).ok).toBe(true);
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(PERSONAL.replace("web: true", "web: false"));
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: true, web: false, mcp: true });
    expect((await setAgentLimits(options, { agentId: "builder", shell: false, web: true })).ok).toBe(true);
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: false, web: true, mcp: true });
    expect((await setAgentLimits(options, { agentId: "builder", shell: true })).ok).toBe(true);
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: true, web: true, mcp: true });
  });

  it("changes only the mcp line, adds it when the file has none, and keeps the choice while the shell is off", async () => {
    writeAgent("builder", PERSONAL);
    expect((await setAgentLimits(options, { agentId: "builder", mcp: false })).ok).toBe(true);
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(PERSONAL.replace("web: true", "web: true\nmcp: false"));
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: true, web: true, mcp: false });
    expect((await setAgentLimits(options, { agentId: "builder", shell: false })).ok).toBe(true);
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: false, web: true, mcp: false });
    expect((await setAgentLimits(options, { agentId: "builder", shell: true, mcp: true })).ok).toBe(true);
    expect(readFileSync(agentFile("builder"), "utf8")).toBe(PERSONAL.replace("web: true", "web: true\nmcp: true\nshell: true"));
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: true, web: true, mcp: true });
  });

  it("changes a Codex CLI agent's web line without touching its shell line", async () => {
    writeAgent("builder", PERSONAL.replace("runs_on: claude-code", "runs_on: codex-cli").replace("web: true", "web: true\nshell: false"));
    expect((await setAgentLimits(options, { agentId: "builder", web: false })).ok).toBe(true);
    expect(await limitsOf("builder")).toEqual({ edit: true, shell: false, web: false, mcp: true });
  });

  it("refuses a call that asks for nothing, an agent a repo shares, a local model, a bad id and an id no agent has", async () => {
    expect(await setAgentLimits(options, { agentId: "builder" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    repoWithAgent("orders-api", "orders-builder");
    expect(await setAgentLimits(options, { agentId: "orders-builder", shell: false })).toMatchObject({ ok: false, error: { message: expect.stringContaining("shared by the repo orders-api") } });
    writeAgent("local", "---\nformat: 1\nname: Local\nruns_on: ollama\ndriven_by: claude-code\nmodel: qwen3-coder:30b\ntools: read-only\n---\nLocal role.\n");
    expect(await setAgentLimits(options, { agentId: "local", shell: false })).toMatchObject({ ok: false, error: { message: expect.stringContaining("Change its file by hand") } });
    expect(await setAgentLimits(options, { agentId: "../builder", shell: false })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await setAgentLimits(options, { agentId: "nobody", shell: false })).toEqual({ ok: false, error: { code: "invalid_request", message: "No agent has the id nobody." } });
    expect(existsSync(agentFile("builder"))).toBe(false);
  });

  it("refuses a link and a file that does not load, and leaves them as they were", async () => {
    mkdirSync(join(home, "agents"));
    const target = join(root, "dotfiles-builder.md");
    writeFileSync(target, PERSONAL);
    symlinkSync(target, agentFile("builder"));
    expect(await setAgentLimits(options, { agentId: "builder", shell: false })).toMatchObject({ ok: false, error: { message: expect.stringContaining("agents/builder.md is a link") } });
    expect(readFileSync(target, "utf8")).toBe(PERSONAL);
    const broken = "---\nformat: 1\nname: Reviewer\nruns_on: claude-code\nmodel: sonnet\ntools: everything\n---\n";
    writeAgent("reviewer", broken);
    expect(await setAgentLimits(options, { agentId: "reviewer", web: false })).toMatchObject({ ok: false, error: { message: expect.stringContaining("doesn't load") } });
    expect(readFileSync(agentFile("reviewer"), "utf8")).toBe(broken);
  });

});

describe("resetAgent", () => {
  it("deletes the personal file of a built-in agent, and the built-in is used again", async () => {
    await set("builder", "codex-cli", "gpt-6.2-sol");
    expect(await resetAgent(options, { agentId: "builder" })).toEqual({ ok: true, value: undefined });
    expect(existsSync(agentFile("builder"))).toBe(false);
    expect((await loadAgents({ tokamaHome: home })).agents.find((agent) => agent.id === "builder")).toMatchObject({ cliId: "claude-code", owner: { kind: "builtin" } });
  });

  it("refuses an agent that is not built in, and leaves its file", async () => {
    writeAgent("mine", PERSONAL);
    expect(await resetAgent(options, { agentId: "mine" })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("not a built-in agent") } });
    expect(existsSync(agentFile("mine"))).toBe(true);
  });

  it("refuses a built-in agent that has no personal file", async () => {
    expect(await resetAgent(options, { agentId: "builder" })).toEqual({ ok: false, error: { code: "invalid_request", message: "The agent builder already uses the built-in." } });
  });

  it("refuses a personal file that does not load, and a link, and leaves them", async () => {
    writeAgent("builder", "---\nformat: 1\n---\n");
    expect(await resetAgent(options, { agentId: "builder" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("doesn't load") } });
    expect(existsSync(agentFile("builder"))).toBe(true);
    rmSync(agentFile("builder"));
    const target = join(root, "elsewhere.md");
    writeFileSync(target, PERSONAL);
    symlinkSync(target, agentFile("builder"));
    expect(await resetAgent(options, { agentId: "builder" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("is a link") } });
    expect(readFileSync(target, "utf8")).toBe(PERSONAL);
  });

  it("refuses an id with a path in it", async () => {
    expect(await resetAgent(options, { agentId: "../builder" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });
});
