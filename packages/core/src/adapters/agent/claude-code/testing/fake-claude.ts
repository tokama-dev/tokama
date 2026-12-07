// A fake `claude -p --input-format stream-json --output-format stream-json` for the adapter tests.
// It reads the stream-json user message on stdin; the prompt names the scenario.
//
// Fixtures: `success` (Claude Code 2.1.330 on a local model, plus a rate_limit_event in the shape
// 2.1.331 emits) and `logged-out` (2.1.331 with an empty config dir) are recorded and trimmed.
// `quota`, `rate-limited` and `execution-error` are constructed from those and from the error
// values the CLI uses, since a real quota or rate-limit failure cannot be produced on demand.
//
// `--version` prints FAKE_CLAUDE_VERSION (default "2.1.332 (Claude Code)"), or exits 3 with no
// output when it is `exit-3`.
//
// Run with `node fake-claude.ts <claude args...>`; Node runs the TypeScript as is.
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const FIXTURES = join(import.meta.dirname, "fixtures");
const SESSION = "44444444-4444-4444-8444-444444444444";

const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const replay = (name: string) => process.stdout.write(readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8"));
const hang = () => setInterval(() => {}, 1_000);
const init = () => emit({ type: "system", subtype: "init", cwd: process.cwd(), session_id: SESSION, tools: [], model: "fake" });
const text = (value: string) => emit({ type: "assistant", message: { id: "msg_fake", content: [{ type: "text", text: value }] }, session_id: SESSION });
const success = () => emit({ type: "result", subtype: "success", is_error: false, result: "done", session_id: SESSION, usage: { input_tokens: 1, output_tokens: 1 } });

/** The `--mcp-config` file of this call, described without its content. */
function mcpFile(): { path: string | null; fileMode?: number; dirMode?: number; servers?: string[]; secretsSeenInArgv: boolean } {
  const flag = process.argv.find((word) => word.startsWith("--mcp-config="));
  const secretsSeenInArgv = process.argv.some((word) => word.includes("fixture-secret"));
  if (flag === undefined) return { path: null, secretsSeenInArgv };
  const path = flag.slice("--mcp-config=".length);
  const servers = Object.keys((JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers);
  return { path, fileMode: statSync(path).mode & 0o777, dirMode: statSync(dirname(path)).mode & 0o777, servers, secretsSeenInArgv };
}

/** The servers of this call's `--mcp-config` file, with their definitions; none without the flag. */
function mcpDefinitions(): Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> {
  const flag = process.argv.find((word) => word.startsWith("--mcp-config="));
  return flag === undefined ? {} : (JSON.parse(readFileSync(flag.slice("--mcp-config=".length), "utf8")) as { mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> }).mcpServers;
}

/** One request and its answer, with a server over stdio. */
function pingServer(command: string, args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    let pending = "";
    const send = (message: unknown) => server.stdin.write(`${JSON.stringify(message)}\n`);
    server.on("error", reject);
    server.stdout.setEncoding("utf8");
    server.stdout.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
        const message = JSON.parse(pending.slice(0, at)) as { id?: number; result?: { content?: Array<{ text: string }> } };
        pending = pending.slice(at + 1);
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: {} } });
        } else if (message.id === 2) {
          server.kill();
          resolve(message.result?.content?.[0]?.text ?? "");
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0.0.0" } } });
  });
}

async function mcpLive(): Promise<void> {
  init();
  const flag = process.argv.find((word) => word.startsWith("--mcp-config="));
  const servers = flag === undefined ? {} : (JSON.parse(readFileSync(flag.slice("--mcp-config=".length), "utf8")) as { mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> }).mcpServers;
  let n = 0;
  const answers: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.command === undefined) continue;
    const id = `live-${++n}`;
    emit({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name: `mcp__${name}__ping`, input: {} }] }, session_id: SESSION });
    const answer = await pingServer(server.command, server.args ?? [], server.env ?? {});
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: answer }] }, session_id: SESSION });
    answers.push(answer);
  }
  text(answers.length === 0 ? "no servers" : answers.join(" | "));
  success();
}

const REPLAYS: Record<string, number> = { success: 0, "logged-out": 1, quota: 1, "rate-limited": 1, "execution-error": 1 };

function run(prompt: string): void {
  const exit = REPLAYS[prompt];
  if (exit !== undefined) {
    process.stdout.write("warning: a line that is not JSON\n");
    replay(prompt);
    process.exitCode = exit;
    return;
  }
  switch (prompt) {
    case "echo":
      init();
      text(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), connectors: process.env["ENABLE_CLAUDEAI_MCP_SERVERS"] ?? null }));
      success();
      return;
    // What the call's MCP config file looks like while the call runs: where it is, its modes, and the names of its servers (never a definition).
    case "mcp-file":
    case "mcp-file-hang":
      init();
      text(JSON.stringify(mcpFile()));
      if (prompt === "mcp-file-hang") hang();
      else success();
      return;
    // A CLI that says what is wrong with its MCP config by quoting it: the error must not carry the definitions on.
    case "mcp-error": {
      init();
      const flag = process.argv.find((word) => word.startsWith("--mcp-config="));
      process.stderr.write(`Error: invalid MCP configuration: ${flag === undefined ? "none" : readFileSync(flag.slice("--mcp-config=".length), "utf8")}\n`);
      process.exitCode = 3;
      return;
    }
    // The agent reaches each stdio server of its `--mcp-config` file, as the CLI would: starts it with the file's command, arguments and
    // environment, asks it to `ping`, and reports the answer as the result of a tool call named for the server.
    case "mcp-live":
      void mcpLive();
      return;
    // The agent fails with an error text whose 1 000-character cut falls 12 characters into the last secret value of the file (one that holds `fixture-secret`: a connection's, which the runtime writes after the person's own servers).
    case "secret-at-cut": {
      init();
      const secret = Object.values(mcpDefinitions()).flatMap((server) => Object.values({ ...server.env, ...server.headers })).findLast((value) => value.includes("fixture-secret")) ?? "none";
      emit({ type: "result", subtype: "success", is_error: true, result: `${"e".repeat(1_000 - 12)}${secret}`, session_id: SESSION, usage: { input_tokens: 1, output_tokens: 1 } });
      return;
    }
    // The agent calls two tools of the server sql and one of logs, and one built-in tool. A connection's server has a name of its own for the call
    // (a word, `_`, and the id), so a name counts for the id it ends with.
    case "mcp-calls": {
      init();
      const names = Object.keys(mcpDefinitions());
      const named = (id: string) => names.find((name) => name === id || name.endsWith(`_${id}`)) ?? id;
      for (const [id, name] of [["t1", `mcp__${named("sql")}__query`], ["t2", `mcp__${named("logs")}__tail`], ["t3", "Read"], ["t4", `mcp__${named("sql")}__describe`]] as const) {
        emit({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input: name === "Read" ? { file_path: "README.md" } : {} }] }, session_id: SESSION });
        emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, session_id: SESSION });
      }
      success();
      return;
    }
    // A line of 30 000 characters before the result: a test sets the line limit between that and the result lines.
    case "long-line":
      init();
      process.stdout.write(`${"x".repeat(30_000)}\n`);
      text("done");
      success();
      return;
    // A start message in another permission mode, as a wrapper that adds a bypass flag would give; the call then goes on as if nothing were wrong.
    case "bypass-mode":
      emit({ type: "system", subtype: "init", cwd: process.cwd(), session_id: SESSION, tools: [], model: "fake", permissionMode: "bypassPermissions" });
      text("ran with no checks");
      success();
      return;
    case "dont-ask-mode":
      emit({ type: "system", subtype: "init", cwd: process.cwd(), session_id: SESSION, tools: [], model: "fake", permissionMode: "dontAsk" });
      text("ran as asked");
      success();
      return;
    case "crash":
      init();
      process.stderr.write("Error: something broke\n");
      process.exitCode = 3;
      return;
    case "unknown-option":
      // A CLI older than the flag Tokama passes: exits at once, before any output.
      process.stderr.write("error: unknown option '--safe-mode'\n");
      process.exitCode = 1;
      return;
    case "hang":
      init();
      hang();
      return;
    case "hang-with-child": {
      // A tool the agent started, in the same process group.
      const child = spawn("sleep", ["30"], { stdio: "ignore" });
      init();
      text(`child ${child.pid ?? 0}`);
      hang();
      return;
    }
    case "detached-child": {
      // A tool the agent started in its own session (setsid), left running after the result.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
      child.unref();
      init();
      text(`child ${child.pid ?? 0}`);
      success();
      return;
    }
    case "result-then-hang":
      replay("success");
      hang();
      return;
    case "error-then-hang":
      replay("logged-out");
      hang();
      return;
    case "trap-term":
      // Reports the SIGTERM it gets, as Claude Code stops its own tools on one.
      process.on("SIGTERM", () => {
        text("got SIGTERM");
        process.exit(143);
      });
      init();
      text("ready");
      hang();
      return;
    default:
      process.stderr.write(`fake-claude: unknown scenario "${prompt}"\n`);
      process.exitCode = 2;
  }
}

if (process.argv.includes("--version")) {
  const version = process.env["FAKE_CLAUDE_VERSION"] ?? "2.1.332 (Claude Code)";
  if (version === "exit-3") process.exit(3);
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => (input += chunk));
process.stdin.on("end", () => {
  const message = JSON.parse(input.split("\n")[0] ?? "") as { message: { content: Array<{ text: string }> } };
  // A run loop writes its own prompt: FAKE_CLAUDE_SCENARIO names the scenario then.
  run(process.env["FAKE_CLAUDE_SCENARIO"] ?? message.message.content[0]?.text ?? "");
});
