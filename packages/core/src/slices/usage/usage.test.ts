import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CliPlanSchema, UsageReportSchema, type AgentCallUsage, type ItemId } from "../../kernel/schemas/index.js";
import { callCost, choosePlan, FRESH_MS, localDate, priceOf, PRICES_AS_OF, summarizeUsage, tokenCost, type UsageRow } from "./index.js";

// Times are local, so the tests do not depend on the machine's time zone.
const NOW = new Date(2025, 9, 20, 15, 0).getTime();
const at = (daysAgo: number, hour: number) => new Date(2025, 9, 20 - daysAgo, hour, 0).getTime();
const ITEM_A = "item_0190a000-0000-7000-8000-00000000000a" as ItemId;
const ITEM_B = "item_0190a000-0000-7000-8000-00000000000b" as ItemId;
const MILLION = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };

let calls = 0;
function call(fields: Partial<AgentCallUsage> & { endedAt: number }): AgentCallUsage {
  calls++;
  return {
    callId: `call_0190a000-0000-7000-8000-${String(calls).padStart(12, "0")}` as AgentCallUsage["callId"],
    stepId: "build" as AgentCallUsage["stepId"],
    attempt: 1,
    agentId: "architect" as AgentCallUsage["agentId"],
    cliId: "claude-code",
    model: "claude-opus-5-5",
    outcome: "completed",
    startedAt: fields.endedAt - 60_000,
    tokens: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0 },
    ...fields,
  };
}
const row = (itemId: ItemId, usage: AgentCallUsage, title = itemId === ITEM_A ? "Add order export" : "Slow query"): UsageRow => ({ itemId, title, call: usage });

describe("prices", () => {
  it("prices a model by its exact id, ignoring a provider prefix, a context tag and a date", () => {
    expect(tokenCost("claude-opus-5-5", MILLION)).toBe(4);
    expect(tokenCost("claude-opus-5", MILLION)).toBe(5);
    expect(tokenCost("us.anthropic.claude-sonnet-4-6", MILLION)).toBe(3);
    expect(tokenCost("claude-opus-5-5[1m]", MILLION)).toBe(4);
    expect(tokenCost("claude-haiku-4-5-20251001", MILLION)).toBe(1);
    expect(tokenCost("claude-opus-5-5", { input: 0, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 })).toBeCloseTo(20 + 0.2 + 5, 10);
  });

  it("never guesses: an alias, a near name and a local model have no price", () => {
    for (const model of ["opus", "claude-opus-5-55", "claude-opus", "qwen3-coder:30b", "constructor"]) expect(priceOf(model)).toBeUndefined();
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("estimates a call: local costs nothing, the CLI's figure wins, else the table, else unknown", () => {
    expect(callCost(call({ endedAt: NOW, cliId: "ollama", model: "qwen3-coder:30b", reportedCostUsd: 0.03 }))).toBe(0);
    expect(callCost(call({ endedAt: NOW, reportedCostUsd: 0.42 }))).toBe(0.42);
    // A crash result's zeroed cost is not believed for a call that used tokens.
    expect(callCost(call({ endedAt: NOW, reportedCostUsd: 0, tokens: MILLION }))).toBe(4);
    expect(callCost(call({ endedAt: NOW, reportedCostUsd: 0, model: "opus" }))).toBeNull();
    expect(callCost(call({ endedAt: NOW, reportedCostUsd: 0, model: "opus", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }))).toBe(0);
    expect(callCost(call({ endedAt: NOW, tokens: MILLION }))).toBe(4);
    expect(callCost(call({ endedAt: NOW, models: { "claude-opus-5-5": MILLION, "claude-haiku-5-5": MILLION } }))).toBeCloseTo(4.1, 10);
    expect(callCost(call({ endedAt: NOW, models: { "claude-opus-5-5": MILLION, "mystery-model": MILLION } }))).toBeNull();
    expect(callCost(call({ endedAt: NOW, model: "opus" }))).toBeNull();
  });
});

describe("summarizeUsage", () => {
  const agent = (id: string) => id as AgentCallUsage["agentId"];

  it("lists today's items per AI CLI, an item that ran on two under both with only each one's share", () => {
    const today = [
      row(ITEM_A, call({ endedAt: at(0, 9), startedAt: at(0, 9) - 120_000 })),
      row(ITEM_B, call({ endedAt: at(0, 10), agentId: agent("reviewer"), cliId: "codex-cli", tokens: MILLION })),
      row(ITEM_A, call({ endedAt: at(0, 11), agentId: agent("builder") })),
      // The same item on the second CLI, with another agent.
      row(ITEM_A, call({ endedAt: at(0, 12), agentId: agent("reviewer"), cliId: "codex-cli", tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 } })),
      // An agent whose tool changed during the day: `architect` ran on Claude Code, then on Codex CLI.
      row(ITEM_A, call({ endedAt: at(0, 13), cliId: "codex-cli", tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } })),
      // Just before midnight: yesterday, not today.
      row(ITEM_A, call({ endedAt: new Date(2025, 9, 19, 23, 59).getTime(), tokens: MILLION })),
    ];
    const report = summarizeUsage({ rows: today, now: NOW, clis: [] });
    expect(report.today).toEqual([
      {
        cliId: "claude-code",
        items: [{ itemId: ITEM_A, title: "Add order export", agents: ["architect", "builder"], tokens: 2 * 1150, durationMs: 180_000 }],
        itemCount: 1,
        tokens: { input: 200, output: 100, cacheRead: 2000, cacheWrite: 0 },
        durationMs: 180_000,
        helperCalls: 0,
      },
      {
        cliId: "codex-cli",
        items: [
          { itemId: ITEM_B, title: "Slow query", agents: ["reviewer"], tokens: 1_000_000, durationMs: 60_000 },
          { itemId: ITEM_A, title: "Add order export", agents: ["reviewer", "architect"], tokens: 40, durationMs: 120_000 },
        ],
        itemCount: 2,
        tokens: { input: 1_000_015, output: 25, cacheRead: 0, cacheWrite: 0 },
        durationMs: 180_000,
        helperCalls: 0,
      },
    ]);
    expect(UsageReportSchema.safeParse(report).success).toBe(true);
  });

  it("keeps the three items with the most tokens and counts all, per AI CLI", () => {
    const itemId = (n: number) => `item_0190a000-0000-7000-8000-00000000010${n}` as ItemId;
    const four = Array.from({ length: 4 }, (_, n) => row(itemId(n), call({ endedAt: at(0, 9), tokens: { ...MILLION, input: n + 1 } }), `Item ${n}`));
    const other = row(itemId(7), call({ endedAt: at(0, 9), cliId: "codex-cli" }), "Item 7");
    const report = summarizeUsage({ rows: [...four, other], now: NOW, clis: [] });
    const [claude, codex] = report.today;
    expect(claude?.items.map((item) => item.title)).toEqual(["Item 3", "Item 2", "Item 1"]);
    expect([claude?.itemCount, codex?.itemCount, codex?.items.length]).toEqual([4, 1, 1]);
    expect(UsageReportSchema.safeParse(report).success).toBe(true);
  });

  it("counts a helper call in its AI CLI's totals and helperCalls, never in an item", () => {
    const rows = [row(ITEM_A, call({ endedAt: at(0, 10), tokens: MILLION }))];
    const helper = (cliId: AgentCallUsage["cliId"], endedAt: number) => ({
      helperId: "suggest-checks" as const,
      call: call({ endedAt, cliId, stepId: "suggest-checks" as AgentCallUsage["stepId"], agentId: agent("helper"), tokens: MILLION }),
    });
    const report = summarizeUsage({ rows, helperCalls: [helper("claude-code", at(0, 9)), helper("claude-code", at(2, 9)), helper("ollama", at(0, 8))], now: NOW, clis: [] });
    const [claude, ollama] = report.today;
    expect(report.today.map((entry) => entry.cliId)).toEqual(["claude-code", "ollama"]);
    expect(claude).toMatchObject({ itemCount: 1, tokens: { input: 2_000_000 }, durationMs: 120_000, helperCalls: 1 });
    expect(claude?.items.map((item) => [item.title, item.tokens, item.agents])).toEqual([["Add order export", 1_000_000, ["architect"]]]);
    // A tool with only helper calls has an entry without items.
    expect(ollama).toEqual({ cliId: "ollama", items: [], itemCount: 0, tokens: MILLION, durationMs: 60_000, helperCalls: 1 });
    expect(UsageReportSchema.safeParse(report).success).toBe(true);
  });

  it("has no entry for a tool without a call today, and an empty list when nothing ran", () => {
    const rows = [row(ITEM_A, call({ endedAt: at(1, 10), cliId: "codex-cli" })), row(ITEM_A, call({ endedAt: at(0, 10) }))];
    expect(summarizeUsage({ rows, now: NOW, clis: [] }).today.map((entry) => entry.cliId)).toEqual(["claude-code"]);
    expect(summarizeUsage({ rows: [], now: NOW, clis: [] }).today).toEqual([]);
  });

  it("lists each agent once per tool, in the order it first ran, and the first 20 at most", () => {
    const calls = [row(ITEM_A, call({ endedAt: at(0, 9), agentId: agent("builder") })), row(ITEM_A, call({ endedAt: at(0, 10), agentId: agent("architect") })), row(ITEM_A, call({ endedAt: at(0, 11), agentId: agent("builder") }))];
    expect(summarizeUsage({ rows: calls, now: NOW, clis: [] }).today[0]?.items[0]?.agents).toEqual(["builder", "architect"]);
    const crowded = Array.from({ length: 25 }, (_, n) => row(ITEM_A, call({ endedAt: at(0, 9), agentId: agent(`agent-${n}`) })));
    const full = summarizeUsage({ rows: crowded, now: NOW, clis: [] });
    expect(full.today[0]?.items[0]?.agents.length).toBe(20);
    expect(UsageReportSchema.safeParse(full).success).toBe(true);
  });

  it("leaves out calls of other days and of the future", () => {
    const rows = [
      row(ITEM_A, call({ endedAt: at(0, 10), tokens: MILLION })),
      row(ITEM_A, call({ endedAt: at(2, 9), tokens: MILLION })),
      row(ITEM_A, call({ endedAt: at(-1, 9), tokens: MILLION })),
    ];
    expect(summarizeUsage({ rows, now: NOW, clis: [] }).today[0]?.tokens.input).toBe(1_000_000);
  });

  it("counts days in local time", () => {
    expect(localDate(new Date(2025, 0, 5, 23, 59).getTime())).toBe("2025-01-05");
  });
});

describe("local days in a zone with a DST change", () => {
  // The days are local: a call late in the evening in New York is already the next day in UTC.
  // Run in a fixed zone, so the test fails if the code counts UTC days, whatever the machine's zone.
  const saved = process.env["TZ"];
  beforeAll(() => {
    process.env["TZ"] = "America/New_York";
  });
  afterAll(() => {
    if (saved === undefined) delete process.env["TZ"];
    else process.env["TZ"] = saved;
  });

  it("puts a late-evening call on its local day, and counts it today only until midnight", () => {
    const late = new Date(2025, 10, 1, 23, 30).getTime();
    expect(new Date(late).getUTCDate()).toBe(2);
    expect(localDate(late)).toBe("2025-11-01");
    const rows = [row(ITEM_A, call({ endedAt: late }))];
    expect(summarizeUsage({ rows, now: new Date(2025, 10, 1, 23, 45).getTime(), clis: [] }).today[0]?.itemCount).toBe(1);
    expect(summarizeUsage({ rows, now: new Date(2025, 10, 2, 0, 15).getTime(), clis: [] }).today).toEqual([]);
  });
});

describe("choosePlan", () => {
  const window = (usedPercent: number, resetsAt?: number) => ({ window: "five_hour", usedPercent, ...(resetsAt !== undefined && { resetsAt }) });
  const later = NOW + 3_600_000;

  it("takes the CLI's answer first, then a run's windows, then the cache", () => {
    const request = { source: "request" as const, reading: { windows: [window(36, later)], asOf: NOW - 60_000, plan: "max", extraUsage: "off" as const } };
    const run = { source: "run" as const, reading: { windows: [window(40, later)], asOf: NOW - 30_000 } };
    const cache = { source: "cache" as const, reading: { windows: [window(20, later)], asOf: NOW - 10_000 } };
    expect(choosePlan("claude-code", [cache, run, request], NOW, "2.1.332")).toEqual({
      cliId: "claude-code",
      version: "2.1.332",
      // Four hours into a five-hour window less a minute: 36% would be 45.19% at the reset.
      windows: [{ ...window(36, later), startsAt: later - 5 * 3_600_000, forecast: { atResetPercent: 45.19 } }],
      source: "request",
      asOf: NOW - 60_000,
      plan: "max",
      extraUsage: "off",
      billing: "plan",
    });
    expect(choosePlan("claude-code", [{ source: "request", problem: "no answer" }, cache, run], NOW)).toMatchObject({ source: "run", windows: [{ ...window(40, later) }] });
  });

  it("keeps a login billed per use, which has no windows, as the reading, and says plan when there are windows", () => {
    const apiKey = { source: "request" as const, reading: { windows: [], asOf: NOW - 60_000, billing: "pay_per_use" as const } };
    const cache = { source: "cache" as const, reading: { windows: [window(20, later)], asOf: NOW - 10_000 } };
    expect(choosePlan("claude-code", [apiKey], NOW)).toEqual({ cliId: "claude-code", windows: [], source: "request", asOf: NOW - 60_000, billing: "pay_per_use" });
    expect(choosePlan("claude-code", [cache], NOW)).toMatchObject({ billing: "plan" });
    // No reading says nothing about billing.
    expect(choosePlan("claude-code", [], NOW)).not.toHaveProperty("billing");
    expect(CliPlanSchema.safeParse(choosePlan("claude-code", [apiKey], NOW)).success).toBe(true);
  });

  it("passes over an old reading for a fresh one, and uses the newest when none is fresh", () => {
    const old = { source: "request" as const, reading: { windows: [window(36, later)], asOf: NOW - FRESH_MS - 1 } };
    const fresh = { source: "cache" as const, reading: { windows: [window(50, later)], asOf: NOW - 5_000 } };
    expect(choosePlan("claude-code", [old, fresh], NOW)).toMatchObject({ source: "cache" });
    const older = { source: "cache" as const, reading: { windows: [window(50, later)], asOf: NOW - 3 * FRESH_MS } };
    expect(choosePlan("claude-code", [old, older], NOW)).toMatchObject({ source: "request", asOf: NOW - FRESH_MS - 1 });
  });

  it("cuts a run's windows to the report's limits: share, name and count", () => {
    const windows = Array.from({ length: 25 }, (_, n) => ({ window: n === 0 ? "x".repeat(100) : `w${n}`, usedPercent: n === 1 ? 5000 : n === 2 ? -3 : 10 }));
    const plan = choosePlan("claude-code", [{ source: "run", reading: { windows, asOf: NOW } }], NOW);
    expect(plan.windows).toHaveLength(20);
    expect(plan.windows[0]?.window).toHaveLength(64);
    expect([plan.windows[1]?.usedPercent, plan.windows[2]?.usedPercent]).toEqual([1000, 0]);
    expect(CliPlanSchema.safeParse(plan).success).toBe(true);
  });

  it("keeps a limit's scope, group, severity, state and share, cut to the report's limits", () => {
    const scoped = { window: "weekly_scoped", usedPercent: Number.NaN, scope: "F".repeat(80), group: "g".repeat(40), severity: "normal", active: false, sharePercent: 250 };
    const plan = choosePlan("claude-code", [{ source: "request", reading: { windows: [scoped, { window: "session", usedPercent: 12, sharePercent: -5 }], asOf: NOW } }], NOW);
    expect(plan.windows).toEqual([
      { window: "weekly_scoped", usedPercent: 0, scope: "F".repeat(64), group: "g".repeat(32), severity: "normal", active: false, sharePercent: 100 },
      { window: "session", usedPercent: 12, sharePercent: 0 },
    ]);
    expect(CliPlanSchema.safeParse(plan).success).toBe(true);
  });

  it("drops windows past their reset time, and says unknown with the first problem when nothing is left", () => {
    const reset = { source: "run" as const, reading: { windows: [window(99, NOW - 1)], asOf: NOW - 60_000 } };
    expect(choosePlan("claude-code", [{ source: "request", problem: "Claude Code is not installed." }, reset], NOW)).toEqual({
      cliId: "claude-code",
      windows: [],
      note: "Claude Code is not installed.",
    });
    expect(choosePlan("codex-cli", [], NOW)).toEqual({ cliId: "codex-cli", windows: [], note: expect.stringMatching(/No source/) });
  });
});
