import { describe, expect, it } from "vitest";
import type { AgentRuntime } from "../../kernel/ports/index.js";
import type { AiCliId } from "../../kernel/schemas/index.js";
import { type CliStatus, chooseHelperTarget, HELPER_CLIS, HELPER_LOCAL_ONLY, HELPER_NO_CLI } from "./helper-target.js";

const RUNTIME: AgentRuntime = { async *launch() {} };
const SMALL: Partial<Record<AiCliId, string>> = { "claude-code": "haiku", "codex-cli": "gpt-small" };

interface Setup {
  /** The CLIs with a runtime: this build has an adapter for each. */
  adapters?: readonly AiCliId[];
  status?: Partial<Record<AiCliId, CliStatus>>;
  small?: Partial<Record<AiCliId, string>>;
  localOnly?: boolean;
}
async function choose(setup: Setup = {}) {
  const { adapters = ["claude-code", "codex-cli"], status = {}, small = SMALL, localOnly = false } = setup;
  const asked: AiCliId[] = [];
  const choice = await chooseHelperTarget({
    cliStatus: async (cliId) => {
      asked.push(cliId);
      return status[cliId] ?? { ready: true };
    },
    smallModel: async (cliId) => small[cliId],
    runtime: (agent) => (adapters.includes(agent.cliId) ? RUNTIME : undefined),
    cliName: (cliId) => ({ "claude-code": "Claude Code", "codex-cli": "Codex CLI", ollama: "Ollama" })[cliId],
    localOnly,
  });
  return { choice, asked };
}

describe("the automatic pick for a helper", () => {
  it("lists Claude Code before Codex CLI", () => {
    expect(HELPER_CLIS).toEqual(["claude-code", "codex-cli"]);
  });

  it("runs on Claude Code with its small model when it is ready, and never asks about Codex CLI", async () => {
    const { choice, asked } = await choose();
    expect(choice).toMatchObject({ ok: true, summary: { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" } });
    expect(asked).toEqual(["claude-code"]);
  });

  it("runs on Codex CLI with its small model when Claude Code is not ready", async () => {
    const { choice } = await choose({ status: { "claude-code": { ready: false, problem: "Claude Code is installed but not logged in." } } });
    expect(choice).toMatchObject({ ok: true, summary: { cliId: "codex-cli", name: "Codex CLI", model: "gpt-small", runsOn: "cloud" } });
  });

  it("skips a CLI this build has no adapter for", async () => {
    expect((await choose({ adapters: ["codex-cli"] })).choice).toMatchObject({ ok: true, summary: { cliId: "codex-cli" } });
    expect((await choose({ adapters: [] })).choice).toEqual({ ok: false, problem: HELPER_NO_CLI });
  });

  it("skips a CLI with no small model to name", async () => {
    expect((await choose({ small: { "codex-cli": "gpt-small" } })).choice).toMatchObject({ ok: true, summary: { cliId: "codex-cli" } });
  });

  it("refuses with the set-up words, naming both tools, when no tool is ready", async () => {
    const down = { "claude-code": { ready: false }, "codex-cli": { ready: false } };
    expect((await choose({ status: down })).choice).toEqual({ ok: false, problem: HELPER_NO_CLI });
    expect(HELPER_NO_CLI).toContain("Claude Code");
    expect(HELPER_NO_CLI).toContain("Codex CLI");
  });

  it("refuses in local-only mode with its own words, since every tool is a cloud one", async () => {
    const { choice, asked } = await choose({ localOnly: true });
    expect(choice).toEqual({ ok: false, problem: HELPER_LOCAL_ONLY });
    expect(asked).toEqual([]);
  });
});
