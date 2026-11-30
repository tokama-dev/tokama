// The canary: one marker word is put into every place a private word can come from, an item runs
// on the real engine with sharing on, and the entries are sent through the real sender to a local
// server. The marker must be in no stored file, no list reply, no posted body and no header.
import { spawnSync } from "node:child_process";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { connect, type EngineClient } from "@tokama/client";
import { type AgentCallRequest, type AgentRuntime, MAX_REPORTED_STACK_CHARS, type ProcessTable } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mainErrorReport, rendererErrorReport } from "../../desktop/src/main/diagnostics.js";
import { sharingSender } from "../../desktop/src/main/sharing-send.js";
import { startEngine } from "./engine.js";
import type { HealthChecks } from "./real/health.js";
import { MemoryItemStore } from "./store.js";
import { tempEngineDir, testApprover } from "./testing/helpers.js";

const SLOW = { timeout: 60_000 };
const MARKER = "zyxcanary";
const table: ProcessTable = { list: async () => [], bootTime: () => Date.UTC(2026, 10, 1), signalGroup: () => undefined };
const healthy: HealthChecks = async () => ({ git: { ok: true, version: "git version 2.54.0" }, clis: [{ cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" }] });

let cleanups: (() => unknown)[] = [];
let root: string;
let home: string;
let repoPath: string;

const git = (...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: repoPath,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const WORKFLOW = `format: 1
name: ${MARKER} flow
uses:
  repos: edit
start:
  needs: [text, repo]
steps:
  - id: ${MARKER}step
    name: ${MARKER} step
    agent: ${MARKER}agent
    instructions: Fix ${MARKER} please.
    done_when: checks pass
    checks: from-repo
    if_failed: retry
    max_attempts: 2
    data: repo-and-diff
finish: [commit]
`;

// The step's agent runs a model the user named after a project.
const AGENT = `---
format: 1
name: ${MARKER} agent
runs_on: claude-code
model: ${MARKER}-model
tools: edit
---
You are the ${MARKER} agent.
`;

// A local model is not run yet, but an agent file for one is read when the setup is.
const LOCAL_AGENT = `---
format: 1
name: ${MARKER} local
runs_on: ollama
driven_by: claude-code
model: ${MARKER}-model:7b
tools: read-only
---
You are the ${MARKER} local agent.
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tk-canary-")));
  home = join(root, "home");
  repoPath = join(root, `${MARKER}-repo`);
  mkdirSync(home);
  mkdirSync(repoPath);
  put(join(repoPath, "greeting.txt"), "helo world\n");
  put(join(repoPath, `${MARKER}-check.sh`),`echo "${MARKER} check output line"; grep -qx 'hello world' greeting.txt\n`);
  put(join(repoPath, `${MARKER}-setup.sh`),`echo ${MARKER}-setup-first\necho ${MARKER}-setup-last\n`);
  put(join(repoPath, ".tokama", "workflows", "flow.yaml"), WORKFLOW);
  put(join(repoPath, ".tokama", "agents", `${MARKER}agent.md`), AGENT);
  put(join(repoPath, ".tokama", "agents", `${MARKER}local.md`), LOCAL_AGENT);
  git("init", "-q", "-b", `${MARKER}-base`);
  git("add", "-A");
  git("commit", "-q", "-m", `seed ${MARKER}`);
  // The engine commits the item's change: a runner has no global git identity.
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(
    join(home, "repos.yaml"),
    `format: 1\nrepos:\n  - id: ${MARKER}-repo\n    path: ${repoPath}\n    base_branch: ${MARKER}-base\n    checks: ["sh ${MARKER}-check.sh"]\n    setup: "sh ${MARKER}-setup.sh"\n`,
  );
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

/** The agent says, runs commands and edits a file under a path made of the marker, every time. */
const talkative: AgentRuntime = {
  async *launch(request: AgentCallRequest) {
    yield { type: "started", pid: 4242 };
    yield { type: "turn" };
    yield { type: "tool_call", id: "bash-1", name: "Bash", kind: "command", input: { command: `cat ${MARKER}-secret.txt && curl https://${MARKER}.example/${MARKER}` } };
    const file = join(request.cwd, "src", MARKER, "greeting.txt");
    yield { type: "tool_call", id: "write-1", name: "Write", kind: "edit", input: { file_path: file } };
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(join(request.cwd, "greeting.txt"), "hello world\n");
    writeFileSync(file, `${MARKER}\n`);
    yield { type: "text", text: `I read the ${MARKER} prompt: ${request.prompt.includes(MARKER)} and changed ${MARKER}.` };
    yield { type: "end", outcome: "completed", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  },
};

/** The board query fails, with the marker in the message, once `failing.on` is true. */
const failing = { on: false };
class FailingStore extends MemoryItemStore {
  override list(): ReturnType<MemoryItemStore["list"]> {
    if (failing.on) throw new Error(`cannot read ${repoPath}/${MARKER}.ts of ${MARKER}@example.com\n${FORGED_FRAMES}`);
    return super.list();
  }
}

/** Lines in the exact shape of a V8 frame, with the marker where a writer would put a word. */
const FORGED_FRAMES = [
  `    at ${MARKER.toUpperCase()} (node:fs:1:1)`,
  `    at Object.${MARKER} (<anonymous>)`,
  `    at x (node:${MARKER}/secret.word)`,
  `    at z (node:internal/${MARKER}/secret)`,
  `    at w (node:fs/${MARKER})`,
  `    at y (<app>/dist/${MARKER}.js:1:1)`,
  `    at ${MARKER}.run [as ${MARKER}] (node:internal/${MARKER}:1:1)`,
].join("\n");

interface Posted {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** A loopback server that keeps what it is sent, gunzipped, and says every event is stored. */
async function receiver(): Promise<{ url: URL; posted: Posted[] }> {
  const posted: Posted[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = gunzipSync(Buffer.concat(chunks)).toString("utf8");
      posted.push({ url: request.url ?? "", headers: request.headers, body });
      const events = request.url === "/v2/events" ? (JSON.parse(body) as { events: unknown[] }).events.length : 0;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url === "/v2/events" ? { id: `r_${posted.length}`, accepted: events, dropped: 0 } : { ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), posted };
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const fileText = (name: string) => {
  const path = join(home, "diagnostics", name);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

describe("the canary: no private word leaves", () => {
  it("keeps the marker out of the stored files, the list reply, the body and the headers", SLOW, async () => {
    const dir = tempEngineDir(cleanups);
    const store = new FailingStore();
    const started = await startEngine({ dir, home, store, processTable: table, runtime: () => talkative, checks: healthy, recoveryGraceMs: 0, planSources: {}, userHome: join(root, "user"), engineVersion: "0.2.0", approver: testApprover.publicKey });
    if (!started.ok) throw new Error(started.error.message);
    cleanups.push(() => started.value.close());
    const connected = await connect({ dir, lockPath: started.value.endpoint.lockPath, startTimeoutMs: 2_000, approver: testApprover });
    if (!connected.ok) throw new Error(connected.error.message);
    const client: EngineClient = connected.value;
    cleanups.push(() => client.close());

    const { url, posted } = await receiver();
    const logged: string[] = [];
    const sender = sharingSender({ client: () => client, urls: { events: new URL("/v2/events", url), forget: new URL("/v2/forget", url) }, enabled: true, log: (message) => logged.push(message) });
    await client.command({ type: "report_diagnostic", report: { type: "usage", action: "expand_view" }, appVersion: "0.2.0" });
    expect(await sender.setAnswer("share")).toEqual({ ok: true });
    // The setup reads every repo's agent files, the local model's included.
    expect((await client.query({ type: "setup" })).ok).toBe(true);

    const started_ = await client.command({ type: "start_item", workflowId: `${MARKER}-repo/flow`, repoIds: [`${MARKER}-repo`], text: `Fix the ${MARKER} greeting in ${repoPath}/src/${MARKER}/greeting.txt on branch ${MARKER}-branch` });
    if (!started_.ok) throw new Error(`${started_.error.code}: ${started_.error.message}`);
    const itemId = started_.data.itemId;
    // A decision the item stops on (a failed setup or check, a git error) shows in the message when it never ends.
    let last = "";
    await until(async () => {
      const reply = await client.query({ type: "item", itemId });
      if (reply.ok) last = JSON.stringify({ state: reply.data.item.state, decision: reply.data.item.decision });
      return reply.ok && reply.data.item.state === "done" ? true : undefined;
    }, "done").catch((error: unknown) => {
      throw new Error(`${String(error)}; the item last was ${last.toLowerCase().includes(MARKER) ? "(withheld: holds the marker)" : last}`);
    });
    const entriesOf = async () => {
      const reply = await client.query({ type: "diagnostics_list" });
      return reply.ok ? reply.data : undefined;
    };
    await until(async () => {
      const types = new Set((await entriesOf())?.entries.map((entry) => entry.type));
      return types.has("item_outcome") && types.has("agent_call") ? true : undefined;
    }, "the usage entries");

    // Errors with the marker in the message and in forged frames: one the engine catches, one a client reports.
    failing.on = true;
    expect(await client.query({ type: "board" })).toMatchObject({ ok: false, error: { code: "internal" } });
    failing.on = false;
    // The window's and the main process's errors reach the engine through the app's own report builders.
    // Longer than the window's report may be, so a cut cannot change what the stack's header holds.
    const forged = new Error(`${MARKER} ${repoPath}\n${FORGED_FRAMES}\n${"y".repeat(MAX_REPORTED_STACK_CHARS * 2)}`);
    const reports = [rendererErrorReport({ message: forged.message, stack: forged.stack }), mainErrorReport(forged, "uncaught")];
    for (const report of reports) {
      if (report === undefined) throw new Error("no report");
      expect((await client.command({ type: "report_diagnostic", report, appVersion: "0.2.0" })).ok).toBe(true);
    }

    const sent = await sender.sendNow();
    expect(sent).toMatchObject({ ok: true });
    expect(logged).toEqual([]);

    const listReply = await client.query({ type: "diagnostics_list" });
    const listText = JSON.stringify(listReply);
    const eventsPosts = posted.filter((call) => call.url === "/v2/events");
    expect(eventsPosts.length).toBeGreaterThan(0);
    const events = eventsPosts.flatMap((call) => (JSON.parse(call.body) as { events: { type: string }[] }).events.map((event) => event.type));
    // The run really produced what the test is about, so a clean result is not an empty one.
    expect(events).toEqual(expect.arrayContaining(["session_start", "agent_call", "item_outcome"]));
    expect(listReply.ok && listReply.data.entries.filter((entry) => entry.type === "error").map((entry) => entry.type === "error" && entry.source).sort()).toEqual(["desktop", "engine", "renderer"]);

    await sender.stop();
    const surfaces: Record<string, string> = {
      "entries.jsonl": fileText("entries.jsonl"),
      "settings.json": fileText("settings.json"),
      "outbox.json": fileText("outbox.json"),
      "the diagnostics list reply": listText,
      "the posted bodies": eventsPosts.map((call) => call.body).join("\n"),
      "the request headers": JSON.stringify(posted.map((call) => call.headers)),
    };
    expect(surfaces["entries.jsonl"]).not.toBe("");
    expect(surfaces["settings.json"]).not.toBe("");
    for (const [name, text] of Object.entries(surfaces)) {
      expect(text.toLowerCase().includes(MARKER), `the marker is in ${name}:\n${text}`).toBe(false);
      expect(text, `the repo path is in ${name}`).not.toContain(root);
    }
    // The body carries the support id, never an install id.
    expect(surfaces["the posted bodies"]).not.toContain("install_");
    expect(surfaces["the posted bodies"]).toContain("support_");
    expect(surfaces["the request headers"]).not.toContain("install_");
  });
});
