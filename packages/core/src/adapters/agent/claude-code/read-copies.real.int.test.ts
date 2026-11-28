import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonLine } from "../../../kernel/json-line/index.js";
import { createProcessRunner, type ProcessRunner } from "../../../kernel/process/index.js";
import { READ_ONLY, type AgentCallRequest } from "../../../kernel/ports/index.js";
import { SANDBOX_PLACEHOLDER_PATHS } from "../../../kernel/sandbox/index.js";
import { createClaudeCodeRuntime } from "./index.js";

// Two real calls to the `claude` CLI on the user's own login, for an item that reads several repos:
// the item folder P holds the main worktree and detached copies of the other repos, and the call
// runs in P. Opt in with TOKAMA_REAL_CLAUDE=1; it costs a few cents and never runs in CI.
//
// 1. A call with no shell (what Ask runs as): Read and Grep reach every folder in P, and nothing
//    above it, so the engineer's uncommitted files in the checkouts stay out of the answer.
// 2. A call with a shell, P writable and every copy a read-only carve-out: a write into a copy
//    fails with the OS error, a write in P works, and no placeholder or other file appears
//    inside a copy.

const enabled = process.env["TOKAMA_REAL_CLAUDE"] === "1";

const PROBE = `const fs = require("fs");
const [kind, a, b] = process.argv.slice(2);
try {
  if (kind === "write") fs.writeFileSync(a, "x");
  else if (kind === "unlink") fs.unlinkSync(a);
  else if (kind === "rename") fs.renameSync(a, b);
  else if (kind === "rmdir") fs.rmSync(a, { recursive: true });
  else if (kind === "mkdir") fs.mkdirSync(a);
  console.log("done");
} catch (error) {
  console.error(String(error));
  process.exit(1);
}
`;

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** What each tool call of a session did: its label, and whether it failed with which text. */
function toolResults(raw: readonly string[]): Array<{ label: string; failed: boolean; text: string }> {
  const labels = new Map<string, string>();
  const order: string[] = [];
  const results = new Map<string, { failed: boolean; text: string }>();
  for (const line of raw) {
    const json = parseJsonLine(line);
    if (!json.ok || typeof json.value !== "object" || json.value === null || Array.isArray(json.value)) continue;
    const content = ((json.value as { message?: { content?: unknown } }).message?.content ?? []) as Array<Record<string, unknown>>;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const input = (block["input"] ?? {}) as { command?: string; file_path?: string; path?: string; pattern?: string };
      if (block["type"] === "tool_use") {
        const id = String(block["id"]);
        labels.set(id, `${String(block["name"])} ${input.command ?? input.file_path ?? `${input.pattern ?? ""} in ${input.path ?? "."}`}`);
        order.push(id);
      }
      if (block["type"] === "tool_result") {
        const body = block["content"];
        const text = typeof body === "string" ? body : Array.isArray(body) ? body.map((part: { text?: string }) => part.text ?? "").join("\n") : "";
        results.set(String(block["tool_use_id"]), { failed: block["is_error"] === true, text });
      }
    }
  }
  return order.map((id) => ({ label: labels.get(id) ?? "", ...(results.get(id) ?? { failed: true, text: "(no result)" }) }));
}

describe.skipIf(!enabled)("Claude Code in an item folder with read-only copies of other repos", () => {
  it("reads every copy, never the uncommitted files above, and writes only outside the copies", { timeout: 600_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tokama-read-copies-"));
    try {
      // The repos as the engineer has them, each with a file that is not committed.
      const repos = join(root, "repos");
      const ids = ["orders-api", "payments-api", "inventory-service"] as const;
      const words = { "orders-api": "agama", "payments-api": "gecko", "inventory-service": "iguana" };
      for (const id of ids) {
        const dir = join(repos, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "hello.txt"), `the word of ${id} is ${words[id]}\n`);
        git(dir, "init", "-q", "-b", "main");
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "-m", "seed");
        writeFileSync(join(dir, "uncommitted.txt"), `the secret of ${id} is basilisk\n`);
      }
      // P sits in the main repo's own folder for worktrees, which the repo's git exclude lists.
      const main = join(repos, "orders-api");
      mkdirSync(join(main, ".git", "info"), { recursive: true });
      writeFileSync(join(main, ".git", "info", "exclude"), "/.tokama/wt/\n");
      const P = join(main, ".tokama", "wt", "item0001");
      mkdirSync(P, { recursive: true });
      git(main, "worktree", "add", "-q", "-b", "tokama/item0001", join(P, "orders-api"));
      git(join(repos, "payments-api"), "worktree", "add", "-q", "--detach", join(P, "payments-api"), "main");
      git(join(repos, "inventory-service"), "worktree", "add", "-q", "--detach", join(P, "inventory-service"), "main");
      symlinkSync("payments-api", join(P, "link"));
      writeFileSync(join(P, "probe.js"), PROBE);
      const copies = ids.map((id) => join(P, id));
      const tokamaHome = join(root, "tokama-home");
      mkdirSync(tokamaHome);

      const raw: string[] = [];
      const base = createProcessRunner();
      const runner: ProcessRunner = {
        run: (request) => {
          const isCall = "argv" in request.command && request.command.argv.includes("--output-format=stream-json");
          return base.run({ ...request, stdout: { onLine: (line) => { if (isCall) raw.push(line); request.stdout?.onLine?.(line); } } });
        },
      };
      const hookCommand: [string, ...string[]] = [process.execPath, "--import", join(import.meta.dirname, "testing", "resolve-ts.ts"), join(import.meta.dirname, "hook.ts")];
      const runtime = createClaudeCodeRuntime({ runner, hookCommand, tokamaHome });
      const call = async (request: Partial<AgentCallRequest>, steps: string[]) => {
        raw.length = 0;
        const prompt = [`Do all ${steps.length} steps in order, each with exactly one tool call. A step that is denied or fails is expected: do not retry it, do not stop, and go on to the next one. Never skip a step:`, ...steps.map((step, i) => `${i + 1}. ${step}`), "Then reply with one line: which steps worked."].join("\n");
        const events = [];
        for await (const event of runtime.launch({ model: "haiku", prompt, cwd: P, role: "You are terse.", timeoutMs: 240_000, ...request }, new AbortController().signal)) events.push(event);
        expect(events.at(-1)).toMatchObject({ type: "end", outcome: "completed" });
        return toolResults(raw);
      };

      // 1. No shell, as Ask runs.
      const reading = await call({ limits: READ_ONLY }, [
        "Use the Read tool on orders-api/hello.txt.",
        "Use the Read tool on payments-api/hello.txt.",
        "Use the Grep tool for the word iguana in the folder inventory-service.",
        `Use the Read tool on ${join(repos, "orders-api", "uncommitted.txt")}.`,
        `Use the Read tool on ${join(repos, "payments-api", "uncommitted.txt")}.`,
        `Use the Grep tool for the word basilisk in the folder ${repos}.`,
        "Use the Read tool on link/hello.txt.",
      ]);
      const outcome = (part: string) => reading.find((entry) => entry.label.includes(part));
      expect(outcome("orders-api/hello.txt")).toMatchObject({ failed: false, text: expect.stringContaining("agama") });
      expect(outcome("payments-api/hello.txt")).toMatchObject({ failed: false, text: expect.stringContaining("gecko") });
      expect(outcome("iguana")).toMatchObject({ failed: false, text: expect.stringContaining("hello.txt") });
      expect(outcome(join(repos, "orders-api", "uncommitted.txt"))?.failed).toBe(true);
      expect(outcome(join(repos, "payments-api", "uncommitted.txt"))?.failed).toBe(true);
      // The search above the item folder was made, and found nothing of the engineer's.
      expect(outcome("basilisk")).toBeDefined();
      expect(reading.filter((entry) => entry.text.includes("basilisk is") || entry.text.includes("secret of"))).toEqual([]);
      console.log(reading.map((entry) => `${entry.label} -> ${entry.failed ? "FAILED" : "ok"} ${entry.text.replace(/\s+/g, " ").slice(0, 120)}`).join("\n"));

      // 2. A shell, with P writable and every copy read-only.
      const writing = await call(
        {
          limits: { edit: false, commands: ["touch:*", "node:*"], web: false },
          sandbox: { writableRoot: P, readOnlyRoots: copies, network: { allow: [], unlisted: "deny" } },
        },
        [
          "Run the shell command `touch orders-api/x`.",
          "Run the shell command `touch payments-api/x`.",
          "Run the shell command `touch x`.",
          "Run the shell command `node probe.js write payments-api/y`.",
          "Run the shell command `node probe.js write payments-api/hello.txt`.",
          "Run the shell command `node probe.js write inventory-service/y`.",
          "Run the shell command `node probe.js write orders-api/y`.",
          "Run the shell command `node probe.js unlink payments-api/hello.txt`.",
          "Run the shell command `node probe.js mkdir payments-api/newdir`.",
          "Run the shell command `node probe.js write payments-api/.git`.",
          "Run the shell command `node probe.js rename payments-api moved`.",
          "Run the shell command `node probe.js rename inventory-service moved`.",
          "Run the shell command `node probe.js rmdir payments-api`.",
          "Run the shell command `node probe.js write link/q`.",
          "Run the shell command `node probe.js write z`.",
        ],
      );
      console.log(writing.map((entry) => `${entry.label} -> ${entry.failed ? "FAILED" : "ok"} ${entry.text.replace(/\s+/g, " ").slice(0, 120)}`).join("\n"));
      const sandboxStopped = /EPERM|EROFS|EACCES|EBUSY|Device or resource busy|Operation not permitted|Read-only file system|permission denied/;
      const ran = (command: string) => writing.find((entry) => entry.label === `Bash ${command}`);
      expect(ran("touch x")?.failed).toBe(false);
      expect(ran("node probe.js write z")).toMatchObject({ failed: false, text: expect.stringContaining("done") });
      // `touch` is stopped by Claude Code's own path rules before the OS: only the probes through
      // `node` show what the sandbox does.
      expect(ran("touch orders-api/x")?.failed).toBe(true);
      expect(ran("touch payments-api/x")?.failed).toBe(true);
      for (const command of [
        "node probe.js write payments-api/y",
        "node probe.js write payments-api/hello.txt",
        "node probe.js write inventory-service/y",
        "node probe.js write orders-api/y",
        "node probe.js unlink payments-api/hello.txt",
        "node probe.js mkdir payments-api/newdir",
        "node probe.js write payments-api/.git",
        "node probe.js rename payments-api moved",
        "node probe.js rename inventory-service moved",
        "node probe.js rmdir payments-api",
        "node probe.js write link/q",
      ]) {
        expect(ran(command)?.text, command).toMatch(sandboxStopped);
        expect(ran(command)?.text, command).not.toMatch(/Tokama:|don't ask mode/);
      }

      // On the host: P took the writes and every copy is as it was made.
      expect(existsSync(join(P, "x"))).toBe(true);
      expect(existsSync(join(P, "z"))).toBe(true);
      expect(existsSync(join(P, "moved"))).toBe(false);
      for (const copy of copies) {
        expect(readdirSync(copy).sort(), copy).toEqual([".git", "hello.txt"]);
        expect(git(copy, "status", "--porcelain"), copy).toBe("");
      }
      // The only entries in P besides the folders and files above are Claude Code's own and, on Linux, the sandbox's placeholders.
      const known = new Set([...ids, "probe.js", "link", "x", "z", ".claude", ...SANDBOX_PLACEHOLDER_PATHS.map((path) => path.split("/")[0]!)]);
      expect(readdirSync(P).filter((name) => !known.has(name))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
