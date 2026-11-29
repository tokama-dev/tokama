import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { ringOf } from "../insights/usage-model.js";
import { ITEMS, NOW, setup } from "../testing/sample.js";
import { atLimit, payPerUse, planReport } from "../testing/usage.js";
import { runningTools, toolName } from "./rail-tools.js";

/** The sample item with its steps replaced: one step per [stage, state, agent]. */
const itemWith = (base: ItemRecord, state: ItemRecord["state"], steps: readonly (readonly [string, string, string?])[]): ItemRecord =>
  ({ ...base, state, steps: steps.map(([stage, stepState, agentId]) => ({ name: stage, stage, state: stepState, data: "none", ...(agentId === undefined ? {} : { agentId }) })) }) as unknown as ItemRecord;

describe("runningTools", () => {
  it("names the working agent under its AI tool", () => {
    // Query logs runs on Local builder (Claude Code).
    expect([...runningTools([ITEMS.working], setup)]).toEqual([["claude-code", ["Local builder"]]]);
  });

  it("counts nothing for a step Tokama checks itself, an item that waits or ended, or no items", () => {
    // Run checks is the item's running step: no agent calls, so nothing breathes.
    expect(runningTools([ITEMS.verifying], setup).size).toBe(0);
    expect(runningTools([ITEMS.queued, ITEMS.needsYou, ITEMS.done, ITEMS.failed, ITEMS.stopped], setup).size).toBe(0);
    expect(runningTools([], setup).size).toBe(0);
    // A running item whose step has no agent.
    expect(runningTools([itemWith(ITEMS.working, "running", [["working", "running"]])], setup).size).toBe(0);
  });

  it("agrees with the row's badge: only the step the item is at counts", () => {
    // The first step is not passed, so the item is at Plan (Architect) even though a later step says running.
    const item = itemWith(ITEMS.queued, "running", [
      ["working", "running", "architect"],
      ["working", "running", "local-builder"],
    ]);
    expect([...runningTools([item], setup)]).toEqual([["claude-code", ["Architect"]]]);
  });

  it("lists two agents on one tool once each, and agents on two tools apart", () => {
    const architect = itemWith(ITEMS.working, "running", [["working", "running", "architect"]]);
    const reviewer = itemWith(ITEMS.stock, "running", [["review", "running", "reviewer"]]);
    expect([...runningTools([ITEMS.working, architect, ITEMS.stock, reviewer], setup)]).toEqual([
      ["claude-code", ["Local builder", "Architect"]],
      ["codex-cli", ["Reviewer"]],
    ]);
  });

  it("knows no tool for an agent the setup does not list", () => {
    expect(runningTools([itemWith(ITEMS.working, "running", [["working", "running", "someone-else"]])], setup).size).toBe(0);
  });
});

describe("toolName", () => {
  const name = (cliId: "claude-code" | "codex-cli" | "ollama", usage: typeof planReport | undefined, running: readonly string[] = [], issue?: { cliId: "claude-code" | "codex-cli"; kind: "logged_out" | "not_installed" }) => {
    const plan = usage?.clis.find((cli) => cli.cliId === cliId);
    return toolName(cliId, ringOf(cliId, plan, issue, usage, NOW), running, plan, NOW);
  };

  it("says the percentage of the fullest window, with its level in words from high up", () => {
    // Codex CLI at 30% of its weekly window; Claude Code at 82% of its weekly window.
    expect(name("codex-cli", planReport)).toBe("Codex CLI · 30% of the weekly window used");
    expect(name("claude-code", planReport)).toBe("Claude Code · 82% of the weekly window used, near limit");
    const high = { ...planReport, clis: planReport.clis.map((cli) => (cli.cliId === "codex-cli" ? { ...cli, windows: [{ window: "five_hour", usedPercent: 68 }] } : cli)) } as typeof planReport;
    expect(name("codex-cli", high)).toBe("Codex CLI · 68% of the 5-hour window used, high");
  });

  it("says the limit sentence at the limit", () => {
    expect(name("claude-code", atLimit)).toBe("Claude Code · weekly limit reached. Its steps cannot run until Thu 09:00.");
  });

  it("says why there is no reading", () => {
    expect(name("claude-code", planReport, [], { cliId: "claude-code", kind: "logged_out" })).toBe("Claude Code · logged out");
    expect(name("codex-cli", planReport, [], { cliId: "codex-cli", kind: "not_installed" })).toBe("Codex CLI · not found");
    expect(name("claude-code", undefined)).toBe("Claude Code · usage not loaded yet");
    expect(name("ollama", planReport)).toBe("Ollama · runs on this machine, no plan limit");
    expect(name("claude-code", payPerUse)).toBe("Claude Code · pays per use, no plan limit");
    const none = { ...planReport, clis: planReport.clis.map((cli) => (cli.cliId === "codex-cli" ? { ...cli, windows: [] } : cli)) } as typeof planReport;
    expect(name("codex-cli", none)).toBe("Codex CLI · plan windows unknown");
  });

  it("ends with the agents that run on the tool", () => {
    expect(name("codex-cli", planReport, ["Reviewer"])).toBe("Codex CLI · 30% of the weekly window used · running: Reviewer");
    expect(name("claude-code", atLimit, ["Builder", "Architect"])).toBe("Claude Code · weekly limit reached. Its steps cannot run until Thu 09:00. · running: Builder, Architect");
    expect(name("claude-code", planReport, ["Builder"], { cliId: "claude-code", kind: "logged_out" })).toBe("Claude Code · logged out · running: Builder");
  });
});
