// A fake `codex --no-daemon exec --json` for the adapter tests. It reads the prompt on stdin; the
// prompt names the scenario, unless FAKE_CODEX_SCENARIO is set: a run loop writes its own prompt.
//
// Fixtures: `read-only`, `edit` and `subagent` are recorded from Codex CLI 0.172.0 and trimmed;
// their folders are rewritten to neutral ones. `auth-failed` is recorded and trimmed.
// `web-search`, `quota`, `rate-limited`, `warning-before-turn` (the warning Codex prints on Linux
// for a `**` pattern, as its source words it) and `error-before-turn` are constructed from the
// event shapes of the recorded ones, since they cannot be produced on demand here. So is
// `subagent-waits`: the two recorded wait lines of `subagent`, eight times over (a wait line has no
// variable part but its item id).
//
// `--version` prints FAKE_CODEX_VERSION (default "codex-cli 0.172.0"), or exits 3 with no output
// when it is `exit-3`.
//
// Run with `node fake-codex.ts <codex args...>`; Node runs the TypeScript as is.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dirname, "fixtures");
const THREAD = "01a22254-0000-7000-8000-000000000000";

const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const replay = (name: string) => process.stdout.write(readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8"));
const hang = () => setInterval(() => {}, 1_000);
const start = () => {
  emit({ type: "thread.started", thread_id: THREAD });
  emit({ type: "turn.started" });
};
const message = (id: number, text: string) => emit({ type: "item.completed", item: { id: `item_${id}`, type: "agent_message", text } });
const completed = () => emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, cache_write_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 } });

/** A command of the agent: a program in a group of its own, as Codex starts a sandboxed command. */
function command(): number {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  child.unref();
  emit({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "/bin/sh -c 'sleep 60'", aggregated_output: "", exit_code: null, status: "in_progress" } });
  return child.pid ?? 0;
}

const REPLAYS: Record<string, number> = { "read-only": 0, edit: 0, subagent: 0, "web-search": 0, "warning-before-turn": 0, reroute: 0, "auth-failed": 1, quota: 1, "rate-limited": 1 };

function run(prompt: string): void {
  const exit = REPLAYS[prompt];
  if (exit !== undefined) {
    process.stderr.write("2026-11-28T00:00:00.000000Z ERROR codex_api: a log line on stderr\n");
    process.stdout.write("warning: a line that is not JSON\n");
    replay(prompt);
    process.exitCode = exit;
    return;
  }
  switch (prompt) {
    case "subagent-waits": {
      // One line every 20 ms, so a guard that stops the call acts before the stream ends.
      const lines = readFileSync(join(FIXTURES, "subagent-waits.jsonl"), "utf8").split("\n").filter((line) => line !== "");
      const next = () => {
        const line = lines.shift();
        if (line === undefined) return;
        process.stdout.write(`${line}\n`);
        setTimeout(next, 20);
      };
      next();
      return;
    }
    case "echo":
      start();
      message(0, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), tmpdir: process.env["TMPDIR"] ?? null }));
      completed();
      return;
    // The model calls two tools of the server sql and one of logs, one after the other.
    case "mcp-calls":
      start();
      for (const [id, server, tool] of [["m1", "sql", "query"], ["m2", "logs", "tail"], ["m3", "sql", "describe"]] as const) {
        emit({ type: "item.started", item: { id, type: "mcp_tool_call", server, tool, status: "in_progress" } });
        emit({ type: "item.completed", item: { id, type: "mcp_tool_call", server, tool, status: "completed" } });
      }
      message(9, "done");
      completed();
      return;
    // The model calls one tool of the connection orders-api.
    case "connection-call":
      start();
      emit({ type: "item.started", item: { id: "c1", type: "mcp_tool_call", server: "orders-api", tool: "get_order", status: "in_progress" } });
      emit({ type: "item.completed", item: { id: "c1", type: "mcp_tool_call", server: "orders-api", tool: "get_order", status: "completed" } });
      message(9, "done");
      completed();
      return;
    // The whole environment of the process goes to the file FAKE_CODEX_ENV_DUMP names (values included), so a test can look for a value there and nowhere else.
    case "dump-env":
      writeFileSync(process.env["FAKE_CODEX_ENV_DUMP"] ?? "", JSON.stringify(process.env));
      start();
      message(0, "done");
      completed();
      return;
    // A CLI that fails and prints every value of its environment: the error must not carry a secret on.
    case "leak-env":
      process.stderr.write(`Error: failed with ${Object.values(process.env).join(" ")}\n`);
      process.exitCode = 1;
      return;
    // A CLI whose error text is cut at 1 000 characters 12 characters into a secret of its environment.
    case "secret-at-cut":
      process.stderr.write(`${"e".repeat(1_000 - 12)}${process.env["ORDERS_DB_PASSWORD"] ?? "none"}\n`);
      process.exitCode = 1;
      return;
    // A CLI that says what is wrong with an override by quoting it: the error must not carry the values on.
    case "mcp-error":
      process.stderr.write(`Error: invalid value in -c/--config override: ${process.argv.find((word) => word.startsWith("mcp_servers=")) ?? "none"}\n`);
      process.exitCode = 1;
      return;
    // A line of 30 000 characters before the result: a test sets the line limit between that and the result lines.
    case "long-line":
      start();
      process.stdout.write(`${"x".repeat(30_000)}\n`);
      message(0, "done");
      completed();
      return;
    case "crash":
      start();
      process.stderr.write("Error: something broke\n");
      process.exitCode = 3;
      return;
    case "unknown-config":
      // A CLI older than a setting Tokama passes, with --strict-config: it exits at once.
      process.stderr.write("Error loading config.toml: unknown configuration field `permissions` in -c/--config override\n");
      process.exitCode = 1;
      return;
    case "unknown-option":
      // A CLI that does not know a flag Tokama passes.
      process.stderr.write("error: unexpected argument '--strict-config' found\n");
      process.exitCode = 2;
      return;
    case "crash-model":
      // A crash that names the model, which may be the person's own default routing.
      start();
      process.stderr.write("Error: model gpt-6.2-sol is not available on this account\n");
      process.exitCode = 1;
      return;
    case "crash-context":
      // A crash that only mentions the model in passing: nothing the person's setup could cause.
      start();
      process.stderr.write("Error: ran out of room in the model's context window\n");
      process.exitCode = 1;
      return;
    case "error-before-turn":
      replay("error-before-turn");
      hang();
      return;
    case "hang":
      start();
      hang();
      return;
    case "result-then-hang":
      replay("read-only");
      hang();
      return;
    case "hang-with-command": {
      // On SIGINT it ends its command, as Codex CLI does, and exits.
      start();
      const pid = command();
      message(2, `command ${pid}`);
      process.on("SIGINT", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
        process.exit(130);
      });
      hang();
      return;
    }
    case "leave-command-on-interrupt": {
      // On SIGINT it exits and leaves its command running: what SIGTERM does to Codex CLI.
      start();
      const pid = command();
      message(2, `command ${pid}`);
      process.on("SIGINT", () => process.exit(130));
      hang();
      return;
    }
    case "ignore-interrupt": {
      start();
      const pid = command();
      message(2, `command ${pid}`);
      process.on("SIGINT", () => message(3, "got SIGINT"));
      hang();
      return;
    }
    default:
      process.stderr.write(`fake-codex: unknown scenario "${prompt}"\n`);
      process.exitCode = 2;
  }
}

// `codex mcp list --json`: the file FAKE_CODEX_MCP_LIST names is the listing, `fail` is a CLI that cannot read its config, and `slow` never answers.
// In a folder that is no project (Tokama's own scratch folder) the real CLI leaves out the repo's servers: FAKE_CODEX_MCP_LIST_USER is that listing, and the same as FAKE_CODEX_MCP_LIST when absent.
if (process.argv.includes("mcp") && process.argv.includes("list")) {
  const outside = process.cwd().includes("tokama-codex-list-") ? process.env["FAKE_CODEX_MCP_LIST_USER"] : undefined;
  const listing = outside ?? process.env["FAKE_CODEX_MCP_LIST"] ?? "[]";
  if (listing === "fail") {
    process.stderr.write("Error: failed to load bootstrap configuration\n");
    process.exit(1);
  }
  if (listing === "slow") setInterval(() => {}, 1_000);
  else process.stdout.write(listing.startsWith("[") ? `${listing}\n` : readFileSync(listing, "utf8"));
} else if (process.argv.includes("--version")) {
  const version = process.env["FAKE_CODEX_VERSION"] ?? "codex-cli 0.172.0";
  if (version === "exit-3") process.exit(3);
  process.stdout.write(`${version}\n`);
  process.exit(0);
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => (input += chunk));
  process.stdin.on("end", () => run(process.env["FAKE_CODEX_SCENARIO"] ?? input.trim()));
}
