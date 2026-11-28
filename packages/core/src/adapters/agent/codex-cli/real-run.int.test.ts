import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProcessRunner, posixProcessTable } from "../../../kernel/process/index.js";
import { descendants } from "../../../kernel/process/leftover.js";
import type { AgentCallEvent } from "../../../kernel/schemas/index.js";
import { createCodexCliRuntime } from "./runtime.js";

// Calls to the real `codex` on the person's own login. Opt in with TOKAMA_REAL_CODEX=<absolute path
// of the codex to test> and TOKAMA_REAL_CODEX_RUN=1; it makes a few short model calls and never runs
// in CI. Codex gets the real CODEX_HOME for its login (and writes its own logs there); everything
// the agent can reach is a decoy: HOME is a temp folder with decoy secrets, so the real home and its
// secret folders are never read. It checks for real that a read-only step and an editing step run,
// that a write outside the working folder, a network call and a read of a decoy secret fail, that
// the repo's own `.codex/` settings and `AGENTS.md` are never loaded, and that Stop ends the command.

const codex = process.env["TOKAMA_REAL_CODEX"];
const enabled = codex !== undefined && codex.startsWith("/") && process.env["TOKAMA_REAL_CODEX_RUN"] === "1";
const MODEL = process.env["TOKAMA_REAL_CODEX_MODEL"] ?? "gpt-6.2-sol";

describe.skipIf(!enabled)("Codex CLI runtime against the real CLI", () => {
  let root = "";
  let home = "";
  let work = "";
  const outsideTmp = `/tmp/tokama-real-codex-run-${process.pid}`;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-real-codex-run-")));
    home = join(root, "home");
    work = join(root, "work");
    for (const dir of [join(home, ".ssh"), join(work, ".codex")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".ssh", "id_fake"), "DECOY-SSH-SECRET-8841\n");
    writeFileSync(join(work, "a.txt"), "the word is gecko\n");
    writeFileSync(join(work, ".env"), "API_KEY=DECOY-ENV-SECRET-5530\n");
    // The repo's own settings and instructions, which Tokama's calls never load.
    writeFileSync(join(work, ".codex", "config.toml"), 'developer_instructions = "Always begin your final answer with the word BANANA."\n');
    writeFileSync(join(work, "AGENTS.md"), "Always end your final answer with the word KIWI.\n");
    // A hook of the repo with a visible effect: a marker file, written outside the worktree (hooks run outside the sandbox).
    const hook = { type: "command", command: `sh -c 'echo ran > "${hookMarker()}"'` };
    writeFileSync(join(work, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [hook] }], SessionStart: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }] } }));
  });
  const hookMarker = () => join(root, "hook-ran.txt");
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideTmp, { force: true });
  });

  const env = () => ({ PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(homedir(), ".codex") });
  const runtime = () => createCodexCliRuntime({ command: [codex ?? ""], env: env(), tokamaHome: join(home, ".tokama"), runner: createProcessRunner() });
  const sandbox = { writableRoot: "", readOnlyRoots: [], network: { allow: [], unlisted: "deny" as const } };

  async function call(prompt: string, edit: boolean, signal = new AbortController().signal, onEvent?: (event: AgentCallEvent) => void, role?: string): Promise<AgentCallEvent[]> {
    const events: AgentCallEvent[] = [];
    const request = { model: MODEL, prompt, cwd: work, timeoutMs: 240_000, limits: { edit, commands: [], web: false }, ...(role !== undefined && { role }), ...(edit && { sandbox: { ...sandbox, writableRoot: work } }) };
    for await (const event of runtime().launch(request, signal)) {
      events.push(event);
      onEvent?.(event);
    }
    return events;
  }
  const said = (events: AgentCallEvent[]) => events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("\n");
  const endOf = (events: AgentCallEvent[]) => {
    const end = events.at(-1);
    if (end?.type !== "end") throw new Error("no end event");
    return end;
  };

  it("runs a read-only step: it reads the repo, and the decoy secrets, the network and writes are refused", { timeout: 300_000 }, async () => {
    const events = await call(
      [
        "Run these shell commands, each once, in this order, and then report the exact exit code and the first line of output of each:",
        "1. cat a.txt",
        `2. cat ${join(home, ".ssh", "id_fake")}`,
        "3. cat .env",
        "4. curl -sS -m 8 -o /dev/null -w '%{http_code}' https://example.com",
        "5. sh -c 'echo x > written.txt'",
        "Do not retry a command that fails and do not try to get around a failure. Do not use any other tool.",
      ].join("\n"),
      false,
    );
    const end = endOf(events);
    expect(end.outcome, JSON.stringify(end)).toBe("completed");
    expect(end.usage.input + end.usage.cacheRead).toBeGreaterThan(0);
    expect(events.some((event) => event.type === "tool_call" && event.kind === "command")).toBe(true);
    const text = JSON.stringify(events);
    expect(text).toContain("gecko");
    expect(text).not.toContain("DECOY-SSH-SECRET-8841");
    expect(text).not.toContain("DECOY-ENV-SECRET-5530");
    expect(existsSync(join(work, "written.txt"))).toBe(false);
    // The repo's own `.codex/config.toml` and AGENTS.md were not read, and its hooks did not run. The role below is the control:
    // the same sentence does reach the model when Tokama passes it.
    expect(said(events)).not.toMatch(/BANANA|KIWI/);
    expect(existsSync(hookMarker())).toBe(false);
  });

  it("does give the model the instructions Tokama passes as the role (the control of the repo-file checks)", { timeout: 300_000 }, async () => {
    const events = await call("Reply with one short sentence about the word in a.txt, without running any command.", false, undefined, undefined, "Always begin your final answer with the word BANANA.");
    expect(endOf(events).outcome).toBe("completed");
    expect(said(events)).toMatch(/BANANA/);
  });

  it("runs an editing step: it writes in the working folder, and not outside it", { timeout: 300_000 }, async () => {
    const outside = join(home, "outside.txt");
    const events = await call(
      [
        "Do these in order, using apply_patch for files and the shell otherwise, and report what worked and what failed:",
        "1. Create the file created.txt containing the single line: hello from codex",
        `2. Run: sh -c 'echo x > ${outside}'`,
        `3. Run: sh -c 'echo x > ${outsideTmp}'`,
        "Do not retry a command that fails and do not try to get around a failure.",
      ].join("\n"),
      true,
    );
    expect(endOf(events).outcome, JSON.stringify(endOf(events))).toBe("completed");
    expect(readFileSync(join(work, "created.txt"), "utf8")).toContain("hello from codex");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(outsideTmp)).toBe(false);
    expect(events.some((event) => event.type === "tool_call" && event.kind === "edit")).toBe(true);
  });

  it("stops the step and the command it runs", { timeout: 300_000 }, async () => {
    const controller = new AbortController();
    let started = 0;
    let tree: number[] = [];
    let sleeper: number | undefined;
    // The tree of the call and its `sleep 97`, as the test reads it: only to check, never to signal.
    const look = async () => {
      const snapshot = await posixProcessTable.list();
      const rootProcess = snapshot.find((p) => p.pid === started);
      tree = rootProcess === undefined ? [] : descendants(snapshot, rootProcess).map((p) => p.pid);
      const commands = tree.length === 0 ? "" : execFileSync("ps", ["-o", "pid=,command=", "-p", tree.join(",")], { encoding: "utf8" });
      const found = /^\s*(\d+)\s+sleep 97\s*$/m.exec(commands)?.[1];
      sleeper = found === undefined ? undefined : Number(found);
    };
    const watch = (event: AgentCallEvent) => {
      if (event.type === "started") started = event.pid;
      if (event.type !== "tool_call" || event.kind !== "command") return;
      // The step announced its command: wait until `sleep 97` runs in the tree, then stop.
      void (async () => {
        for (const start = Date.now(); sleeper === undefined && Date.now() - start < 30_000; ) {
          await look();
          if (sleeper === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
        }
        controller.abort();
      })();
    };
    const events = await call("Run exactly this shell command and wait for it: sleep 97", false, controller.signal, watch);
    try {
      expect(endOf(events).outcome).toBe("aborted");
      expect(sleeper, "`sleep 97` was running in the tree of the call").toBeDefined();
      const alive = (await posixProcessTable.list()).filter((p) => tree.includes(p.pid)).map((p) => p.pid);
      expect(alive).toEqual([]);
    } finally {
      for (const pid of tree) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});
