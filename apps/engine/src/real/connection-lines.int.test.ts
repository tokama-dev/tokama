// The lines "Results from X go to Y" as the real engine's `setup` gives them, with a temporary home, the
// memory secret store and a scripted agent runtime: the line for a stored connection, `firstTime` after a
// start and after a restart of the engine, the `routed` mark, and the `blocked` mark with its start refusal.
// No real model, CLI or Keychain is used.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type EngineClient } from "@tokama/client";
import { type AgentCallRequest, type AgentRuntime, createMemorySecretStore, createProcessRunner, type ProcessTable } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConnectionsEngine } from "../connections.js";
import { startEngine } from "../engine.js";
import { tempEngineDir, testApprover } from "../testing/helpers.js";
import type { HealthChecks } from "./health.js";

const SLOW = { timeout: 60_000 };
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const FAKE_SERVER = join(import.meta.dirname, "..", "..", "..", "..", "packages", "core", "src", "adapters", "connector", "mcp", "testing", "fake-server.ts");
const table: ProcessTable = { list: async () => [], bootTime: () => Date.UTC(2026, 10, 1), signalGroup: () => undefined };
const healthy: HealthChecks = async () => ({ git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }] });
const WORKFLOW = "personal/logs-review";
const SERVER = { transport: "stdio" as const, command: process.execPath, args: [FAKE_SERVER, "ok"], env: {} };

let cleanups: (() => unknown)[] = [];
let root: string;
let home: string;
const secrets = createMemorySecretStore();

/** An agent that says one thing and keeps every request. */
function scripted(): AgentRuntime & { requests: AgentCallRequest[] } {
  const requests: AgentCallRequest[] = [];
  return {
    requests,
    async *launch(request) {
      requests.push(request);
      yield { type: "started", pid: 4242 };
      yield { type: "text", text: "Found.\nHEADLINE: Found." };
      yield { type: "end", outcome: "completed", usage: NO_TOKENS };
    },
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tk-lines-")));
  home = join(root, "home");
  mkdirSync(join(home, "workflows", "logs-review"), { recursive: true });
  mkdirSync(join(home, "agents"), { recursive: true });
  // A cloud agent with the shell and the MCP switch on (the defaults), which a step with connections needs.
  writeFileSync(join(home, "agents", "scout.md"), "---\nformat: 1\nname: Scout\nruns_on: claude-code\nmodel: haiku\ntools: read-only\n---\nYou read logs.\n");
  writeFileSync(
    join(home, "workflows", "logs-review", "workflow.yaml"),
    `format: 1
name: Logs review
uses:
  connections: { orders-db: read }
start:
  needs: [text]
steps:
  - id: look
    name: Look
    agent: scout
    instructions: Look at the logs.
    done_when: agent finishes
    data: results
    uses: { connections: { orders-db: read } }
finish: [findings]
`,
  );
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  rmSync(root, { recursive: true, force: true });
});

async function engine(runtime: AgentRuntime) {
  const dir = tempEngineDir(cleanups);
  // The extra variables come from this source and not from the machine, so `routed` does not depend on it.
  const started = await startEngine({ dir, home, secrets, processTable: table, runtime: () => runtime, checks: healthy, recoveryGraceMs: 0, planSources: {}, approver: testApprover.publicKey, agentEnvSource: {}, repoMcpAdapters: [] });
  if (!started.ok) throw new Error(started.error.message);
  const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
  if (!connected.ok) throw new Error(connected.error.message);
  const stop = async () => {
    connected.value.close();
    await started.value.close();
  };
  cleanups.push(stop);
  return { client: connected.value, stop };
}

const connectionStoreOf = (folder: string) => new ConnectionsEngine({ home: folder, secrets, runner: createProcessRunner(), sample: false, workflows: async () => [], changed: async () => undefined, log: () => undefined });

const linesOf = async (client: EngineClient) => {
  const setup = await client.query({ type: "setup" });
  if (!setup.ok) throw new Error(setup.error.message);
  return setup.data.workflows.find((workflow) => workflow.id === WORKFLOW)?.connectionLines;
};

/** Adds the connection, tests it so its tools are listed, and ticks `query`. */
async function addConnection(client: EngineClient, localAiOnly = false) {
  const added = await client.command({ type: "add_connection", id: "orders-db", name: "Postgres · Northwind prod", server: SERVER, secretNames: [], ...(localAiOnly && { localAiOnly }) });
  if (!added.ok) throw new Error(added.error.message);
  const tested = await client.command({ type: "test_connection", connectionId: "orders-db" });
  if (!tested.ok) throw new Error(tested.error.message);
  const ticked = await client.command({ type: "set_connection_tools", connectionId: "orders-db", ticked: ["query"] });
  if (!ticked.ok) throw new Error(ticked.error.message);
}

async function waitForDone(client: EngineClient, itemId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const reply = await client.query({ type: "item", itemId });
    if (reply.ok && reply.data.item.state === "done") return;
    if (Date.now() > deadline) throw new Error(`the item did not finish: ${reply.ok ? reply.data.item.state : reply.error.message}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const startItem = (client: EngineClient) => client.command({ type: "start_item", workflowId: WORKFLOW, repoIds: [], text: "Orders are slow." });

describe("connection lines in the real engine's setup", () => {
  it("gives the line, then no first time after a start and after a restart of the engine", SLOW, async () => {
    const runtime = scripted();
    const first = await engine(runtime);
    await addConnection(first.client);
    expect(await linesOf(first.client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["look"] }]);

    const started = await startItem(first.client);
    if (!started.ok) throw new Error(started.error.message);
    await waitForDone(first.client, started.data.itemId);
    // The connection was handed to the call, and the pair is recorded in connections.yaml once the call started.
    expect(runtime.requests[0]?.connections?.map((one) => one.id)).toEqual(["orders-db"]);
    expect(await linesOf(first.client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", firstTime: false, stepIds: ["look"] }]);
    expect(readFileSync(join(home, "connections.yaml"), "utf8")).toContain("Anthropic");

    // A new engine on the same home still knows it.
    await first.stop();
    const second = await engine(scripted());
    expect(await linesOf(second.client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", firstTime: false, stepIds: ["look"] }]);
  });

  it("marks the line routed when the AI CLI's extra environment can send the call elsewhere", SLOW, async () => {
    const { client } = await engine(scripted());
    await addConnection(client);
    const set = await client.command({ type: "set_ai_cli_env", cliId: "claude-code", set: { name: "ANTHROPIC_BASE_URL", value: "https://gateway.example.test" } });
    if (!set.ok) throw new Error(set.error.message);
    expect(await linesOf(client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", routed: true, firstTime: true, stepIds: ["look"] }]);
  });

  it("marks the line blocked while the connection is set to Local AI only, and refuses the start with the switch's sentence", SLOW, async () => {
    const runtime = scripted();
    const { client } = await engine(runtime);
    await addConnection(client, true);
    expect(await linesOf(client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["look"], blocked: { reason: "local_ai_only", stepId: "look" } }]);
    expect(await startItem(client)).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: "'Postgres · Northwind prod' is set to Local AI only, and the step 'Look' runs on Claude Code. Give the step a local agent, or turn the switch off in Settings › Connections." },
    });
    expect(runtime.requests).toHaveLength(0);
    // Nothing was recorded for a start that was refused.
    expect(readFileSync(join(home, "connections.yaml"), "utf8")).not.toContain("Anthropic");

    // Turned off, the mark is gone and the start works.
    const edited = await client.command({ type: "edit_connection", connectionId: "orders-db", name: "Postgres · Northwind prod", server: SERVER, secretNames: [], localAiOnly: false });
    if (!edited.ok) throw new Error(edited.error.message);
    expect(await linesOf(client)).toEqual([{ connectionId: "orders-db", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["look"] }]);
    expect((await startItem(client)).ok).toBe(true);
  });

  it("refuses a start that involves a connection when connections.yaml cannot be read, and starts a workflow that uses none", SLOW, async () => {
    const runtime = scripted();
    const { client } = await engine(runtime);
    await addConnection(client);
    writeFileSync(join(home, "connections.yaml"), "format: 1\nconnections: [unclosed\n");
    const refused = await startItem(client);
    // `setup` lists no connection from a file with problems (the file is reported as a config problem), so the engine's own check refuses first; the run loop's check, which says the file cannot be read, is tested in core.
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.code).toBe("invalid_request");
    expect(!refused.ok && refused.error.message).toContain("orders-db");
    expect(runtime.requests).toHaveLength(0);
    // The runtime's port itself rejects on that file and never answers with an empty list: a call that gets past the engine's check stops too.
    const port = connectionStoreOf(home).runPort();
    await expect(port.list()).rejects.toThrow(/connections\.yaml/);
  });
});
