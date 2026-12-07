import { describe, expect, it } from "vitest";
import { API_VERSION, CommandSchema, needsApproval, parseApprovalPayload, parseClientMessage, parseHandshakeReply, parseItemEvent } from "./index.js";

const UUID = "0b9f3c1e-6a2d-4f7b-9c1a-2e3d4f5a6b7c";
const ITEM = `item_${UUID}`;
const DECISION = `decision_${UUID}`;
const SIGNATURE = `${"A".repeat(86)}==`;

/** One valid command of each type, with what the engine does with it when it comes without a signature. */
const SAMPLES: Record<string, { command: unknown; signed: boolean }> = {
  start_item: { command: { type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: "Why is checkout slow?" }, signed: false },
  resolve_decision: { command: { type: "resolve_decision", itemId: ITEM, decisionId: DECISION, choice: "approve" }, signed: true },
  stop_item: { command: { type: "stop_item", itemId: ITEM }, signed: false },
  ask_follow_up: { command: { type: "ask_follow_up", itemId: ITEM, question: "Did the retry setting change?" }, signed: true },
  finish_item: { command: { type: "finish_item", itemId: ITEM, action: "merge" }, signed: true },
  accept_git_changes: { command: { type: "accept_git_changes", itemId: ITEM }, signed: true },
  refresh_pr_state: { command: { type: "refresh_pr_state", itemId: ITEM }, signed: false },
  add_repo: { command: { type: "add_repo", path: "/work/orders-api", startMcpServers: true }, signed: true },
  init_repo: { command: { type: "init_repo", path: "/work/orders-api" }, signed: false },
  first_commit: { command: { type: "first_commit", path: "/work/orders-api" }, signed: false },
  update_repo: { command: { type: "update_repo", repoId: "orders-api", baseBranch: "main", checks: [], startMcpServers: true, approveMcpServers: ["metrics"] }, signed: true },
  remove_repo: { command: { type: "remove_repo", repoId: "orders-api" }, signed: true },
  add_connection: { command: { type: "add_connection", id: "orders-db", name: "Postgres · Northwind prod", server: { transport: "stdio", command: "orders-mcp", args: [] }, secretNames: ["API_KEY"], secrets: { API_KEY: "value" } }, signed: true },
  edit_connection: { command: { type: "edit_connection", connectionId: "orders-db", name: "Postgres · Northwind prod", server: { transport: "http", url: "https://mcp.example.com/mcp" }, secretNames: [] }, signed: true },
  remove_connection: { command: { type: "remove_connection", connectionId: "orders-db" }, signed: true },
  test_connection: { command: { type: "test_connection", connectionId: "orders-db" }, signed: true },
  set_connection_tools: { command: { type: "set_connection_tools", connectionId: "orders-db", ticked: ["query"] }, signed: true },
  diagnostics_delete: { command: { type: "diagnostics_delete", all: true }, signed: false },
  diagnostics_settings: { command: { type: "diagnostics_settings", collect: true }, signed: false },
  diagnostics_mark_sent: { command: { type: "diagnostics_mark_sent", ids: [`diag_${UUID}`], result: "sent" }, signed: false },
  report_diagnostic: { command: { type: "report_diagnostic", report: { type: "warning", source: "desktop", code: "update_check_failed" } }, signed: false },
  run_helper: { command: { type: "run_helper", run: { helperId: "suggest-checks", input: { path: "/work/orders-api" } } }, signed: false },
  cancel_helper: { command: { type: "cancel_helper", runId: `hrun_${UUID}` }, signed: false },
  try_checks: { command: { type: "try_checks", path: "/work/orders-api", checks: [{ command: "pnpm test" }] }, signed: true },
  cancel_check_trial: { command: { type: "cancel_check_trial", trialId: `trial_${UUID}` }, signed: false },
  set_agent_tool: { command: { type: "set_agent_tool", agentId: "builder", cliId: "claude-code", model: "sonnet" }, signed: true },
  set_agent_limits: { command: { type: "set_agent_limits", agentId: "builder", shell: false }, signed: true },
  reset_agent: { command: { type: "reset_agent", agentId: "builder" }, signed: true },
  set_ai_cli_own_setup: { command: { type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true }, signed: true },
  set_ai_suggestions: { command: { type: "set_ai_suggestions", on: false }, signed: true },
  set_ai_cli_env: { command: { type: "set_ai_cli_env", cliId: "claude-code", set: { name: "AZURE_CONFIG_DIR", value: "~/.azure-reader" } }, signed: true },
};

const parsed = (command: unknown) => {
  const result = CommandSchema.safeParse(command);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
};

describe("which commands need approval", () => {
  it("lists one sample for every command type, so a new command comes with its class", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(CommandSchema.options.map((option) => option.shape.type.value).sort());
  });

  it("needs the signature for exactly the signed set: Finish, decisions, follow-ups, accepted git changes, and every command that stores or runs a command line or changes an agent's tool", () => {
    const signed = Object.entries(SAMPLES).filter(([, sample]) => needsApproval(parsed(sample.command)));
    expect(signed.map(([type]) => type).sort()).toEqual(["accept_git_changes", "add_connection", "add_repo", "ask_follow_up", "edit_connection", "finish_item", "remove_connection", "remove_repo", "reset_agent", "resolve_decision", "set_agent_limits", "set_agent_tool", "set_ai_cli_env", "set_ai_cli_own_setup", "set_ai_suggestions", "set_connection_tools", "test_connection", "try_checks", "update_repo"]);
    for (const [, sample] of Object.entries(SAMPLES)) expect(needsApproval(parsed(sample.command))).toBe(sample.signed);
  });

  it("covers every finish action and every kind of answer to a decision", () => {
    for (const action of ["merge", "pull_request", "discard"]) expect(needsApproval(parsed({ type: "finish_item", itemId: ITEM, action }))).toBe(true);
    for (const choice of ["approve", "request_changes", "stop", "send_to_cloud", "anything"]) expect(needsApproval(parsed({ type: "resolve_decision", itemId: ITEM, decisionId: DECISION, choice }))).toBe(true);
  });

  it("needs it for a consent: cloud accepted, sharing diagnostics, earlier entries, own setup on; not for the refusing direction", () => {
    expect(needsApproval(parsed({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: true }))).toBe(true);
    expect(needsApproval(parsed({ type: "set_ai_cli_own_setup", cliId: "claude-code", ownSetup: false }))).toBe(false);
    const helper = { helperId: "suggest-checks", input: { path: "/work/orders-api" } };
    expect(needsApproval(parsed({ type: "run_helper", run: helper, cloud: { accepted: "claude-code" } }))).toBe(true);
    expect(needsApproval(parsed({ type: "run_helper", run: helper }))).toBe(false);
    expect(needsApproval(parsed({ type: "diagnostics_settings", sharing: "share" }))).toBe(true);
    expect(needsApproval(parsed({ type: "diagnostics_settings", includeEarlier: true }))).toBe(true);
    expect(needsApproval(parsed({ type: "diagnostics_settings", sharing: "dont_share", forget: true }))).toBe(false);
    expect(needsApproval(parsed({ type: "diagnostics_settings", collect: false, crashSeen: true, asked: true, resetSupportId: true }))).toBe(false);
  });
});

describe("approved_command message", () => {
  const message = (fields: Record<string, unknown>) => ({ apiVersion: API_VERSION, kind: "approved_command", requestId: "r1", signed: "{}", signature: SIGNATURE, ...fields });

  it("takes signed text and a 64-byte base64 signature, and nothing else", () => {
    expect(parseClientMessage(message({}))).toMatchObject({ ok: true, value: { kind: "approved_command", requestId: "r1" } });
    expect(parseClientMessage(message({ signature: "abc" })).ok).toBe(false);
    expect(parseClientMessage(message({ signature: `${"A".repeat(88)}` })).ok).toBe(false);
    expect(parseClientMessage(message({ signed: "" })).ok).toBe(false);
    expect(parseClientMessage(message({ command: { type: "stop_item", itemId: ITEM } })).ok).toBe(false);
  });

  it("has a payload of engine id, nonce, request id and one valid command", () => {
    const payload = { engineId: "e1", nonce: "n1", requestId: "r1", command: SAMPLES["finish_item"]!.command };
    expect(parseApprovalPayload(payload).ok).toBe(true);
    expect(parseApprovalPayload({ ...payload, command: { type: "finish_item", itemId: "x" } }).ok).toBe(false);
    expect(parseApprovalPayload({ ...payload, extra: 1 }).ok).toBe(false);
    expect(parseApprovalPayload({ ...payload, nonce: undefined }).ok).toBe(false);
  });
});

describe("handshake and record", () => {
  it("the welcome carries a nonce and the id of the approval key, both optional", () => {
    const welcome = { kind: "welcome", apiVersion: API_VERSION, engineId: "e1" };
    expect(parseHandshakeReply({ ...welcome, nonce: "n1", approver: "0123456789abcdef" })).toMatchObject({ ok: true, value: { nonce: "n1", approver: "0123456789abcdef" } });
    expect(parseHandshakeReply(welcome).ok).toBe(true);
    expect(parseHandshakeReply({ ...welcome, approver: "ABC" }).ok).toBe(false);
  });

  it("decision_resolved and finish_started carry the key id that signed them", () => {
    const base = { schemaVersion: 1, itemId: ITEM, seq: 4, hostId: `host_${UUID}`, at: 1_760_000_000_000 };
    expect(parseItemEvent({ ...base, type: "decision_resolved", decisionId: DECISION, choice: "approve", approver: "0123456789abcdef" }).ok).toBe(true);
    expect(parseItemEvent({ ...base, type: "finish_started", action: "merge", approver: "0123456789abcdef" }).ok).toBe(true);
    expect(parseItemEvent({ ...base, type: "finish_started", action: "merge" }).ok).toBe(true);
    expect(parseItemEvent({ ...base, type: "finish_started", action: "merge", approver: "nope" }).ok).toBe(false);
  });
});
