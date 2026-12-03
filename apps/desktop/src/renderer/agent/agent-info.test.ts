import type { ItemRecord, Setup } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { ITEMS, setup } from "../testing/sample.js";
import { type AgentAccess, agentInfo, extraPower, itemHasDiff, mayWords } from "./agent-info.js";

const access = { name: "Resolved name", owner: "repo", repoId: "orders-api", cliId: "codex-cli", model: "gpt-5", role: "You build.", edit: true, shell: true, web: true };

/** The sample setup where the "Plan and build" workflow's Plan step carries what the engine resolved for it. */
const withAccess = (over: Record<string, unknown> = access): Setup =>
  ({ ...setup, workflows: setup.workflows.map((t) => (t.id === "builtin/plan-and-build" ? { ...t, steps: t.steps.map((s, i) => (i === 0 ? { ...s, agentAccess: over } : s)) } : t)) }) as unknown as Setup;

describe("itemHasDiff", () => {
  const step = (over: Record<string, unknown> = {}) => ({ name: "Answer", stage: "review", state: "passed", agentId: "architect", data: "repo-and-diff", ...over });
  const one = (over: Record<string, unknown> = {}) => ({ workflowId: "builtin/plan-and-build", steps: [step(over)] }) as unknown as Pick<ItemRecord, "workflowId" | "steps">;

  it("is false for an item whose only agent reads and nobody reviews a change (an Ask)", () => {
    expect(itemHasDiff(one(), withAccess({ ...access, edit: false }))).toBe(false);
  });

  it("is true when an agent may edit, when a reviewer judges a change, or when the engine could not resolve the agent", () => {
    expect(itemHasDiff(one(), withAccess({ ...access, edit: true }))).toBe(true);
    expect(itemHasDiff(one({ doneWhen: "reviewer approves" }), withAccess({ ...access, edit: false }))).toBe(true);
    expect(itemHasDiff(one(), setup)).toBe(true);
    expect(itemHasDiff(one(), undefined)).toBe(true);
  });

  it("is false for an item with only steps Tokama runs itself", () => {
    expect(itemHasDiff({ workflowId: "builtin/plan-and-build", steps: [step({ agentId: undefined })] } as unknown as Pick<ItemRecord, "workflowId" | "steps">, setup)).toBe(false);
  });
});

describe("agentInfo", () => {
  it("is undefined for a step Tokama runs itself", () => {
    expect(agentInfo(ITEMS.queued, 2, setup)).toBeUndefined();
  });

  it("is undefined when the item has no such step", () => {
    expect(agentInfo(ITEMS.queued, 9, setup)).toBeUndefined();
  });

  it("names the agent and its model from the setup's agent list when the engine resolved nothing for the step", () => {
    expect(agentInfo(ITEMS.queued, 0, setup)).toEqual({ id: "architect", name: "Architect", hue: 1, icon: "compass", model: "opus", cliId: "claude-code", access: undefined });
  });

  it("falls back to the id alone for an agent the setup does not list, and to nothing before the first load", () => {
    expect(agentInfo(ITEMS.queued, 0, { ...setup, agents: [] } as Setup)).toMatchObject({ id: "architect", name: "architect", model: undefined, cliId: undefined });
    expect(agentInfo(ITEMS.queued, 0, undefined)).toMatchObject({ id: "architect", model: undefined, access: undefined });
  });

  it("takes the engine's resolved agent for the step over a same-id agent in the list", () => {
    expect(agentInfo(ITEMS.queued, 0, withAccess())).toEqual({
      id: "architect",
      name: "Resolved name",
      hue: 1,
      icon: "compass",
      model: "gpt-5",
      cliId: "codex-cli",
      access: { owner: "repo", repoId: "orders-api", role: "You build.", edit: true, shell: true, web: true },
    });
  });

  it("ignores a workflow step whose agent is not the item's step agent", () => {
    const moved = { ...setup, workflows: setup.workflows.map((t) => (t.id === "builtin/plan-and-build" ? { ...t, steps: t.steps.map((s, i) => (i === 0 ? { ...s, agentId: "reviewer", agentAccess: access } : s)) } : t)) } as unknown as Setup;
    expect(agentInfo(ITEMS.queued, 0, moved)?.access).toBeUndefined();
  });

  it("takes the model from the list when the resolved agent has none", () => {
    expect(agentInfo(ITEMS.queued, 0, withAccess({ ...access, model: undefined, cliId: undefined }))).toMatchObject({ name: "Resolved name", model: "opus", cliId: "claude-code" });
  });
});

describe("agentInfo of a step that has run", () => {
  const ran = (launch: Record<string, unknown>) => ({ ...ITEMS.queued, steps: ITEMS.queued.steps.map((step, i) => (i === 0 ? { ...step, attempts: [{ attempt: 1, checks: [], launch }] } : step)) }) as unknown as typeof ITEMS.queued;

  it("shows the tool, model and access the attempt ran with when the agent's tool and Shell switch changed since", () => {
    // Now the agent is on Codex CLI with the shell off (so forced on); the step ran on Claude Code with a shell.
    const now = withAccess({ ...access, shell: true, shellForcedOn: true, web: true });
    expect(agentInfo(ran({ cliId: "claude-code", model: "sonnet", shell: true, web: false }), 0, now)).toMatchObject({
      model: "sonnet",
      cliId: "claude-code",
      access: { shell: true, web: false, shellForcedOn: undefined },
    });
  });

  it("keeps the Codex 'shell forced on' warning after the agent moved to Claude Code with its shell off", () => {
    const now = withAccess({ ...access, cliId: "claude-code", model: "sonnet", shell: false, web: true });
    const info = agentInfo(ran({ cliId: "codex-cli", model: "gpt-5", shell: true, shellForcedOn: true, web: true }), 0, now);
    expect(info).toMatchObject({ cliId: "codex-cli", model: "gpt-5", access: { shell: true, shellForcedOn: true } });
  });

  it("uses the latest attempt that recorded a launch, and the agent's file for a step that has none", () => {
    const item = ran({ cliId: "claude-code", model: "sonnet", shell: false, web: false });
    const later = { ...item, steps: item.steps.map((step, i) => (i === 0 ? { ...step, attempts: [...step.attempts!, { attempt: 2, checks: [] }] } : step)) } as typeof item;
    expect(agentInfo(later, 0, withAccess())).toMatchObject({ cliId: "claude-code", access: { shell: false } });
    expect(agentInfo(ITEMS.queued, 0, withAccess())).toMatchObject({ cliId: "codex-cli", access: { shell: true } });
  });
});

describe("agentInfo reported model", () => {
  const withAttempts = (attempts: Record<string, unknown>[]) => ({ ...ITEMS.queued, steps: ITEMS.queued.steps.map((step, i) => (i === 0 ? { ...step, attempts } : step)) }) as unknown as typeof ITEMS.queued;

  const launch = (model: string, cliId = "claude-code") => ({ cliId, model, shell: true, web: false });

  it("is the exact model of the same attempt the set name comes from", () => {
    const item = withAttempts([
      { attempt: 1, checks: [], launch: launch("opus"), reportedModel: "claude-opus-5-4" },
      { attempt: 2, checks: [], launch: launch("opus"), reportedModel: "claude-opus-5-5" },
    ]);
    expect(agentInfo(item, 0, setup)).toMatchObject({ model: "opus", reportedModel: "claude-opus-5-5" });
  });

  it("never pairs the set name of a later attempt with the exact model of an earlier one", () => {
    // The model was changed and the later attempt reported none (it was stopped before its result line).
    const item = withAttempts([
      { attempt: 1, checks: [], launch: launch("sonnet"), reportedModel: "claude-sonnet-5-5" },
      { attempt: 2, checks: [], launch: launch("opus") },
    ]);
    const info = agentInfo(item, 0, setup);
    expect(info?.model).toBe("opus");
    expect(info?.reportedModel).toBeUndefined();
  });

  it("gives a Codex CLI retry after a Claude Code attempt its own model and no exact model of the Claude attempt", () => {
    const item = withAttempts([
      { attempt: 1, checks: [], launch: launch("opus"), reportedModel: "claude-opus-5-5" },
      { attempt: 2, checks: [], launch: launch("gpt-6.2-sol", "codex-cli") },
    ]);
    expect(agentInfo(item, 0, setup)).toMatchObject({ model: "gpt-6.2-sol", cliId: "codex-cli", reportedModel: undefined });
  });

  it("shows the reported model alone for an attempt recorded without a launch", () => {
    const info = agentInfo(withAttempts([{ attempt: 1, checks: [], reportedModel: "claude-opus-5-5" }]), 0, setup);
    expect(info?.model).toBe("claude-opus-5-5");
    expect(info?.reportedModel).toBeUndefined();
  });

  it("is absent when no attempt has one", () => {
    expect(agentInfo(withAttempts([{ attempt: 1, checks: [] }]), 0, setup)?.reportedModel).toBeUndefined();
    expect(agentInfo(ITEMS.queued, 0, setup)?.reportedModel).toBeUndefined();
  });
});

describe("extraPower", () => {
  const base: AgentAccess = { owner: "repo", repoId: "orders-api", role: undefined, edit: true, shell: true, web: true };

  it("marks a repo agent's shell and web access", () => {
    expect(extraPower(base)).toEqual({ shell: true, web: true });
  });

  it("marks only what the repo agent has", () => {
    expect(extraPower({ ...base, shell: false, web: true })).toEqual({ shell: false, web: true });
    expect(extraPower({ ...base, shell: true, web: false })).toEqual({ shell: true, web: false });
  });

  it("marks nothing for a built-in or a personal agent", () => {
    expect(extraPower({ ...base, owner: "builtin" })).toEqual({ shell: false, web: false });
    expect(extraPower({ ...base, owner: "personal" })).toEqual({ shell: false, web: false });
  });
});

describe("mayWords", () => {
  it("says edits or reads, runs commands or no commands, web or no web, in that order", () => {
    expect(mayWords({ edit: true, shell: true, web: true })).toBe("edits · runs commands · web");
    expect(mayWords({ edit: false, shell: true, web: true })).toBe("reads · runs commands · web");
    expect(mayWords({ edit: false, shell: false, web: false })).toBe("reads · no commands · no web");
  });
});
