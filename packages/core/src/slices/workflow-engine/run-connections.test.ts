import { describe, expect, it } from "vitest";
import { err, ok } from "../../kernel/result/index.js";
import { Secret } from "../../kernel/secrets/index.js";
import type { ConnectorTarget } from "../../kernel/ports/index.js";
import { WorkflowRecordSchema, type StepId, type WorkflowRecord } from "../../kernel/schemas/index.js";
import type { StepProvider } from "./connection-pairs.js";
import { allowedTools, blockedFor, blockedProblem, carriedBy, connectionLinesOf, connectionStartProblem, handOverFor, type ConnectionsForRuns, type RunConnection } from "./run-connections.js";

const anthropic: StepProvider = { cliId: "claude-code", cliName: "Claude Code", name: "Anthropic", routed: false };
const openai: StepProvider = { cliId: "codex-cli", cliName: "Codex CLI", name: "OpenAI", routed: false };

const orders: RunConnection = { id: "orders-api", name: "Orders API · Northwind prod", localAiOnly: false, ticked: ["get_order", "list_orders"], sentTo: [] };
const logs: RunConnection = { id: "logs", name: "Logs · Northwind prod", localAiOnly: true, ticked: ["search"], sentTo: ["Anthropic"] };

/** Three steps: `read` uses `orders-api` (and `logs` when asked), `plan` sees `read`, `write` sees nothing. */
const workflow = (readUses: unknown[], extra: Record<string, unknown> = {}): WorkflowRecord =>
  WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: "personal/investigate",
    id: "investigate",
    source: { kind: "personal" },
    name: "Investigate",
    uses: { repos: { named: [] }, connections: [] },
    start: { needs: ["text"], askBeforeCloud: false, notify: false },
    finish: ["findings"],
    steps: [
      { id: "read", name: "Read", agentId: "analyst", instructions: { text: "Read." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: readUses, sees: [] },
      { id: "plan", name: "Plan", agentId: "analyst", instructions: { text: "Plan." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: [], sees: ["read"] },
      { id: "write", name: "Write", agentId: "analyst", instructions: { text: "Write." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "results", connections: [], sees: [] },
    ],
    ...extra,
  });

const use = (connectionId: string, tools?: string[]) => ({ connectionId, access: "read", ...(tools !== undefined && { tools }) });
const everyStepOn = (provider: StepProvider | undefined) => () => provider;
const onlyOn = (provider: StepProvider, ...ids: string[]) => (step: { id: string }) => (ids.includes(step.id) ? provider : undefined);

const MARKER = "marker-6d1f20c4";
const target: ConnectorTarget = { transport: "stdio", command: "orders-mcp", args: [], env: {}, secrets: { TOKEN: new Secret(MARKER) } };
const port = (connections: RunConnection[], reads: { target?: (id: string) => ReturnType<ConnectionsForRuns["target"]> } = {}): ConnectionsForRuns => ({
  list: async () => connections,
  target: reads.target ?? (async () => ok(target)),
  recordSentTo: async () => undefined,
});

describe("allowedTools", () => {
  it("gives the ticked tools, or the step's narrowing of them without duplicates", () => {
    expect(allowedTools("Read", {}, orders)).toEqual(ok(["get_order", "list_orders"]));
    expect(allowedTools("Read", { tools: ["get_order", "get_order"] }, orders)).toEqual(ok(["get_order"]));
  });

  it("refuses a connection with nothing ticked, and a tool that is not ticked, naming where to fix it", () => {
    expect(allowedTools("Read", {}, { ...orders, ticked: [] })).toEqual(err("Tick at least one tool of 'Orders API · Northwind prod' first."));
    const refused = allowedTools("Read", { tools: ["delete_order"] }, orders);
    expect(refused).toEqual(err("The step 'Read' names the tool 'delete_order' of 'Orders API · Northwind prod', which is not ticked. Tick it in Settings › Connections, or take it out of the step."));
  });
});

describe("connectionStartProblem", () => {
  it("is silent for a workflow with no connection, even with no port", async () => {
    expect(await connectionStartProblem(workflow([]), undefined, everyStepOn(anthropic))).toBeUndefined();
  });

  it("refuses a workflow that uses connections when the engine has none, an unknown id, and an unticked tool", async () => {
    expect(await connectionStartProblem(workflow([use("orders-api")]), undefined, everyStepOn(anthropic))).toBe("Investigate uses connections, and this engine has none set up.");
    expect(await connectionStartProblem(workflow([use("nope")]), port([orders]), everyStepOn(anthropic))).toBe("Investigate uses the connection 'nope', which is not set up on this computer.");
    expect(await connectionStartProblem(workflow([use("orders-api", ["delete_order"])]), port([orders]), everyStepOn(anthropic))).toContain("is not ticked");
  });

  it("refuses with the reason of a secret that cannot be read, and none of its value", async () => {
    const reason = "The secret 'TOKEN' of 'Orders API · Northwind prod' is not in the OS secret store. Edit the connection and enter it again.";
    const problem = await connectionStartProblem(workflow([use("orders-api")]), port([orders], { target: async () => err(reason) }), everyStepOn(anthropic));
    expect(problem).toBe(reason);
  });

  it("refuses the Local AI only connection when a cloud step carries it, and lets a workflow with no cloud step start", async () => {
    const flow = workflow([use("logs")]);
    expect(await connectionStartProblem(flow, port([logs]), onlyOn(anthropic, "read"))).toBe("'Logs · Northwind prod' is set to Local AI only, and the step 'Read' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections.");
    expect(await connectionStartProblem(flow, port([logs]), everyStepOn(undefined))).toBeUndefined();
  });

  it("starts a workflow whose connections are all fine", async () => {
    expect(await connectionStartProblem(workflow([use("orders-api", ["get_order"])]), port([orders, logs]), everyStepOn(anthropic))).toBeUndefined();
  });
});

describe("blockedProblem", () => {
  it("names the first step that carries the connection, a step that only sees it included", () => {
    const flow = workflow([use("logs")]);
    expect(blockedProblem(flow, [logs], onlyOn(openai, "plan"))).toBe("'Logs · Northwind prod' is set to Local AI only, and the step 'Plan' runs on Codex CLI. Give the step a local agent, or turn the switch off in Settings › Connections.");
  });

  it("is silent when the switch is off", () => {
    expect(blockedProblem(workflow([use("logs")]), [{ ...logs, localAiOnly: false }], everyStepOn(anthropic))).toBeUndefined();
  });
});

describe("handOverFor", () => {
  const read = (flow: WorkflowRecord) => flow.steps[0]!;

  it("hands a step its connections with the allowed tools and the service each goes to", async () => {
    const flow = workflow([use("orders-api", ["get_order"])]);
    const handed = await handOverFor(flow, read(flow), port([orders]), everyStepOn(anthropic));
    expect(handed.ok && handed.value?.connections).toEqual([{ id: "orders-api", server: target, tools: ["get_order"], denied: [] }]);
    expect(handed.ok && handed.value?.sentTo.get("orders-api")).toBe("Anthropic");
  });

  it("names, as denied, the tools of the stored listing that the call may not use: the unticked and the ones the step leaves out", async () => {
    const flow = workflow([use("orders-api", ["get_order"])]);
    const listed = { ...orders, listed: ["get_order", "list_orders", "delete_order"] };
    const handed = await handOverFor(flow, read(flow), port([listed]), everyStepOn(anthropic));
    expect(handed.ok && handed.value?.connections[0]?.denied).toEqual(["list_orders", "delete_order"]);
    const whole = workflow([use("orders-api")]);
    const all = await handOverFor(whole, read(whole), port([listed]), everyStepOn(anthropic));
    expect(all.ok && all.value?.connections[0]?.denied).toEqual(["delete_order"]);
  });

  it("fails closed when the connections cannot be read: a workflow that uses one gets the reason, one that uses none reads nothing", async () => {
    const unreadable: ConnectionsForRuns = { ...port([]), list: async () => Promise.reject(new Error("connections.yaml line 2: isn't valid YAML")) };
    const flow = workflow([use("orders-api")]);
    expect(await handOverFor(flow, read(flow), unreadable, everyStepOn(anthropic))).toEqual(err("The connections of this computer cannot be read, so nothing that uses a connection runs: connections.yaml line 2: isn't valid YAML"));
    expect(await connectionStartProblem(flow, unreadable, everyStepOn(anthropic))).toContain("connections.yaml line 2");
    const none = workflow([]);
    expect(await handOverFor(none, read(none), unreadable, everyStepOn(anthropic))).toEqual(ok(undefined));
    expect(await connectionStartProblem(none, unreadable, everyStepOn(anthropic))).toBeUndefined();
  });

  it("keeps the routed key for a call that can be sent elsewhere, and names no service for a local agent", async () => {
    const flow = workflow([use("orders-api")]);
    const routed = await handOverFor(flow, read(flow), port([orders]), everyStepOn({ ...anthropic, routed: true }));
    expect(routed.ok && routed.value?.sentTo.get("orders-api")).toBe("routed:claude-code");
    const local = await handOverFor(flow, read(flow), port([orders]), everyStepOn(undefined));
    expect(local.ok && local.value?.sentTo.size).toBe(0);
  });

  it("hands a step with no connection nothing", async () => {
    const flow = workflow([]);
    expect(await handOverFor(flow, read(flow), port([]), everyStepOn(anthropic))).toEqual(ok(undefined));
  });

  it("reads the switch at the call: a step that only sees a connection result is stopped when the switch is on now", async () => {
    const flow = workflow([use("logs")]);
    const plan = flow.steps[1]!;
    const before = await handOverFor(flow, plan, port([{ ...logs, localAiOnly: false }]), everyStepOn(anthropic));
    expect(before.ok).toBe(true);
    const after = await handOverFor(flow, plan, port([logs]), everyStepOn(anthropic));
    expect(after).toEqual(err("'Logs · Northwind prod' is set to Local AI only, and the step 'Plan' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections."));
  });

  it("stops with a plain sentence for a connection that was removed, a tool no longer ticked, a missing secret and a missing port", async () => {
    const flow = workflow([use("orders-api", ["get_order"])]);
    expect(await handOverFor(flow, read(flow), port([]), everyStepOn(anthropic))).toEqual(err("The step 'Read' uses the connection 'orders-api', which is not set up on this computer."));
    const unticked = await handOverFor(flow, read(flow), port([{ ...orders, ticked: ["list_orders"] }]), everyStepOn(anthropic));
    expect(!unticked.ok && unticked.error).toContain("which is not ticked");
    const noSecret = await handOverFor(flow, read(flow), port([orders], { target: async () => err("The secret 'TOKEN' is gone.") }), everyStepOn(anthropic));
    expect(noSecret).toEqual(err("The secret 'TOKEN' is gone."));
    expect(await handOverFor(flow, read(flow), undefined, everyStepOn(anthropic))).toEqual(err("The step 'Read' uses connections, and this engine has none set up."));
  });

  it("never puts a secret value in an error", async () => {
    const flow = workflow([use("orders-api")]);
    const outcomes = [await handOverFor(flow, read(flow), port([{ ...orders, ticked: [] }]), everyStepOn(anthropic)), await handOverFor(flow, read(flow), port([]), everyStepOn(anthropic))];
    expect(JSON.stringify(outcomes)).not.toContain(MARKER);
  });
});

describe("carriedBy and blockedFor", () => {
  const flow = workflow([use("orders-api")]);
  const byStep = (map: Record<string, StepProvider | undefined>) => (step: { id: string }) => map[step.id];

  it("lists, for a step, the pairs of the one computation: handed ones plain, the others marked `given: false`", () => {
    const providers = byStep({ read: anthropic, plan: openai, write: undefined });
    expect(carriedBy(flow, "read" as StepId, providers, new Set(["orders-api"]))).toEqual([{ connectionId: "orders-api", sentTo: "Anthropic" }]);
    expect(carriedBy(flow, "plan" as StepId, providers, new Set())).toEqual([{ connectionId: "orders-api", sentTo: "OpenAI", given: false }]);
    expect(carriedBy(flow, "write" as StepId, providers, new Set())).toEqual([]);
  });

  it("gives the routed key, as `sent_to` keeps it", () => {
    expect(carriedBy(flow, "read" as StepId, byStep({ read: { ...anthropic, routed: true } }), new Set(["orders-api"]))).toEqual([{ connectionId: "orders-api", sentTo: "routed:claude-code" }]);
  });

  it("gives the switch's sentence for a step a connection set to Local AI only would reach, and nothing for another step", () => {
    const secret = workflow([use("logs")]);
    const sentence = blockedFor(secret, secret.steps[1]!, [logs], everyStepOn(anthropic));
    expect(sentence).toBe("'Logs · Northwind prod' is set to Local AI only, and the step 'Plan' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections.");
    expect(blockedFor(secret, secret.steps[2]!, [logs], onlyOn(anthropic, "plan"))).toBeUndefined();
    expect(blockedFor(secret, secret.steps[1]!, [{ ...logs, localAiOnly: false }], everyStepOn(anthropic))).toBeUndefined();
  });
});

describe("connectionLinesOf", () => {
  const flow = workflow([use("orders-api"), use("logs")]);
  /** The connection as `setup` summarises it. */
  const summary = (connection: RunConnection) => ({ id: connection.id, ...(connection.localAiOnly && { localAiOnly: true as const }), sentTo: connection.sentTo });

  it("lists, per connection and service, whether it is the first time, the steps that carry it, and what blocks it", () => {
    const lines = connectionLinesOf(flow, [summary(orders), summary(logs)], onlyOn(anthropic, "read", "plan"));
    expect(lines).toEqual([
      { connectionId: "orders-api", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["read", "plan"] },
      { connectionId: "logs", cliId: "claude-code", provider: "Anthropic", firstTime: false, stepIds: ["read", "plan"], blocked: { reason: "local_ai_only", stepId: "read" } },
    ]);
  });

  it("is a first time again for another service, marks a routed call, and lists no connection this machine does not have", () => {
    const lines = connectionLinesOf(flow, [summary(logs)], onlyOn({ ...openai, routed: true }, "write"));
    expect(lines).toEqual([]);
    const seen = connectionLinesOf(flow, [{ id: "logs", sentTo: ["Anthropic"] }], onlyOn({ ...openai, routed: true }, "read"));
    expect(seen).toEqual([{ connectionId: "logs", cliId: "codex-cli", provider: "OpenAI", routed: true, firstTime: true, stepIds: ["read"] }]);
  });

  it("lists nothing for a workflow with no cloud step", () => {
    expect(connectionLinesOf(flow, [summary(orders), summary(logs)], everyStepOn(undefined))).toEqual([]);
  });
});
