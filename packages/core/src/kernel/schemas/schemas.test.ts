import { describe, expect, it } from "vitest";
import {
  MAX_CHECK_CHARS,
  API_VERSION,
  SHUTDOWN_IF_IDLE_SINCE,
  AgentCallEventSchema,
  ChangeSummarySchema,
  COMMAND_ERROR_CODES,
  parseCommandResult,
  finishActions,
  findingsOf,
  followUpOffered,
  followUpWorkflowOk,
  replyAttemptOf,
  itemStage,
  PullRequestUrlSchema,
  PushUrlSchema,
  parseAgentId,
  parseCallId,
  parseClientMessage,
  parseCommand,
  parseDecisionId,
  parseEngineMessage,
  parseHandshakeReply,
  parseHelloMessage,
  parseOpeningMessage,
  parseShutdownReply,
  parseItemId,
  parseItemRecord,
  parseQuery,
  parseQueryResult,
  parseServerMessage,
  parseWorkflowId,
  parseWith,
  RepoSummarySchema,
  AgentCallUsageSchema,
  UsageReportSchema,
  workHeadline,
} from "./index.js";

const parseAgentCallUsage = (input: unknown) => parseWith(AgentCallUsageSchema, input);

const ITEM_ID = "item_0b9f3c1e-6a2d-4f7b-9c1a-2e3d4f5a6b7c";
const CALL_ID = "call_1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const DECISION_ID = "decision_2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

const item = () => ({
  schemaVersion: 1,
  id: ITEM_ID,
  kind: "investigation",
  workflowId: "builtin/emergency-investigator",
  title: "Checkout latency spike",
  text: "Alert: checkout p95 above 1.5 s",
  repoIds: ["orders-api"],
  workFolder: "worktree",
  privacy: "local_only",
  state: "running",
  createdAt: 1_760_000_000_000,
  steps: [
    {
      name: "Triage",
      stage: "working",
      state: "passed",
      agentId: "local-investigator",
      data: "none",
      uses: [{ connectionId: "app-insights", access: "query" }],
      detail: "scope: checkout, last 30 min",
    },
    { name: "Run checks", stage: "verifying", state: "pending", data: "none" },
  ],
});

const usage = () => ({
  callId: CALL_ID,
  stepId: "plan",
  attempt: 1,
  agentId: "architect",
  cliId: "claude-code",
  model: "opus",
  outcome: "completed",
  startedAt: 1_760_000_000_000,
  endedAt: 1_760_000_042_000,
  tokens: { input: 1200, output: 340, cacheRead: 9000, cacheWrite: 0 },
});

const without = (record: object, key: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

const paths = (result: { ok: boolean; error?: { issues: readonly { path: string }[] } }) =>
  result.ok ? [] : (result.error?.issues.map((issue) => issue.path) ?? []);

describe("item record", () => {
  it("accepts a valid record", () => {
    const result = parseItemRecord(item());
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.steps[1]?.agentId).toBeUndefined();
  });

  it("requires schemaVersion", () => {
    const result = parseItemRecord(without(item(), "schemaVersion"));
    expect(result.ok).toBe(false);
    expect(paths(result)).toContain("schemaVersion");
  });

  it("refuses another schemaVersion", () => {
    expect(paths(parseItemRecord({ ...item(), schemaVersion: 2 }))).toContain("schemaVersion");
  });

  it.each([
    ["an unknown stage", { steps: [{ name: "x", stage: "doing", state: "pending", data: "none" }] }, "steps.0.stage"],
    ["an unknown step state", { steps: [{ name: "x", stage: "working", state: "skipped", data: "none" }] }, "steps.0.state"],
    ["an unknown data rule", { steps: [{ name: "x", stage: "working", state: "pending", data: "everything" }] }, "steps.0.data"],
    ["an unknown privacy mode", { privacy: "public" }, "privacy"],
    ["a step use without access", { steps: [{ name: "x", stage: "working", state: "pending", data: "none", uses: [{ connectionId: "pg" }] }] }, "steps.0.uses.0.access"],
    ["the removed hint field", { hint: "x" }, ""],
    ["the removed waitingFor field", { steps: [{ name: "x", stage: "working", state: "pending", data: "none", waitingFor: "y" }] }, "steps.0"],
    ["a decision without choices", { decision: { id: DECISION_ID, stepIndex: 0, question: "Go?", choices: [] } }, "decision.choices"],
    ["an unknown kind", { kind: "chore" }, "kind"],
    ["a malformed item id", { id: "item_1" }, "id"],
    ["an empty title", { title: "" }, "title"],
    ["a fractional timestamp", { createdAt: 1.5 }, "createdAt"],
    ["an unknown field", { color: "red" }, ""],
  ])("refuses %s", (_label, patch, path) => {
    expect(paths(parseItemRecord({ ...item(), ...patch }))).toContain(path);
  });

  it("returns errors for non-objects instead of throwing", () => {
    for (const input of [null, undefined, 42, "item", []]) expect(parseItemRecord(input).ok).toBe(false);
  });

  describe("an attempt's transcript", () => {
    const withAttempt = (attempt: object) => ({ ...item(), steps: [{ ...item().steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [], ...attempt }] }] });

    it("may say whether it was saved and how large it is; a record written before these existed has neither", () => {
      expect(parseItemRecord(withAttempt({ transcriptSaved: true, transcriptBytes: 38_912 })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({ transcriptSaved: false })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({})).ok).toBe(true);
    });

    it.each([
      ["a negative size", { transcriptBytes: -1 }, "steps.0.attempts.0.transcriptBytes"],
      ["a fractional size", { transcriptBytes: 1.5 }, "steps.0.attempts.0.transcriptBytes"],
      ["a saved flag that is not a boolean", { transcriptSaved: "yes" }, "steps.0.attempts.0.transcriptSaved"],
    ])("refuses %s", (_label, patch, path) => {
      expect(paths(parseItemRecord(withAttempt(patch)))).toContain(path);
    });
  });

  describe("what an attempt's agent said", () => {
    const withAttempt = (attempt: object) => ({ ...item(), steps: [{ ...item().steps[0]!, attempts: [{ attempt: 1, result: "passed", checks: [], ...attempt }] }] });
    const said = { source: "headline", headline: "x".repeat(140), points: ["y".repeat(160), "b", "c"], morePoints: 2, bodyBytes: 900, readMinutes: 60 };

    it("may carry a headline at its caps with three points and a read time; a record without it is valid", () => {
      expect(parseItemRecord(withAttempt({ said })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({ said: { source: "first_lines", headline: "x", points: [], morePoints: 0, bodyBytes: 0 } })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({})).ok).toBe(true);
    });

    it("may carry a plan summary, also an empty one; an older record without it is valid", () => {
      const part = "p".repeat(160);
      const plan = {
        choices: Array.from({ length: 7 }, () => ({ open: part, picked: part, means: part, unsure: true })),
        moreChoices: 3,
        reach: [{ kind: "files", value: part, note: part }, { kind: "deps", none: true }, { kind: "services", none: true }, { kind: "secrets", none: true }],
        risks: [part, part, part],
        moreRisks: 1,
      };
      expect(parseItemRecord(withAttempt({ said: { ...said, plan } })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({ said: { ...said, plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 } } })).ok).toBe(true);
    });

    it.each([
      ["eight choices", { choices: Array.from({ length: 8 }, () => ({ picked: "a" })) }, "choices"],
      ["a choice with no answer", { choices: [{ open: "a" }] }, "choices.0.picked"],
      ["a choice part over its cap", { choices: [{ picked: "a".repeat(161) }] }, "choices.0.picked"],
      ["an unknown choice field", { choices: [{ picked: "a", color: "red" }] }, "choices.0"],
      ["four risks", { risks: ["a", "b", "c", "d"] }, "risks"],
      ["an unknown reach kind", { reach: [{ kind: "network", none: true }] }, "reach.0.kind"],
      ["five reach lines", { reach: ["files", "deps", "services", "secrets", "files"].map((kind) => ({ kind, none: true })) }, "reach"],
      ["an unknown plan field", { color: "red" }, ""],
    ])("refuses %s in a plan summary", (_label, patch, path) => {
      const plan = { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0, ...patch };
      expect(paths(parseItemRecord(withAttempt({ said: { ...said, plan } })))).toContain(`steps.0.attempts.0.said.plan${path === "" ? "" : `.${path}`}`);
    });

    it("may carry review and findings records, also empty ones, at their caps", () => {
      const note = { where: "w".repeat(160), what: "t".repeat(160) };
      const review = { mustFix: Array.from({ length: 5 }, () => note), moreMustFix: 4 };
      const findings = { evidence: Array.from({ length: 5 }, () => ({ what: "only what" })), moreEvidence: 1, next: "n".repeat(160) };
      expect(parseItemRecord(withAttempt({ said: { ...said, review, findings } })).ok).toBe(true);
      expect(parseItemRecord(withAttempt({ said: { ...said, review: { mustFix: [], moreMustFix: 0 }, findings: { evidence: [], moreEvidence: 0 } } })).ok).toBe(true);
    });

    it.each([
      ["six must-fix lines", { review: { mustFix: Array.from({ length: 6 }, () => ({ what: "a" })), moreMustFix: 0 } }, "review.mustFix"],
      ["a must-fix line with no what", { review: { mustFix: [{ where: "a" }], moreMustFix: 0 } }, "review.mustFix.0.what"],
      ["a must-fix part over its cap", { review: { mustFix: [{ what: "a".repeat(161) }], moreMustFix: 0 } }, "review.mustFix.0.what"],
      ["an unknown review field", { review: { mustFix: [], moreMustFix: 0, verdict: "approve" } }, "review"],
      ["six evidence lines", { findings: { evidence: Array.from({ length: 6 }, () => ({ what: "a" })), moreEvidence: 0 } }, "findings.evidence"],
      ["a next step over its cap", { findings: { evidence: [], moreEvidence: 0, next: "a".repeat(161) } }, "findings.next"],
      ["an unknown findings field", { findings: { evidence: [], moreEvidence: 0, color: "red" } }, "findings"],
    ])("refuses %s", (_label, patch, path) => {
      expect(paths(parseItemRecord(withAttempt({ said: { ...said, ...patch } })))).toContain(`steps.0.attempts.0.said.${path}`);
    });

    it.each([
      ["a headline over its cap", { headline: "x".repeat(141) }, "steps.0.attempts.0.said.headline"],
      ["an empty headline", { headline: "" }, "steps.0.attempts.0.said.headline"],
      ["a point over its cap", { points: ["y".repeat(161)] }, "steps.0.attempts.0.said.points.0"],
      ["four points", { points: ["a", "b", "c", "d"] }, "steps.0.attempts.0.said.points"],
      ["a read time of 0", { readMinutes: 0 }, "steps.0.attempts.0.said.readMinutes"],
      ["a read time over 60", { readMinutes: 61 }, "steps.0.attempts.0.said.readMinutes"],
      ["an unknown source", { source: "guess" }, "steps.0.attempts.0.said.source"],
      ["an unknown field", { color: "red" }, "steps.0.attempts.0.said"],
    ])("refuses %s", (_label, patch, path) => {
      expect(paths(parseItemRecord(withAttempt({ said: { ...said, ...patch } })))).toContain(path);
    });
  });
});

describe("agent call usage record", () => {
  it("accepts a valid record, with or without the optional facts", () => {
    expect(parseAgentCallUsage(usage())).toEqual({ ok: true, value: usage() });
    const full = {
      ...usage(),
      models: { "claude-opus-5-5": { input: 1200, output: 340, cacheRead: 9000, cacheWrite: 0 } },
      reportedCostUsd: 0.31,
      plan: { status: "allowed", windows: [{ window: "five_hour", usedPercent: 36, resetsAt: 1_760_010_000_000 }], at: 1_760_000_041_000 },
    };
    expect(parseAgentCallUsage(full)).toEqual({ ok: true, value: full });
  });

  it("requires the step, the attempt and the CLI", () => {
    for (const key of ["stepId", "attempt", "cliId"]) expect(paths(parseAgentCallUsage(without(usage(), key)))).toContain(key);
  });

  it.each([
    ["negative tokens", { tokens: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } }, "tokens.input"],
    ["a missing token type", { tokens: { input: 1, output: 0, cacheRead: 0 } }, "tokens.cacheWrite"],
    ["an unknown outcome", { outcome: "guarded" }, "outcome"],
    ["an end before the start", { endedAt: 1_759_999_999_999 }, "endedAt"],
    ["a malformed call id", { callId: ITEM_ID }, "callId"],
    ["a negative reported cost", { reportedCostUsd: -1 }, "reportedCostUsd"],
    ["an unknown CLI", { cliId: "gemini" }, "cliId"],
  ])("refuses %s", (_label, patch, path) => {
    expect(paths(parseAgentCallUsage({ ...usage(), ...patch }))).toContain(path);
  });
});

describe("usage report", () => {
  const report = () => ({
    asOf: 1_760_000_000_000,
    pricesAsOf: "2026-11-03",
    clis: [
      { cliId: "claude-code", windows: [{ window: "five_hour", usedPercent: 36, resetsAt: 1_760_010_000_000 }], source: "request", asOf: 1_759_999_000_000, plan: "max", extraUsage: "off" },
      { cliId: "codex-cli", windows: [], note: "Codex comes later." },
    ],
    today: [
      {
        cliId: "claude-code",
        items: [{ itemId: ITEM_ID, title: "Add order export", agents: ["architect"], tokens: 10, durationMs: 60_000 }],
        itemCount: 1,
        tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
        durationMs: 60_000,
        helperCalls: 0,
      },
    ],
  });

  it("accepts a report with unknown plan windows", () => {
    expect(parseWith(UsageReportSchema, report())).toEqual({ ok: true, value: report() });
  });

  it("takes an empty today and a tool with only helper calls, and refuses a tool listed twice or a missing today", () => {
    const entry = report().today[0]!;
    const helperOnly = { ...entry, cliId: "codex-cli", items: [], itemCount: 0, helperCalls: 2 };
    expect(parseWith(UsageReportSchema, { ...report(), today: [] }).ok).toBe(true);
    expect(parseWith(UsageReportSchema, { ...report(), today: [entry, helperOnly] }).ok).toBe(true);
    expect(parseWith(UsageReportSchema, { ...report(), today: [entry, entry] }).ok).toBe(false);
    expect(parseWith(UsageReportSchema, { ...report(), today: { items: [], itemCount: 0 } }).ok).toBe(false);
    expect(parseWith(UsageReportSchema, { ...report(), today: undefined }).ok).toBe(false);
    expect(parseWith(UsageReportSchema, { ...report(), today: [{ ...entry, items: Array.from({ length: 4 }, () => entry.items[0]) }] }).ok).toBe(false);
  });

  it("refuses the day, workflow, model, repo and cost parts of the earlier report", () => {
    for (const patch of [{ range: 14 }, { scope: "all" }, { days: [] }, { workflows: [] }, { items: [] }, { totals: {} }, { models: [] }, { repos: [] }, { scan: {} }, { helpers: [] }]) {
      expect(parseWith(UsageReportSchema, { ...report(), ...patch }).ok).toBe(false);
    }
  });

  it.each([
    ["a price date that is not a date", { pricesAsOf: "November" }, "pricesAsOf"],
    ["an unknown plan source", { clis: [{ cliId: "claude-code", windows: [], source: "guess" }] }, "clis.0.source"],
  ])("refuses %s", (_label, patch, path) => {
    expect(paths(parseWith(UsageReportSchema, { ...report(), ...patch }))).toContain(path);
  });

  it("takes the weekly window the query asks for, and no other; the range and scope are gone", () => {
    expect(parseQuery({ type: "usage" }).ok).toBe(true);
    expect(parseQuery({ type: "usage", window: "previous" }).ok).toBe(true);
    expect(parseQuery({ type: "usage", window: "next" }).ok).toBe(false);
    expect(parseQuery({ type: "usage", range: 90 }).ok).toBe(false);
    expect(parseQuery({ type: "usage", scope: "all" }).ok).toBe(false);
  });

  // The usage schemas are strict, so an older client cannot ignore a field it does not know: these
  // two tests hold that a report without the newer fields, and with all of them, both parse.
  describe("the weekly blocks, forecast and billing", () => {
    const model = { model: "claude-sonnet-5-5", cliId: "claude-code", runs: 5, firstTryPassed: 4, avgAttempts: 1.2, tokensPerRun: 90_000, sharePerRun: 0.4, costPerRun: 0.2, durationMsPerRun: 600_000 };
    const itemRow = { itemId: ITEM_ID, title: "Add order export", runs: 2, tokens: 5000, tokamaPercent: 2.5, sharePercent: 1.5, costUsd: 0.4 };
    const full = () => {
      const base = report();
      return {
        ...base,
        clis: [
          {
            cliId: "claude-code",
            windows: [{ window: "weekly_all", usedPercent: 105, resetsAt: 1_760_100_000_000, startsAt: 1_759_495_200_000, forecast: { atResetPercent: 210, runsOutAt: 1_759_900_000_000 } }],
            billing: "plan",
          },
          { cliId: "codex-cli", windows: [], billing: "pay_per_use" },
        ],
        week: {
          window: "current",
          limits: [{ cliId: "claude-code", window: "weekly_all", startsAt: 1_759_495_200_000, endsAt: 1_760_100_000_000, usedPercent: 105, tokamaPercent: 70, outsidePercent: 35 }],
          steps: [
            {
              workflowId: "plan-and-build",
              stepId: "build",
              stepName: "Build",
              agentId: "builder",
              cliId: "claude-code",
              model: "claude-sonnet-5-5",
              runs: 2,
              itemCount: 1,
              tokens: 5000,
              tokamaPercent: 100,
              sharePercent: 70,
              costUsd: 0.4,
              costEstimated: true,
              items: [itemRow],
            },
          ],
          items: [{ ...itemRow, workflowId: "plan-and-build", cliId: "claude-code", agents: ["builder"] }],
          helpers: [{ cliId: "claude-code", model: "claude-haiku-5-5", calls: 2, tokens: 300, tokamaPercent: 0.2, sharePercent: 0.1, costUsd: 0.01 }],
          retries: [
            {
              cliId: "claude-code",
              tokens: 900,
              sharePercent: 12,
              causes: [{ kind: "check", command: "pnpm test", repoId: "orders-api", workflowId: "plan-and-build", stepId: "build", agentId: "builder", retries: 1, itemCount: 1, tokens: 900, sharePercent: 12, costUsd: 0.1 }],
            },
          ],
        },
        stepModels: [{ workflowId: "plan-and-build", stepId: "build", stepName: "Build", models: [model, { ...model, model: "claude-opus-5-5" }] }],
        agentModels: [{ agentId: "builder", models: [model] }],
      };
    };

    it("accepts a report without any of the newer fields", () => {
      expect(parseWith(UsageReportSchema, report())).toEqual({ ok: true, value: report() });
    });

    it("accepts a report with all of them, also over the limit", () => {
      expect(parseWith(UsageReportSchema, full())).toEqual({ ok: true, value: full() });
    });

    it.each([
      ["a step model table with one model", { stepModels: [{ workflowId: "plan-and-build", stepId: "build", stepName: "Build", models: [model] }] }, "stepModels.0.models"],
      ["an unknown billing", { clis: [{ cliId: "claude-code", windows: [], billing: "free" }] }, "clis.0.billing"],
      ["a week that is not current or previous", { week: { ...full().week, window: "next" } }, "week.window"],
      ["more than five items in a step", { week: { ...full().week, steps: [{ ...full().week.steps[0]!, items: Array(6).fill(itemRow) }] } }, "week.steps.0.items"],
      ["an unknown retry kind", { week: { ...full().week, retries: [{ cliId: "claude-code", tokens: 1, causes: [{ ...full().week.retries[0]!.causes[0]!, kind: "flaky" }] }] } }, "week.retries.0.causes.0.kind"],
    ])("refuses %s", (_label, patch, path) => {
      expect(paths(parseWith(UsageReportSchema, { ...full(), ...patch }))).toContain(path);
    });

    it("carries an item's usage on the item reply, and the reply parses without it", () => {
      const usage = { tokens: 5000, shares: [{ cliId: "claude-code", sharePercent: 1.2 }], retries: [{ stepIndex: 0, attempts: [2], tokensPercent: 40, failingCheck: "pnpm test" }] };
      expect(parseQueryResult("item", { item: item(), usage }).ok).toBe(true);
      expect(parseQueryResult("item", { item: item() }).ok).toBe(true);
      expect(parseQueryResult("item", { item: item(), usage: { ...usage, extra: 1 } }).ok).toBe(false);
    });
  });
});

describe("agent call events", () => {
  it.each([
    [{ type: "text", text: "hello" }],
    [{ type: "end", outcome: "completed", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
    [{ type: "end", outcome: "failed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, error: "exit 1" }],
    [{ type: "end", outcome: "completed", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, outputCut: true }],
    [{ type: "started", pid: 4242 }],
    [{ type: "rate_limit", status: "allowed", windows: [{ window: "five_hour", usedPercent: 12.5, resetsAt: 1_760_000_000_000 }] }],
    [
      {
        type: "end",
        outcome: "failed",
        usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
        modelUsage: { "claude-haiku-5-5": { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
        error: "Not logged in",
        errorKind: "auth",
        sessionId: "49dd4f9f-cdba-4d4c-ba9f-3c815dc5dc14",
        durationMs: 25,
      },
    ],
  ])("accepts %j", (event) => {
    expect(parseWith(AgentCallEventSchema, event).ok).toBe(true);
  });

  it.each([
    [{ type: "turn" }],
    [{ type: "tool_call", id: "t1", name: "Bash", kind: "command", input: { command: "npm test" } }],
    [{ type: "tool_call", id: "t2", name: "Edit", kind: "edit", input: { file_path: "a.ts", old: "x", new: { lines: [1, null] } } }],
  ])("accepts %j", (event) => {
    expect(parseWith(AgentCallEventSchema, event).ok).toBe(true);
  });

  it("refuses an end without usage", () => {
    expect(parseWith(AgentCallEventSchema, { type: "end", outcome: "completed" }).ok).toBe(false);
  });

  it.each([
    ["a tool call without an id", { type: "tool_call", id: "", name: "Bash", kind: "command", input: {} }],
    ["a tool call of an unknown kind", { type: "tool_call", id: "t1", name: "Bash", kind: "shell", input: {} }],
    ["a tool call whose input is not an object", { type: "tool_call", id: "t1", name: "Bash", kind: "command", input: "npm test" }],
    ["extra fields on a turn", { type: "turn", id: "m1" }],
    ["a started event without a pid", { type: "started", pid: 0 }],
    ["an outputCut that is false", { type: "end", outcome: "completed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCut: false }],
    ["an unknown error kind", { type: "end", outcome: "failed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, errorKind: "network" }],
    ["a negative rate-limit percent", { type: "rate_limit", status: "allowed", windows: [{ window: "five_hour", usedPercent: -1 }] }],
  ])("refuses %s", (_label, event) => {
    expect(parseWith(AgentCallEventSchema, event).ok).toBe(false);
  });
});

describe("engine API messages: input values", () => {
  it.each([['"yes"'], ['{"polluted":"1"}']])("refuse a __proto__ key with the value %s, and set no prototype", (value) => {
    const text = '{"apiVersion":' + API_VERSION + ',"kind":"command","requestId":"r1","command":{"type":"start_item","workflowId":"personal/incident","repoIds":[],"text":"x","inputs":{"__proto__":' + value + ',"ticket":"y"}}}';
    const parsed = parseClientMessage(JSON.parse(text));
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).toContain('must not have an input named \\"__proto__\\"');
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("engine API messages", () => {
  const valid = [
    {
      apiVersion: API_VERSION,
      kind: "command",
      requestId: "r1",
      command: {
        type: "start_item",
        workflowId: "builtin/plan-and-build",
        repoIds: ["orders-api"],
        text: "Add retries",
        options: { askBeforeCloud: false, notify: true },
      },
    },
    {
      apiVersion: API_VERSION,
      kind: "command",
      requestId: "r1a",
      command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "Checkout is slow", inputs: { environment: "prod", ticket: "NW-1042", alert: "p95 1.8s\nsecond line" } },
    },
    // A value over its cap reaches the engine, which refuses it by the input's label.
    {
      apiVersion: API_VERSION,
      kind: "command",
      requestId: "r1c",
      command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "x", inputs: { alert: "a".repeat(100_000) } },
    },
    {
      apiVersion: API_VERSION,
      kind: "command",
      requestId: "r1b",
      command: { type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: "Why is the name cut?", readRepoIds: ["payments-api", "inventory-service"] },
    },
    {
      apiVersion: API_VERSION,
      kind: "command",
      requestId: "r2",
      command: { type: "resolve_decision", itemId: ITEM_ID, decisionId: DECISION_ID, choice: "approve" },
    },
    { apiVersion: API_VERSION, kind: "command", requestId: "r3", command: { type: "stop_item", itemId: ITEM_ID } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r4", query: { type: "board" } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r5", query: { type: "item", itemId: ITEM_ID } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r6", query: { type: "setup" } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r6a", query: { type: "item_inputs", itemId: ITEM_ID } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r7", query: { type: "suggest_workflow", text: "5xx on /cart" } },
    { apiVersion: API_VERSION, kind: "reply", requestId: "r4", result: { ok: true, data: { items: [] } } },
    { apiVersion: API_VERSION, kind: "reply", requestId: "r5", result: { ok: false, error: { code: "not_found", message: "no item" } } },
    { apiVersion: API_VERSION, kind: "event", seq: 0, event: { type: "item_updated", item: item() } },
    { apiVersion: API_VERSION, kind: "event", seq: 1, event: { type: "usage_changed" } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r8", query: { type: "usage", window: "previous" } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r9", query: { type: "item_diff", itemId: ITEM_ID } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r10", query: { type: "item_diff", itemId: ITEM_ID, flag: "checks_off" } },
    { apiVersion: API_VERSION, kind: "query", requestId: "r11", query: { type: "decision_diff", itemId: ITEM_ID, decisionId: DECISION_ID, flag: "outside_plan" } },
  ];

  it.each(valid.map((message) => [`${message.kind} ${JSON.stringify(message).slice(0, 60)}`, message]))(
    "accepts %s",
    (_label, message) => {
      const result = parseEngineMessage(message);
      expect(result).toEqual({ ok: true, value: message });
    },
  );

  it("survives a JSON round trip", () => {
    for (const message of valid) expect(parseEngineMessage(JSON.parse(JSON.stringify(message))).ok).toBe(true);
  });

  it("requires apiVersion", () => {
    expect(paths(parseEngineMessage(without(valid[0] ?? {}, "apiVersion")))).toContain("apiVersion");
  });

  it("refuses another apiVersion", () => {
    expect(paths(parseEngineMessage({ ...valid[3], apiVersion: API_VERSION + 1 }))).toContain("apiVersion");
  });

  it.each([
    ["an unknown kind", { apiVersion: API_VERSION, kind: "rpc", requestId: "r1" }],
    ["an unknown command", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "delete_everything" } }],
    ["an empty requestId", { apiVersion: API_VERSION, kind: "query", requestId: "", query: { type: "item", itemId: ITEM_ID } }],
    ["a decision without an id", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "resolve_decision", itemId: ITEM_ID, choice: "approve" } }],
    ["an item diff without an item", { apiVersion: API_VERSION, kind: "query", requestId: "r1", query: { type: "item_diff" } }],
    ["an item diff for a flag that does not exist", { apiVersion: API_VERSION, kind: "query", requestId: "r1", query: { type: "item_diff", itemId: ITEM_ID, flag: "protected" } }],
    ["an inputs query without an item", { apiVersion: API_VERSION, kind: "query", requestId: "r1", query: { type: "item_inputs" } }],
    ["an inputs query with an extra key", { apiVersion: API_VERSION, kind: "query", requestId: "r1", query: { type: "item_inputs", itemId: ITEM_ID, input: "alert" } }],
    ["an item diff with an extra key", { apiVersion: API_VERSION, kind: "query", requestId: "r1", query: { type: "item_diff", itemId: ITEM_ID, base: "main" } }],
    ["a blank start text", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "builtin/quick-fix", repoIds: [], text: " \n " } }],
    ["an empty list of repos to read", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: "x", readRepoIds: [] } }],
    ["a repo to read that is not an id", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: "x", readRepoIds: ["../x"] } }],
    ["an input value that is not text", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "x", inputs: { alert: 5 } } }],
    ["an input id that is not an id", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "x", inputs: { "Not An Id": "x" } } }],
    ["more than ten input values", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "x", inputs: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`in-${i}`, "x"])) } }],
    ["an input value far over a frame", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "personal/incident", repoIds: [], text: "x", inputs: { alert: "a".repeat(300_000) } } }],
    ["an unknown start option", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "start_item", workflowId: "builtin/quick-fix", repoIds: [], text: "x", options: { yolo: true } } }],
    ["an empty choice", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "resolve_decision", itemId: ITEM_ID, decisionId: DECISION_ID, choice: "" } }],
    ["the removed approve_step command", { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "approve_step", itemId: ITEM_ID, stepIndex: 0 } }],
    ["a negative seq", { apiVersion: API_VERSION, kind: "event", seq: -1, event: { type: "item_updated", item: item() } }],
    ["an event with an invalid record", { apiVersion: API_VERSION, kind: "event", seq: 2, event: { type: "item_updated", item: { ...item(), schemaVersion: 9 } } }],
    ["reply data that is not JSON", { apiVersion: API_VERSION, kind: "reply", requestId: "r1", result: { ok: true, data: () => 1 } }],
    ["extra fields", { ...valid[2], token: "secret" }],
  ])("refuses %s", (_label, message) => {
    expect(parseEngineMessage(message).ok).toBe(false);
  });
});

describe("direction-specific parsers", () => {
  const command = { apiVersion: API_VERSION, kind: "command", requestId: "r1", command: { type: "stop_item", itemId: ITEM_ID } };
  const query = { apiVersion: API_VERSION, kind: "query", requestId: "r2", query: { type: "item", itemId: ITEM_ID } };
  const reply = { apiVersion: API_VERSION, kind: "reply", requestId: "r2", result: { ok: true, data: null } };
  const event = { apiVersion: API_VERSION, kind: "event", seq: 0, event: { type: "item_updated", item: item() } };

  it("parseClientMessage accepts commands and queries only", () => {
    expect([command, query, reply, event].map((message) => parseClientMessage(message).ok)).toEqual([true, true, false, false]);
  });

  it("parseServerMessage accepts replies and events only", () => {
    expect([command, query, reply, event].map((message) => parseServerMessage(message).ok)).toEqual([false, false, true, true]);
  });

  it("parseQuery and parseCommand take a bare query or command", () => {
    expect(parseQuery(query.query)).toEqual({ ok: true, value: query.query });
    expect(parseCommand(command.command)).toEqual({ ok: true, value: command.command });
    expect(parseQuery(command.command).ok).toBe(false);
    expect(parseCommand(query.query).ok).toBe(false);
    expect(parseQuery({ type: "board", extra: 1 }).ok).toBe(false);
    expect(parseQuery(query).ok).toBe(false);
  });
});

describe("id parsers", () => {
  it.each([
    ["workflow", parseWorkflowId, "plan-and-build", "-plan"],
    ["agent", parseAgentId, "local-investigator", "a".repeat(65)],
    ["item", parseItemId, ITEM_ID, CALL_ID],
    ["call", parseCallId, CALL_ID, "call_"],
    ["decision", parseDecisionId, DECISION_ID, ITEM_ID],
  ] as const)("%s id: accepts its format, refuses others", (_label, parse, valid, invalid) => {
    expect(parse(valid)).toEqual({ ok: true, value: valid });
    expect(parse(invalid).ok).toBe(false);
    expect(parse(42).ok).toBe(false);
  });
});

describe("handshake messages", () => {
  it("accepts a hello with any integer apiVersion and unknown fields", () => {
    const hello = { kind: "hello", apiVersion: API_VERSION + 7, token: "t0k", client: "future" };
    expect(parseHelloMessage(hello)).toMatchObject({ ok: true, value: { apiVersion: API_VERSION + 7 } });
  });

  it.each([
    ["no token", { kind: "hello", apiVersion: 1 }],
    ["an empty token", { kind: "hello", apiVersion: 1, token: "" }],
    ["a fractional version", { kind: "hello", apiVersion: 1.5, token: "t" }],
    ["a query instead", { apiVersion: 1, kind: "query", requestId: "r1", query: { type: "item", itemId: ITEM_ID } }],
  ])("refuses a hello with %s", (_label, hello) => {
    expect(parseHelloMessage(hello).ok).toBe(false);
  });

  it("reads welcomes and connection errors of any version", () => {
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1" }).ok).toBe(true);
    const refusal = { kind: "connection_error", apiVersion: 9, code: "unsupported_version", message: "engine speaks 9" };
    expect(parseHandshakeReply(refusal)).toEqual({ ok: true, value: refusal });
    expect(parseHandshakeReply({ kind: "connection_error", apiVersion: 1, code: "", message: "" }).ok).toBe(false);
  });

  it("reads runningItems in a welcome and a version refusal, and refuses a negative count", () => {
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", runningItems: 2 })).toMatchObject({ ok: true, value: { runningItems: 2 } });
    expect(parseHandshakeReply({ kind: "connection_error", apiVersion: 1, code: "unsupported_version", message: "m", runningItems: 0 })).toMatchObject({ ok: true, value: { runningItems: 0 } });
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", runningItems: -1 }).ok).toBe(false);
  });

  it("reads startedAt in a welcome, and refuses a zero, a fraction or a text", () => {
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", startedAt: 1_764_000_000_000 })).toMatchObject({ ok: true, value: { startedAt: 1_764_000_000_000 } });
    for (const bad of [0, -1, 1.5, "1764000000000"]) expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", startedAt: bad }).ok).toBe(false);
  });

  it("reads engineVersion in a welcome and a version refusal, and refuses an empty or oversized one", () => {
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", engineVersion: "0.3.1" })).toMatchObject({ ok: true, value: { engineVersion: "0.3.1" } });
    expect(parseHandshakeReply({ kind: "connection_error", apiVersion: 1, code: "unsupported_version", message: "m", engineVersion: "0.3.1" })).toMatchObject({ ok: true, value: { engineVersion: "0.3.1" } });
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1" })).toEqual({ ok: true, value: { kind: "welcome", apiVersion: 1, engineId: "e1" } });
    // Any label passes the handshake; only the client decides whether it can compare it.
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", engineVersion: "1.0.0-beta+exp.sha.5114f85" }).ok).toBe(true);
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", engineVersion: "" }).ok).toBe(false);
    expect(parseHandshakeReply({ kind: "welcome", apiVersion: 1, engineId: "e1", engineVersion: "1".repeat(129) }).ok).toBe(false);
  });

  it("accepts a shutdown request of any version as an opening message, and needs its token", () => {
    expect(parseOpeningMessage({ kind: "shutdown", apiVersion: API_VERSION + 4, token: "t0k", extra: 1 })).toMatchObject({ ok: true, value: { kind: "shutdown" } });
    expect(parseOpeningMessage({ kind: "hello", apiVersion: 1, token: "t0k" })).toMatchObject({ ok: true, value: { kind: "hello" } });
    expect(parseOpeningMessage({ kind: "shutdown", apiVersion: 1 }).ok).toBe(false);
    expect(parseShutdownReply({ kind: "shutdown_accepted", apiVersion: 1 }).ok).toBe(true);
    expect(parseShutdownReply({ kind: "connection_error", apiVersion: 1, code: "bad_message", message: "m" }).ok).toBe(true);
  });

  it("reads ifIdle in a shutdown request, and shutdown_refused with its count as a reply", () => {
    expect(parseOpeningMessage({ kind: "shutdown", apiVersion: API_VERSION, token: "t0k", ifIdle: true })).toMatchObject({ ok: true, value: { ifIdle: true } });
    expect(parseOpeningMessage({ kind: "shutdown", apiVersion: API_VERSION, token: "t0k" })).toEqual({ ok: true, value: { kind: "shutdown", apiVersion: API_VERSION, token: "t0k" } });
    expect(parseOpeningMessage({ kind: "shutdown", apiVersion: API_VERSION, token: "t0k", ifIdle: "yes" }).ok).toBe(false);
    expect(parseShutdownReply({ kind: "shutdown_refused", apiVersion: API_VERSION, runningItems: 3 })).toMatchObject({ ok: true, value: { kind: "shutdown_refused", runningItems: 3 } });
    expect(parseShutdownReply({ kind: "shutdown_refused", apiVersion: API_VERSION, runningItems: -1 }).ok).toBe(false);
    // An engine that could not count its items says no number.
    expect(parseShutdownReply({ kind: "shutdown_refused", apiVersion: API_VERSION }).ok).toBe(true);
  });

  it("starts ifIdle at the API version that added it", () => {
    expect(SHUTDOWN_IF_IDLE_SINCE).toBe(15);
    expect(API_VERSION).toBeGreaterThanOrEqual(SHUTDOWN_IF_IDLE_SINCE);
  });

  it("keeps handshake messages out of the normal message parsers", () => {
    expect(parseClientMessage({ kind: "hello", apiVersion: API_VERSION, token: "t" }).ok).toBe(false);
    expect(parseServerMessage({ kind: "welcome", apiVersion: API_VERSION, engineId: "e1" }).ok).toBe(false);
  });
});

describe("suggest_workflow reply", () => {
  it("takes an optional reason, and only the value question", () => {
    expect(parseQueryResult("suggest_workflow", { workflowId: "builtin/ask" }).ok).toBe(true);
    expect(parseQueryResult("suggest_workflow", { workflowId: "builtin/ask", reason: "question" }).ok).toBe(true);
    expect(parseQueryResult("suggest_workflow", { workflowId: "builtin/ask", reason: "other" }).ok).toBe(false);
  });
});

describe("check command length", () => {
  it("allows MAX_CHECK_CHARS (500) characters per check in add_repo and in a repo suggestion, and no more", () => {
    expect(MAX_CHECK_CHARS).toBe(500);
    const check = (length: number) => "x".repeat(length);
    expect(parseCommand({ type: "add_repo", path: "/a", checks: [check(500)] }).ok).toBe(true);
    expect(parseCommand({ type: "add_repo", path: "/a", checks: [check(501)] }).ok).toBe(false);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [check(500)] }).ok).toBe(true);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [check(501)] }).ok).toBe(false);
    const suggestion = { path: "/a", displayPath: "/a", gitRepo: true, hasCommits: true, branch: "main", id: "a", checksFrom: [], setup: null, setupFrom: null, defaultBranch: "main", branches: [{ name: "main", group: "default" }], moreBranches: 0, fallbackCheck: null, fallbackFromPackage: false, mcpServers: { names: [], more: 0, files: [], start: false, changed: [] }, firstCommit: null, problem: null };
    expect(parseQueryResult("suggest_repo", { ...suggestion, checks: [check(500)] }).ok).toBe(true);
    expect(parseQueryResult("suggest_repo", { ...suggestion, checks: [check(501)] }).ok).toBe(false);
    expect(parseCommand({ type: "init_repo", path: "/a", baseBranch: "main" }).ok).toBe(true);
    expect(parseCommand({ type: "first_commit", path: "/a" }).ok).toBe(true);
    expect(parseQueryResult("suggest_repo", { ...suggestion, checks: [], firstCommit: { files: 2, bytes: 3, sample: [{ path: "a", bytes: 1 }, { path: "b", bytes: 2 }], more: [], addsGitignore: true, leftOut: [{ name: "node_modules/", files: null }], refusal: null } }).ok).toBe(true);
  });
});

describe("setup command in repo messages", () => {
  it("is optional and at most MAX_CHECK_CHARS long in add_repo and update_repo", () => {
    expect(parseCommand({ type: "add_repo", path: "/a", setup: "pnpm install" }).ok).toBe(true);
    expect(parseCommand({ type: "add_repo", path: "/a", setup: "x".repeat(501) }).ok).toBe(false);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], setup: "" }).ok).toBe(true);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], setup: "x".repeat(501) }).ok).toBe(false);
  });

  it("lets try_checks run a setup command with no checks, and nothing with neither", () => {
    expect(parseCommand({ type: "try_checks", path: "/a", checks: [], setup: "npm ci" }).ok).toBe(true);
    expect(parseCommand({ type: "try_checks", path: "/a", checks: [] }).ok).toBe(false);
    expect(parseCommand({ type: "try_checks", path: "/a", checks: [{ command: "npm test" }] }).ok).toBe(true);
  });

  it("names the folder of try_checks by a full path or a repo id, exactly one", () => {
    const checks = [{ command: "npm test" }];
    expect(parseCommand({ type: "try_checks", repoId: "orders-api", checks }).ok).toBe(true);
    expect(parseCommand({ type: "try_checks", repoId: "Not An Id!", checks }).ok).toBe(false);
    expect(parseCommand({ type: "try_checks", repoId: "orders-api", path: "/a", checks }).ok).toBe(false);
    expect(parseCommand({ type: "try_checks", checks }).ok).toBe(false);
  });

  it("is optional on a repo summary", () => {
    expect(RepoSummarySchema.safeParse({ id: "orders-api", baseBranch: "main", checks: [] }).success).toBe(true);
    expect(RepoSummarySchema.safeParse({ id: "orders-api", baseBranch: "main", checks: [], setup: "npm ci" }).success).toBe(true);
  });
});

describe("the repo's own MCP servers in the API", () => {
  const answer = (patch: object = {}) => ({ names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: false, changed: [], ...patch });

  it("takes the choice on add_repo and update_repo, and approval names on update_repo only", () => {
    expect(parseCommand({ type: "add_repo", path: "/a", startMcpServers: true }).ok).toBe(true);
    expect(parseCommand({ type: "add_repo", path: "/a", startMcpServers: "yes" }).ok).toBe(false);
    expect(parseCommand({ type: "add_repo", path: "/a", approveMcpServers: ["sql"] }).ok).toBe(false);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], startMcpServers: false }).ok).toBe(true);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], approveMcpServers: ["metrics"] }).ok).toBe(true);
    // A fingerprint is never sent by a client: the engine reads the definitions itself.
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], approveMcpServers: { metrics: "a".repeat(64) } }).ok).toBe(false);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], approveMcpServers: [] }).ok).toBe(false);
    expect(parseCommand({ type: "update_repo", repoId: "a", baseBranch: "main", checks: [], approveMcpServers: Array.from({ length: 21 }, (_, i) => `s${i}`) }).ok).toBe(false);
  });

  it("parses the repo_mcp_servers query and its reply, with at most 20 names", () => {
    expect(parseQuery({ type: "repo_mcp_servers", repoId: "orders-api" }).ok).toBe(true);
    expect(parseQuery({ type: "repo_mcp_servers", repoId: "Not An Id" }).ok).toBe(false);
    expect(parseQueryResult("repo_mcp_servers", answer()).ok).toBe(true);
    expect(parseQueryResult("repo_mcp_servers", answer({ names: Array.from({ length: 20 }, (_, i) => `s${i}`), more: 5, start: true, changed: ["s1"] })).ok).toBe(true);
    expect(parseQueryResult("repo_mcp_servers", answer({ names: Array.from({ length: 21 }, (_, i) => `s${i}`) })).ok).toBe(false);
    expect(parseQueryResult("repo_mcp_servers", answer({ names: ["x".repeat(100)] })).ok).toBe(true);
    expect(parseQueryResult("repo_mcp_servers", answer({ names: ["x".repeat(101)] })).ok).toBe(false);
    expect(parseQueryResult("repo_mcp_servers", answer({ files: ["package.json"] })).ok).toBe(false);
    expect(parseQueryResult("repo_mcp_servers", answer({ files: [".mcp.json", ".codex/config.toml"] })).ok).toBe(true);
    expect(parseQueryResult("repo_mcp_servers", answer({ more: -1 })).ok).toBe(false);
    // Names only: a definition has no place in the reply.
    expect(parseQueryResult("repo_mcp_servers", answer({ servers: { sql: { command: "sql-mcp" } } })).ok).toBe(false);
  });

  it("names the left-out servers in the start event with a reason, 1 to 100 of them", () => {
    const started = (repoServersSkipped: unknown) => AgentCallEventSchema.safeParse({ type: "started", pid: 10, repoServersSkipped }).success;
    const server = (name: string, reason = "off") => ({ name, reason });
    for (const reason of ["off", "not_approved", "changed", "unchecked"]) expect(started([server("sql", reason)])).toBe(true);
    expect(started(Array.from({ length: 100 }, (_, i) => server(`s${i}`)))).toBe(true);
    expect(started([])).toBe(false);
    expect(started(Array.from({ length: 101 }, (_, i) => server(`s${i}`)))).toBe(false);
    expect(started([server("")])).toBe(false);
    // A bare name, an unknown reason and an extra key are no entry.
    expect(started(["sql"])).toBe(false);
    expect(started([server("sql", "hidden")])).toBe(false);
    expect(started([{ ...server("sql"), definition: "x" }])).toBe(false);
  });
});

describe("base branch choices", () => {
  const list = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `feature/receipt-tax-${index}`, group: "other" }));
  const reply = (patch: object) => ({ defaultBranch: "main", branches: [{ name: "main", group: "default" }], moreBranches: 0, ...patch });

  it("parses the repo_branches query and its reply", () => {
    expect(parseQuery({ type: "repo_branches", repoId: "orders-api" }).ok).toBe(true);
    expect(parseQuery({ type: "repo_branches", repoId: "Not An Id" }).ok).toBe(false);
    expect(parseQueryResult("repo_branches", reply({})).ok).toBe(true);
    expect(parseQueryResult("repo_branches", reply({ defaultBranch: null, branches: [] })).ok).toBe(true);
  });

  it("carries at most 200 branches of at most 100 characters, with a known group", () => {
    expect(parseQueryResult("repo_branches", reply({ branches: list(200), moreBranches: 54 })).ok).toBe(true);
    expect(parseQueryResult("repo_branches", reply({ branches: list(201) })).ok).toBe(false);
    expect(parseQueryResult("repo_branches", reply({ branches: [{ name: "x".repeat(100), group: "other" }] })).ok).toBe(true);
    expect(parseQueryResult("repo_branches", reply({ branches: [{ name: "x".repeat(101), group: "other" }] })).ok).toBe(false);
    expect(parseQueryResult("repo_branches", reply({ branches: [{ name: "main", group: "remote" }] })).ok).toBe(false);
    expect(parseQueryResult("repo_branches", reply({ moreBranches: -1 })).ok).toBe(false);
  });
});

describe("query results", () => {
  it("parses board and item data", () => {
    const counts = [
      { day: "2026-11-24", workflowId: "builtin/quick-fix", repoIds: ["orders-api"], done: 2, failed: 1, stopped: 1, stoppedOnDisk: 1 },
      { day: null, workflowId: "builtin/quick-fix", repoIds: [], done: 7, failed: 0, stopped: 0, stoppedOnDisk: 0 },
    ];
    expect(parseQueryResult("board", { items: [item()], counts })).toEqual({ ok: true, value: { items: [item()], counts } });
    expect(parseQueryResult("item", { item: item() })).toEqual({ ok: true, value: { item: item() } });
  });

  it("refuses data of the wrong shape", () => {
    expect(parseQueryResult("board", { item: item() }).ok).toBe(false);
    // A board reply carries its counts; a count names a real day and is never negative.
    expect(parseQueryResult("board", { items: [] }).ok).toBe(false);
    expect(parseQueryResult("board", { items: [], counts: [{ day: "yesterday", workflowId: "builtin/quick-fix", repoIds: [], done: 1, failed: 0, stopped: 0, stoppedOnDisk: 0 }] }).ok).toBe(false);
    expect(parseQueryResult("board", { items: [], counts: [{ day: null, workflowId: "builtin/quick-fix", repoIds: [], done: -1, failed: 0, stopped: 0, stoppedOnDisk: 0 }] }).ok).toBe(false);
    expect(parseQueryResult("item", { item: { ...item(), state: "lost" } }).ok).toBe(false);
  });
});

describe("item diff query result", () => {
  const sha = "a".repeat(40);
  const tree = { files: [], moreFiles: 0, cut: false };
  const worktree = { repoId: "orders-api", dir: ".tokama/wt/a1b2c3d4", branch: "tokama/a1b2c3d4", baseCommit: sha };

  it.each([
    ["worktree", { kind: "worktree", ...tree, worktree }],
    ["merged", { kind: "merged", ...tree, repoId: "orders-api", baseBranch: "main", commit: sha, parent: "b".repeat(40) }],
    ["gone", { kind: "gone", repoId: "orders-api", commit: sha }],
    ["none", { kind: "none" }],
  ])("accepts a %s change", (_kind, change) => {
    expect(parseQueryResult("item_diff", change)).toEqual({ ok: true, value: change });
  });

  it("carries the flagged lines of a file, and refuses a flagged line that is not a line number", () => {
    const file = { path: "src/a.ts", status: "modified", added: 1, removed: 0, binary: false, hunks: [], cut: false };
    const diff = (flagged: number[]) => ({ ...tree, files: [{ ...file, flagged }] });
    expect(parseQueryResult("decision_diff", { ...diff([3, 9]), worktree }).ok).toBe(true);
    expect(parseQueryResult("decision_diff", { ...diff([0]), worktree }).ok).toBe(false);
  });

  it("carries the flags of a change summary, each kind named, with at most 20 paths", () => {
    const flag = { kind: "new_packages", count: 1, paths: ["package.json"], more: 0, names: ["left-pad 1.3.0"] };
    const change = (flags: object[]) => ChangeSummarySchema.safeParse({ files: 1, added: 1, removed: 0, flags, linesScanned: false }).success;
    expect(change([flag])).toBe(true);
    expect(change([{ ...flag, kind: "protected" }])).toBe(false);
    expect(change([{ ...flag, paths: Array.from({ length: 21 }, (_, i) => `f${i}`) }])).toBe(false);
    expect(change([{ ...flag, count: 0 }])).toBe(false);
  });

  it("refuses a commit that is not a git object id", () => {
    expect(parseQueryResult("item_diff", { kind: "gone", repoId: "orders-api", commit: "main" }).ok).toBe(false);
  });
});

describe("itemStage", () => {
  const steps = (...states: string[]) =>
    states.map((state, index) => ({ name: `s${index}`, stage: index === 0 ? "working" : "review", state, data: "none" }));
  const stageOf = (state: string, stepStates: string[]) => {
    const parsed = parseItemRecord({ ...item(), state, steps: steps(...stepStates) });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    return itemStage(parsed.value);
  };

  it.each([
    ["queued", ["pending", "pending"], "queued"],
    ["running", ["running", "pending"], "working"],
    ["needs_you", ["passed", "needs_you"], "review"],
    ["done", ["passed", "passed"], "done"],
    ["stopped", ["stopped", "pending"], "done"],
  ])("puts a %s item with steps %j in %s", (state, stepStates, stage) => {
    expect(stageOf(state, stepStates)).toBe(stage);
  });
});

describe("findings of a finished item", () => {
  const findings = (cause: string) => ({ source: "findings" as const, headline: cause, points: [], morePoints: 0, bodyBytes: 10, findings: { cause, evidence: [] } });
  const attempt = (n: number, cause: string, followUp = false) => ({ attempt: n, result: "passed" as const, said: findings(cause), ...(followUp && { reply: { toAttempt: 1, sameSession: true, followUp: true as const } }) });
  const step = (doneWhen: string, ...attempts: object[]) => ({ doneWhen, attempts });
  const ended = { state: "done" as const, outcome: { kind: "done" as const }, finish: undefined };

  it("findingsOf: the findings attempt, never a follow-up's answer; nothing for a step that wrote no findings", () => {
    const steps = [step("agent finishes", attempt(1, "Pool is too small."), attempt(2, "Answer to a follow-up.", true))];
    expect(findingsOf({ steps } as never)?.headline).toBe("Pool is too small.");
    expect(findingsOf({ steps: [step("agent finishes", { attempt: 1, result: "passed", said: { ...findings("x"), findings: undefined } })] } as never)).toBeUndefined();
    expect(findingsOf({ steps: [] } as never)).toBeUndefined();
  });

  it("followUpOffered: a done item whose last step wrote findings by itself; not one that waited for you, one that runs, or one stopped", () => {
    const by = { ...ended, steps: [step("agent finishes", attempt(1, "Pool is too small."))] } as never;
    expect(followUpOffered(by)).toBe(true);
    expect(followUpOffered({ ...(by as object), steps: [step("you approve", attempt(1, "Pool is too small."))] } as never)).toBe(false);
    expect(followUpOffered({ ...(by as object), finish: { worktreeRemoved: false, running: "discard" } } as never)).toBe(false);
    expect(followUpOffered({ ...(by as object), state: "running", outcome: undefined } as never)).toBe(false);
    expect(followUpOffered({ ...(by as object), state: "stopped", outcome: { kind: "stopped" } } as never)).toBe(false);
    // An item that committed, merged or pushed is not asked about again.
    const done = (by as { outcome: object }).outcome;
    expect(followUpOffered({ ...(by as object), outcome: { ...done, commits: [{ repoId: "orders-api", commit: "a".repeat(40) }] } } as never)).toBe(false);
    expect(followUpOffered({ ...(by as object), finish: { worktreeRemoved: true, merged: { baseBranch: "main", commit: "a".repeat(40) } } } as never)).toBe(false);
    expect(followUpOffered({ ...(by as object), finish: { worktreeRemoved: false, pushed: true } } as never)).toBe(false);
  });

  it("followUpWorkflowOk: a workflow that only reads and delivers findings, and neither commits nor opens a pull request", () => {
    const reads = { uses: { repos: { picked: "read" } }, finish: ["findings"] };
    expect(followUpWorkflowOk(reads)).toBe(true);
    expect(followUpWorkflowOk({ ...reads, finish: ["commit", "findings"] })).toBe(false);
    expect(followUpWorkflowOk({ ...reads, finish: ["pull-request", "findings"] })).toBe(false);
    expect(followUpWorkflowOk({ ...reads, finish: ["commit"] })).toBe(false);
    expect(followUpWorkflowOk({ ...reads, uses: { repos: { picked: "edit" } } })).toBe(false);
  });

  it("replyAttemptOf: steps over a run failure and a follow-up that was stopped, not over a plain stopped attempt", () => {
    const attempts = [{ result: "passed" }, { result: "stopped", reply: { followUp: true as const } }, { result: "run_failed" }];
    expect(replyAttemptOf(attempts)).toBe(attempts[0]);
    const plain = [{ result: "passed" }, { result: "stopped" }];
    expect(replyAttemptOf(plain)).toBe(plain[1]);
    expect(replyAttemptOf([])).toBeUndefined();
  });
});

describe("workHeadline", () => {
  const said = (headline: string, extra: object = {}) => ({ source: "headline" as const, headline, points: [], morePoints: 0, bodyBytes: 0, ...extra });
  const step = (state: string, ...attempts: object[]) => ({ state, attempts });
  const changed = { delta: { files: 2 } };
  const unchanged = { delta: { files: 0 } };

  it("is the headline of the last passed step that changed files, from its last attempt", () => {
    const build = step("passed", { attempt: 1, ...changed, said: said("First try.") }, { attempt: 2, ...changed, said: said("Whole change.") });
    const review = step("passed", { attempt: 1, ...unchanged, said: said("Reads well.", { review: { mustFix: [], moreMustFix: 0 } }) });
    expect(workHeadline({ steps: [build, review] } as never)).toBe("Whole change.");
  });

  it("skips a step that did not pass, a follow-up answer and first lines the agent did not write as a headline", () => {
    const failed = step("failed", { attempt: 1, ...changed, said: said("Never mind.") });
    const followUp = step("passed", { attempt: 1, ...changed, said: said("Own words.") }, { attempt: 2, said: said("Answer."), reply: { toAttempt: 1, sameSession: true, followUp: true } });
    expect(workHeadline({ steps: [followUp, failed] } as never)).toBe("Own words.");
    expect(workHeadline({ steps: [step("passed", { attempt: 1, ...changed, said: said("The first line of the reply", { source: "first_lines" }) })] } as never)).toBeUndefined();
    expect(workHeadline({ steps: [step("passed", { attempt: 1, ...changed })] } as never)).toBeUndefined();
    expect(workHeadline({ steps: [] })).toBeUndefined();
  });

  it("has none when the step that changed files wrote no headline, even if the plan before it has one", () => {
    const plan = step("passed", { attempt: 1, ...unchanged, said: said("Plan: three files, one test.") });
    const build = step("passed", { attempt: 1, ...changed, said: said("The first line of the reply", { source: "first_lines" }) });
    const review = step("passed", { attempt: 1, ...unchanged, said: said("Reads well.", { review: { mustFix: [], moreMustFix: 0 } }) });
    expect(workHeadline({ steps: [plan, build, review] } as never)).toBeUndefined();
    const retried = step("passed", { attempt: 1, ...changed, said: said("First try.") }, { attempt: 2, ...unchanged, said: said("The first line", { source: "first_lines" }) });
    expect(workHeadline({ steps: [plan, retried] } as never)).toBeUndefined();
  });

  it("does not take the headline of a read-only step that runs after the step that changed files", () => {
    const build = step("passed", { attempt: 1, ...changed, said: said("Whole change.") });
    const summary = step("passed", { attempt: 1, ...unchanged, said: said("Summary of the run.") });
    const noDelta = step("passed", { attempt: 1, said: said("Checked by hand.") });
    expect(workHeadline({ steps: [build, summary, noDelta] } as never)).toBe("Whole change.");
  });
});

describe("setup query result", () => {
  const setup = {
    repos: [{ id: "orders-api", baseBranch: "main", checks: [] }],
    connections: [{ id: "postgres-prod", name: "Postgres · prod", type: "Postgres" }],
    agents: [{ id: "architect", name: "Architect", cliId: "claude-code", model: "opus", runsOn: "cloud" }],
    workflows: [
      {
        id: "orders-api/review-only",
        name: "Review only",
        kind: "task",
        connections: [{ connectionId: "postgres-prod", access: "read-only" }],
        steps: [
          { name: "Review", stage: "review", agentId: "architect", data: "repo-and-diff", uses: [{ connectionId: "postgres-prod", access: "read-only" }] },
          { name: "Build", stage: "working", agentId: "architect", data: "repo-and-diff", checks: { from: "repo" } },
        ],
        start: { needs: ["text", "repo"], askBeforeCloud: false },
        setup: "pnpm install",
        warnings: [],
      },
    ],
    health: {
      git: { ok: true, version: "git version 2.54.0" },
      clis: [{ cliId: "claude-code", installed: true, loggedIn: false, message: "Claude Code is not logged in." }],
      config: [{ file: "repos.yaml", message: "repos.yaml line 2: base_branch is missing" }],
    },
  };

  it("accepts a valid result", () => {
    expect(parseQueryResult("setup", setup)).toEqual({ ok: true, value: setup });
  });

  it("passes a workflow's icon and tag colour through", () => {
    const tagged = { ...setup, workflows: [{ ...setup.workflows[0], icon: "screwdriver-wrench", color: "moss" }] };
    expect(parseQueryResult("setup", tagged)).toEqual({ ok: true, value: tagged });
  });

  it("passes the secret store entry through, with or without its reason", () => {
    for (const secrets of [{ ok: true }, { ok: false, message: "No keyring is running in this session" }]) {
      const checked = { ...setup, health: { ...setup.health, secrets } };
      expect(parseQueryResult("setup", checked)).toEqual({ ok: true, value: checked });
    }
  });

  it.each([
    ["without ok", { message: "x" }, "health.secrets.ok"],
    ["with an empty reason", { ok: false, message: "" }, "health.secrets.message"],
    ["with another field", { ok: true, secret: "x" }, "health.secrets"],
  ])("refuses a secret store entry %s", (_label, secrets, path) => {
    expect(paths(parseQueryResult("setup", { ...setup, health: { ...setup.health, secrets } }))).toContain(path);
  });

  it("passes a workflow's inputs through, in order", () => {
    const inputs = [
      { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
      { id: "alert", label: "Alert", type: "text", required: false },
    ];
    const asking = { ...setup, workflows: [{ ...setup.workflows[0], inputs }] };
    expect(parseQueryResult("setup", asking)).toEqual({ ok: true, value: asking });
  });

  it.each([
    ["an empty list of inputs", []],
    ["an input with an unknown type", [{ id: "a", label: "A", type: "date", required: false }]],
    ["a choice with one option", [{ id: "a", label: "A", type: "choice", options: ["x"], required: false }]],
    ["options on a line", [{ id: "a", label: "A", type: "line", options: ["x", "y"], required: false }]],
    ["an input without required", [{ id: "a", label: "A", type: "line" }]],
  ])("refuses %s in a workflow's inputs", (_label, inputs) => {
    expect(paths(parseQueryResult("setup", { ...setup, workflows: [{ ...setup.workflows[0], inputs }] })).some((path) => path.startsWith("workflows.0.inputs"))).toBe(true);
  });

  it("passes an agent's icon through", () => {
    const iconed = { ...setup, agents: [{ ...setup.agents[0], icon: "compass" }] };
    expect(parseQueryResult("setup", iconed)).toEqual({ ok: true, value: iconed });
  });

  it("refuses an agent icon that is not an icon name", () => {
    expect(paths(parseQueryResult("setup", { ...setup, agents: [{ ...setup.agents[0], icon: "Fire Icon" }] }))).toContain("agents.0.icon");
  });

  it.each([
    ["a workflow colour outside the 8 tag colours", { workflows: [{ ...setup.workflows[0], color: "red" }] }, "workflows.0.color"],
    ["a workflow icon that is not an icon name", { workflows: [{ ...setup.workflows[0], icon: "Fire Icon" }] }, "workflows.0.icon"],
    ["a workflow without steps", { workflows: [{ ...setup.workflows[0], steps: [] }] }, "workflows.0.steps"],
    ["a workflow id without its repo", { workflows: [{ ...setup.workflows[0], id: "review-only" }] }, "workflows.0.id"],
    ["a workflow without its start", { workflows: [{ ...setup.workflows[0], start: undefined }] }, "workflows.0.start"],
    ["a CLI health entry for an unknown CLI", { health: { ...setup.health, clis: [{ cliId: "gemini", installed: true, loggedIn: true }] } }, "health.clis.0.cliId"],
    ["an unknown AI CLI", { agents: [{ ...setup.agents[0], cliId: "gemini" }] }, "agents.0.cliId"],
    ["an agent that runs nowhere", { agents: [{ ...setup.agents[0], runsOn: "edge" }] }, "agents.0.runsOn"],
    ["an uppercase repo id", { repos: [{ id: "Orders", baseBranch: "main" }] }, "repos.0.id"],
    ["an unknown field", { color: "red" }, ""],
  ])("refuses %s", (_label, patch, path) => {
    expect(paths(parseQueryResult("setup", { ...setup, ...patch }))).toContain(path);
  });
});

describe("command results", () => {
  it("parses each command's reply data", () => {
    expect(parseCommandResult("start_item", { itemId: ITEM_ID })).toEqual({ ok: true, value: { itemId: ITEM_ID } });
    expect(parseCommandResult("resolve_decision", null)).toEqual({ ok: true, value: null });
    expect(parseCommandResult("stop_item", null)).toEqual({ ok: true, value: null });
  });

  it.each([
    ["start_item", { itemId: "item_1" }],
    ["start_item", null],
    ["stop_item", { itemId: ITEM_ID }],
  ] as const)("refuses %s data %j", (type, data) => {
    expect(parseCommandResult(type, data).ok).toBe(false);
  });

  it("lists the command error codes", () => {
    expect(COMMAND_ERROR_CODES).toContain("stale_decision");
    expect(COMMAND_ERROR_CODES).toContain("not_implemented");
  });
});

describe("decision", () => {
  it("accepts why and summaryText for a cloud-step approval", () => {
    const decision = {
      id: DECISION_ID,
      stepIndex: 1,
      question: "Send the summary to Architect?",
      why: "The step runs on a cloud agent.",
      summaryText: "Request: 5xx on /cart",
      choices: [{ id: "approve", label: "Approve and send" }],
    };
    const parsed = parseItemRecord({ ...item(), state: "needs_you", decision });
    expect(parsed.ok && parsed.value.decision).toEqual(decision);
  });
});

describe("finish", () => {
  const record = (finish: object | undefined, commits = true) => ({
    outcome: { kind: "done" as const, ...(commits && { commits: [{ repoId: "orders-api" as never, commit: "a".repeat(40) }] }) },
    ...(finish !== undefined && { finish: { worktreeRemoved: false, ...finish } }),
  });

  it("finishActions: all three on a fresh commit; only Discard without a commit, after a merge or a pull request; none while one runs or once removed", () => {
    expect(finishActions(record({}))).toEqual(["merge", "pull_request", "discard"]);
    expect(finishActions(record({}, false))).toEqual(["discard"]);
    expect(finishActions(record({ merged: { baseBranch: "main", commit: "b".repeat(40) } }))).toEqual(["discard"]);
    expect(finishActions(record({ pullRequest: { url: "https://github.com/a/b/pull/1" } }))).toEqual(["discard"]);
    expect(finishActions(record({ running: "merge" }))).toEqual([]);
    expect(finishActions(record({ worktreeRemoved: true }))).toEqual([]);
    expect(finishActions(record(undefined))).toEqual([]);
    expect(finishActions({ outcome: { kind: "no_action_needed" }, finish: { worktreeRemoved: false } })).toEqual([]);
  });

  it("finish_item takes one of the three actions", () => {
    expect(parseCommand({ type: "finish_item", itemId: ITEM_ID, action: "merge" }).ok).toBe(true);
    expect(parseCommand({ type: "finish_item", itemId: ITEM_ID, action: "push" }).ok).toBe(false);
    expect(parseCommandResult("finish_item", null)).toEqual({ ok: true, value: null });
  });

  it("URLs: a pull request page only, and a push URL never with a password", () => {
    expect(PullRequestUrlSchema.safeParse("https://github.com/acme/orders-api/pull/12").success).toBe(true);
    for (const url of ["http://github.com/a/b/pull/1", "https://github.com/a/b/issues/1", "javascript:alert(1)", "https://github.com/a/b/pull/1?x=<b>"]) {
      expect(PullRequestUrlSchema.safeParse(url).success, url).toBe(false);
    }
    expect(PushUrlSchema.safeParse("git@github.com:acme/orders-api.git").success).toBe(true);
    expect(PushUrlSchema.safeParse("https://user:secret@github.com/acme/orders-api.git").success).toBe(false);
  });
});
