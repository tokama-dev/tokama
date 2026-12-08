import { describe, expect, it } from "vitest";
import type { ConnectionId, StepId } from "../../kernel/schemas/index.js";
import { blockedMessage, blockedPairs, connectionPairs, pairKey, type StepProvider } from "./connection-pairs.js";

const anthropic: StepProvider = { cliId: "claude-code", cliName: "Claude Code", name: "Anthropic", routed: false };
const openai: StepProvider = { cliId: "codex-cli", cliName: "Codex CLI", name: "OpenAI", routed: false };
const routed: StepProvider = { ...anthropic, routed: true };

const step = (id: string, connections: string[], sees: string[]) => ({
  id: id as StepId,
  sees: sees as StepId[],
  connections: connections.map((connectionId) => ({ connectionId: connectionId as ConnectionId, access: "read" })),
});
const by = (map: Record<string, StepProvider | undefined>) => (id: StepId) => map[id];

describe("connectionPairs", () => {
  it("gives one pair for a cloud step that uses a connection", () => {
    const pairs = connectionPairs([step("investigate", ["postgres-prod"], [])], by({ investigate: anthropic }));
    expect(pairs).toEqual([{ connectionId: "postgres-prod", provider: anthropic, stepIds: ["investigate"] }]);
  });

  it("gives no pair for a step on a local agent", () => {
    expect(connectionPairs([step("investigate", ["postgres-prod"], [])], by({ investigate: undefined }))).toEqual([]);
  });

  it("counts results that reach a cloud step through an earlier step", () => {
    const steps = [step("read", ["postgres-prod"], []), step("middle", [], ["read"]), step("write-up", [], ["middle"])];
    const pairs = connectionPairs(steps, by({ read: undefined, middle: undefined, "write-up": openai }));
    expect(pairs).toEqual([{ connectionId: "postgres-prod", provider: openai, stepIds: ["write-up"] }]);
  });

  it("keeps a pair per provider and lists every carrying step", () => {
    const steps = [step("a", ["logs"], []), step("b", ["logs"], []), step("c", ["logs"], [])];
    const pairs = connectionPairs(steps, by({ a: anthropic, b: openai, c: anthropic }));
    expect(pairs.map((pair) => [pair.provider.name, pair.stepIds])).toEqual([["Anthropic", ["a", "c"]], ["OpenAI", ["b"]]]);
  });

  it("does not hang on a sees loop", () => {
    const steps = [step("a", ["logs"], ["b"]), step("b", [], ["a"])];
    expect(connectionPairs(steps, by({ a: undefined, b: anthropic })).map((pair) => pair.stepIds)).toEqual([["b"]]);
  });

  describe("the notes route", () => {
    const withNotes: StepProvider = { ...anthropic, notes: true };
    // `write-up` does not see `read`: only the engineer's notes can carry its words.
    const steps = [step("read", ["postgres-prod"], []), step("plan", [], ["read"]), step("write-up", [], [])];

    it("gives a cloud step that gets the notes block the connections of every earlier step", () => {
      const pairs = connectionPairs(steps, by({ read: undefined, plan: anthropic, "write-up": withNotes }));
      expect(pairs.map((pair) => [pair.connectionId, pair.stepIds])).toEqual([["postgres-prod", ["plan", "write-up"]]]);
    });

    it("gives nothing to a step that gets no notes, or whose agent is local", () => {
      expect(connectionPairs(steps, by({ read: undefined, plan: undefined, "write-up": anthropic })).map((pair) => pair.stepIds)).toEqual([]);
      expect(connectionPairs(steps, by({ read: undefined, plan: undefined, "write-up": undefined }))).toEqual([]);
    });

    it("also reaches a connection of a later step: a retry after Request changes runs a step again with a note written after a later one", () => {
      const later = [step("build", [], []), step("investigate", ["logs"], []), step("review", [], ["build", "investigate"])];
      const pairs = connectionPairs(later, by({ build: withNotes, investigate: undefined, review: withNotes }));
      expect(pairs.map((pair) => [pair.connectionId, pair.stepIds])).toEqual([["logs", ["build", "review"]]]);
    });

    it("follows what a step sees", () => {
      const chain = [step("a", ["logs"], []), step("b", [], ["a"]), step("c", [], [])];
      expect(connectionPairs(chain, by({ c: withNotes })).map((pair) => pair.stepIds)).toEqual([["c"]]);
    });

    it("is blocked by the Local AI only switch like the other routes", () => {
      const pairs = connectionPairs(steps, by({ read: undefined, plan: undefined, "write-up": withNotes }));
      expect(blockedPairs(pairs, new Set(["postgres-prod"])).map((one) => [one.connectionId, one.stepId])).toEqual([["postgres-prod", "write-up"]]);
    });
  });

  describe("the reviewer feedback route", () => {
    const reviewer = (id: string, sees: string[], back?: string) => ({
      ...step(id, [], sees),
      doneWhen: "reviewer approves" as const,
      ...(back !== undefined && { ifChangesRequested: { action: "back" as const, stepId: back as StepId } }),
    });
    // `build` sees nothing, and gets no notes: only the reviewer's words come back to it.
    const steps = [step("logs", ["logs"], []), step("build", [], []), reviewer("review", ["logs"], "build"), step("after", [], [])];

    it("gives a step in the reviewer's range what the reviewer carries, though it does not see the reviewer", () => {
      const pairs = connectionPairs(steps, by({ logs: undefined, build: anthropic, review: undefined, after: anthropic }));
      expect(pairs.map((pair) => [pair.connectionId, pair.stepIds])).toEqual([["logs", ["build"]]]);
    });

    it("follows a reviewer with no back target to the steps since the last reviewer, and leaves the ones before", () => {
      const plain = [step("old", [], []), reviewer("first", [], undefined), step("logs", ["logs"], []), step("build", [], []), reviewer("second", ["logs"])];
      const pairs = connectionPairs(plain, by({ old: anthropic, logs: undefined, build: anthropic }));
      expect(pairs.map((pair) => [pair.connectionId, pair.stepIds])).toEqual([["logs", ["build"]]]);
    });

    it("is blocked by the Local AI only switch like the other routes", () => {
      const pairs = connectionPairs(steps, by({ build: anthropic }));
      expect(blockedPairs(pairs, new Set(["logs"])).map((one) => [one.connectionId, one.stepId])).toEqual([["logs", "build"]]);
    });
  });

  it("tells a routed call from a named company", () => {
    expect(pairKey(anthropic)).toBe("Anthropic");
    expect(pairKey(routed)).toBe("routed:claude-code");
  });
});

describe("blockedPairs", () => {
  const steps = [step("read", ["postgres-prod", "logs"], []), step("write-up", [], ["read"])];
  const pairs = connectionPairs(steps, by({ read: anthropic, "write-up": routed }));

  it("blocks only a connection set to Local AI only, once per carrying step, a routed provider included", () => {
    const blocked = blockedPairs(pairs, new Set(["postgres-prod"]));
    expect(blocked.map((one) => [one.connectionId, one.stepId, one.provider.routed])).toEqual([
      ["postgres-prod", "read", false],
      ["postgres-prod", "write-up", true],
    ]);
  });

  it("blocks nothing when no switch is on", () => {
    expect(blockedPairs(pairs, new Set())).toEqual([]);
  });

  it("names the connection, the step and the AI CLI", () => {
    const [first] = blockedPairs(pairs, new Set(["postgres-prod"]));
    expect(blockedMessage(first!, "Postgres · Northwind prod", "Investigate")).toBe(
      "'Postgres · Northwind prod' is set to Local AI only, and the step 'Investigate' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections.",
    );
  });
});
