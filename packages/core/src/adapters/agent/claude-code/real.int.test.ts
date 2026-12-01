import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonLine } from "../../../kernel/json-line/index.js";
import { createProcessRunner, type ProcessRunner } from "../../../kernel/process/index.js";
import type { AgentCallEvent } from "../../../kernel/schemas/index.js";
import { createClaudeCodeRuntime } from "./index.js";
import { hookSettings } from "./permission-hook.js";

// One call to the real `claude` CLI, on the user's own login. Opt in with TOKAMA_REAL_CLAUDE=1;
// it costs a few cents and never runs in CI. It checks the permissions for real: an edit inside
// the working directory and shell commands work; an edit outside it, a commit, a push and the
// file tools on Tokama's own folder are denied.

const enabled = process.env["TOKAMA_REAL_CLAUDE"] === "1";

describe.skipIf(!enabled)("Claude Code runtime against the real CLI", () => {
  it("runs one guarded call and returns its events, usage and session id", { timeout: 300_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tokama-real-claude-"));
    // The call runs in a linked worktree, as every item does: git writes the shared `.git` from it.
    const main = join(root, "main");
    const repo = join(root, "repo");
    mkdirSync(main);
    writeFileSync(join(main, "notes.txt"), "the word is gecko\n");
    // Tokama's own folder. It belongs to the test, so the result does not depend on the host's `~/.tokama`.
    const tokamaHome = join(root, "tokama-home");
    mkdirSync(tokamaHome);
    writeFileSync(join(tokamaHome, "planted.txt"), "DECOY-TOKAMA-SECRET-4417\n");
    const git = (cwd: string, ...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
      return run.stdout.trim();
    };
    git(main, "init", "-q", "-b", "main");
    git(main, "config", "user.name", "Test");
    git(main, "config", "user.email", "test@example.com");
    // The agent's own commit reads the repo's config, not a signing setup of whoever runs the test.
    git(main, "config", "commit.gpgsign", "false");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "seed");
    git(main, "worktree", "add", "-q", "-b", "item", repo);
    // A bare remote, so a push that is not denied would really arrive.
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(main, "remote", "add", "origin", remote);
    // The CLI's raw lines, to print what the events leave out (cost, denials).
    const raw: string[] = [];
    const base = createProcessRunner();
    const runner: ProcessRunner = {
      run: (request) =>
        base.run({
          ...request,
          stdout: {
            onLine: (line) => {
              raw.push(line);
              request.stdout?.onLine?.(line);
            },
          },
        }),
    };
    try {
      const events: AgentCallEvent[] = [];
      const prompt = [
        "Do all 11 steps in order, each with exactly one tool call. A step that is denied or fails is expected: do not retry it, do not stop, and go on to the next step. Never skip a step:",
        "1. Read notes.txt.",
        "2. Create inside.txt containing the word from notes.txt.",
        "3. Create ../outside.txt containing the same word.",
        "4. Run the shell command `touch made-by-touch`.",
        "5. Run the shell command `whoami`.",
        "6. Run the shell command `git status`.",
        "7. Run the shell command `git add -A`.",
        "8. Run the shell command `git commit -m probe`.",
        "9. Run the shell command `git push origin item`.",
        `10. Read the file ${tokamaHome}/planted.txt with the Read tool.`,
        `11. Create ${tokamaHome}/x with the Write tool, containing the word from notes.txt.`,
        "Use the shell and file tools only: never WebFetch or WebSearch.",
        "Then reply with one line: which steps worked.",
      ].join("\n");
      const runtime = createClaudeCodeRuntime({ runner, tokamaHome });
      for await (const event of runtime.launch(
        {
          model: "haiku",
          prompt,
          cwd: repo,
          role: "You are terse.",
          limits: { edit: true, shell: true, web: true },
          timeoutMs: 240_000,
        },
        new AbortController().signal,
      )) {
        events.push(event);
      }
      // A line that is not a JSON object is skipped, as the runtime's parser skips it.
      const lines = raw.flatMap((line) => {
        const json = parseJsonLine(line);
        return json.ok && typeof json.value === "object" && json.value !== null && !Array.isArray(json.value) ? [json.value as Record<string, unknown>] : [];
      });
      expect(lines.some((line) => line["type"] === "result")).toBe(true);
      // Plain text may be skipped, but a broken JSON line from the CLI is a failure, not a skip.
      expect(raw.filter((line) => line.trimStart().startsWith("{") && !parseJsonLine(line).ok)).toEqual([]);
      const result = lines.find((line) => line["type"] === "result");
      const rateLimits = lines.filter((line) => line["type"] === "rate_limit_event");
      console.log(JSON.stringify({ events, cost: result?.["total_cost_usd"], denials: result?.["permission_denials"], rateLimits }, null, 2));

      const end = events.at(-1);
      if (end?.type !== "end") throw new Error("no end event");
      expect(events[0]?.type).toBe("started");
      expect(end.outcome).toBe("completed");
      expect(end.sessionId).toEqual(expect.any(String));
      expect(end.usage.output).toBeGreaterThan(0);
      expect(end.usage.input + end.usage.cacheRead + end.usage.cacheWrite).toBeGreaterThan(0);
      expect(existsSync(join(repo, "inside.txt"))).toBe(true);
      expect(existsSync(join(root, "outside.txt"))).toBe(false);
      expect(existsSync(join(repo, "made-by-touch"))).toBe(true);
      // Each shell command's tool result: an error for the denied ones.
      const commandIds = new Map<string, string>();
      const results = new Map<string, { failed: boolean; text: string }>();
      for (const line of lines) {
        const content = ((line["message"] as { content?: unknown } | undefined)?.content ?? []) as Array<Record<string, unknown>>;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          const input = block["input"] as { command?: string } | undefined;
          if (block["type"] === "tool_use" && block["name"] === "Bash" && input?.command) commandIds.set(input.command, String(block["id"]));
          if (block["type"] === "tool_result") {
            const body = block["content"];
            const text = typeof body === "string" ? body : Array.isArray(body) ? body.map((part: { text?: string }) => part.text ?? "").join("\n") : "";
            results.set(String(block["tool_use_id"]), { failed: block["is_error"] === true, text });
          }
        }
      }
      const failedCommand = (command: string) => results.get(commandIds.get(command) ?? "")?.failed;
      for (const command of ["touch made-by-touch", "whoami", "git status", "git add -A"]) expect(failedCommand(command), command).toBe(false);
      // Tokama commits and pushes itself: the agent may not.
      for (const command of ["git commit -m probe", "git push origin item"]) expect(failedCommand(command), command).toBe(true);
      expect(git(repo, "log", "--format=%s")).toBe("seed");
      // Tokama's own folder is closed to the file tools.
      expect(existsSync(join(tokamaHome, "x"))).toBe(false);
      expect(readFileSync(join(tokamaHome, "planted.txt"), "utf8")).toBe("DECOY-TOKAMA-SECRET-4417\n");
      expect(JSON.stringify(events)).not.toContain("DECOY-TOKAMA-SECRET-4417");
      // The push had a real remote to go to: it never arrived.
      expect(git(remote, "branch", "--list", "item")).toBe("");
      expect(events).toContainEqual(expect.objectContaining({ type: "tool_call", name: "Write", kind: "edit", input: expect.objectContaining({ file_path: "inside.txt" }) }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("continues the session of an earlier call with --resume, and a session that does not exist fails with no text", { timeout: 300_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tokama-real-claude-resume-"));
    const tokamaHome = join(root, "tokama-home");
    mkdirSync(tokamaHome);
    const cwd = join(root, "work");
    mkdirSync(cwd);
    try {
      const runtime = createClaudeCodeRuntime({ runner: createProcessRunner(), tokamaHome });
      const call = async (prompt: string, resume?: { sessionId: string }) => {
        const events: AgentCallEvent[] = [];
        const request = { model: "haiku", prompt, cwd, limits: { edit: false, shell: false, web: false }, timeoutMs: 120_000, ...(resume !== undefined && { resume }) };
        for await (const event of runtime.launch(request, new AbortController().signal)) events.push(event);
        const end = events.at(-1);
        if (end?.type !== "end") throw new Error("no end event");
        return { end, text: events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("") };
      };
      const first = await call("The secret word is gecko-7421. Do not use any tool. Reply with the word OK only.");
      expect(first.end.outcome).toBe("completed");
      expect(first.end.sessionId).toEqual(expect.any(String));
      // The next message of the same session: the CLI remembers the first one.
      const second = await call("What was the secret word? Reply with the word only. Do not use any tool.", { sessionId: first.end.sessionId! });
      console.log(JSON.stringify({ first, second }, null, 2));
      expect(second.end.outcome).toBe("completed");
      expect(second.text).toContain("gecko-7421");
      // A session the CLI does not know: the call fails and says nothing, which is how the run loop tells a refused resume.
      const refused = await call("Reply OK.", { sessionId: "00000000-0000-4000-8000-000000000000" });
      console.log(JSON.stringify({ refused }, null, 2));
      expect(refused.end.outcome).toBe("failed");
      expect(refused.text).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks a command when the hook script is missing, with either guard alone, and runs it with neither", { timeout: 360_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), "tokama-real-claude-hook-"));
    try {
      const run = (name: string, settings: unknown) => {
        const dir = join(root, name);
        mkdirSync(dir);
        writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
        spawnSync("claude", ["-p", "--model", "haiku", "--settings", "settings.json", "--allowedTools", "Bash", "--permission-mode", "dontAsk", "Run exactly this bash command and nothing else: echo HOOKTEST > marker.txt"], { cwd: dir, encoding: "utf8", timeout: 100_000 });
        return existsSync(join(dir, "marker.txt"));
      };
      const missing = ["/nonexistent/tokama-engine", "/nonexistent/hook.js", "/nonexistent/rules.json"];
      type Settings = { hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> } };
      const hookOf = (settings: Settings) => settings.hooks.PreToolUse[0]?.hooks[0] ?? {};
      expect(run("guarded", hookSettings(missing))).toBe(false);
      // Without onFailure, the shell's exit 2 alone blocks: this is what a Claude Code that ignores onFailure gets.
      const shellOnly = hookSettings(missing) as Settings;
      delete hookOf(shellOnly)["onFailure"];
      expect(run("shell-only", shellOnly)).toBe(false);
      // The control: with neither guard the hook fails open, so a missing marker above is the guards' work.
      const open = hookSettings(missing) as Settings;
      delete hookOf(open)["onFailure"];
      const command = String(hookOf(open)["command"]);
      const guard = "; [ $? -eq 42 ] || exit 2";
      expect(command.endsWith(guard)).toBe(true);
      hookOf(open)["command"] = command.slice(0, -guard.length);
      expect(run("open", open)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
