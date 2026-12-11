import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProcessRunner, interruptTree, posixProcessTable } from "../../../kernel/process/index.js";
import { descendants } from "../../../kernel/process/leftover.js";
import { buildArgs, profileOverrides } from "./args.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";
import { checkCodexSandbox } from "./support.js";

// The permission profile this adapter builds, read by the real `codex sandbox`. Opt in with
// TOKAMA_REAL_CODEX=<absolute path of the codex to test>; it needs no login and makes no model call.
// Everything runs against a decoy home folder under a temp folder: the real home and its secret
// folders are never read, and Codex gets an empty CODEX_HOME of its own.

const codex = process.env["TOKAMA_REAL_CODEX"];
const enabled = codex !== undefined && codex.startsWith("/");

describe.skipIf(!enabled)("the Codex CLI permission profile against the real sandbox", () => {
  let root = "";
  let home = "";
  let work = "";
  const weird = 'we ird"dir ü';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-real-codex-")));
    home = join(root, "home");
    work = join(root, "repo", ".tokama", "wt", "item");
    for (const dir of [join(home, ".tokama"), join(home, "closed", weird), work, join(root, "chome")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".tokama", "settings.json"), "FAKE-TOKAMA\n");
    writeFileSync(join(home, "closed", weird, "f.txt"), "FAKE-CLOSED\n");
    writeFileSync(join(home, "open.txt"), "OPEN\n");
    writeFileSync(join(work, "a.txt"), "hello\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // Since Codex 0.177 a call without a login exits with "Not logged in" before `turn.started`. A made-up key lets the turn start; `startCall` points the call at a local address, so it fails there and reaches no outside host.
  const fakeLogin = { CODEX_API_KEY: "sk-not-a-real-key" };
  const env = () => ({ PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(root, "chome") });

  /** `codex sandbox` under the profile for a step, with the decoy home. */
  function sandboxed(shell: boolean, command: string[], extraEnv: Record<string, string> = {}): { code: number | null; out: string } {
    const overrides = profileOverrides({ shell }, { tokamaHome: join(home, ".tokama"), closedDirs: [join(home, "closed", weird)] });
    if (!overrides.ok) throw new Error(overrides.error);
    // The npm wrapper of Codex is a Node script: Node must be on the PATH.
    const run = spawnSync(codex ?? "", [...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, "-C", work, ...overrides.value, "-P", "tokama", "--", ...command], { encoding: "utf8", timeout: 60_000, env: { ...env(), ...extraEnv } });
    return { code: run.status, out: `${run.stdout}${run.stderr}` };
  }

  it("keeps /tmp read-only for a step with a shell, except the folder the call has as its TMPDIR", () => {
    // As on Linux, where the engine's temp folder, and so the call's own, is below /tmp.
    const own = mkdtempSync("/tmp/tokama-real-codex-own-");
    const decoy = `/tmp/tokama-real-codex-decoy-${process.pid}.txt`;
    try {
      expect(sandboxed(true, ["sh", "-c", `echo x > ${decoy}`]).code).not.toBe(0);
      expect(existsSync(decoy)).toBe(false);
      expect(sandboxed(true, ["sh", "-c", 'echo x > "$TMPDIR/w.txt" && echo done'], { TMPDIR: own })).toMatchObject({ code: 0, out: expect.stringContaining("done") });
      expect(existsSync(join(own, "w.txt"))).toBe(true);
    } finally {
      rmSync(own, { recursive: true, force: true });
      rmSync(decoy, { force: true });
    }
  });

  it.each([false, true])("runs a command, reads the repo and the rest of the home, and closes Tokama's folder and the closed folders, with shell=%s", (shell) => {
    expect(sandboxed(shell, ["cat", "a.txt"])).toMatchObject({ code: 0, out: expect.stringContaining("hello") });
    expect(sandboxed(shell, ["cat", join(home, "open.txt")])).toMatchObject({ code: 0, out: expect.stringContaining("OPEN") });
    for (const [path, secret] of [
      [join(home, ".tokama", "settings.json"), "FAKE-TOKAMA"],
      [join(home, "closed", weird, "f.txt"), "FAKE-CLOSED"],
    ] as const) {
      const result = sandboxed(shell, ["cat", path]);
      expect(result.code, path).not.toBe(0);
      expect(result.out, path).not.toContain(secret);
    }
  });

  it("lets a step without a shell write nothing, and a step with one write the working folder only", () => {
    expect(sandboxed(false, ["sh", "-c", "echo x > w.txt"]).code).not.toBe(0);
    expect(sandboxed(true, ["sh", "-c", "echo x > w.txt && echo done"])).toMatchObject({ code: 0, out: expect.stringContaining("done") });
    // "Outside" is not below any temp folder: the workspace profile lets a command write `/tmp` and the temp folder, which is where the decoy home lives.
    const outside = join(homedir(), `.tokama-real-codex-outside-${process.pid}.txt`);
    try {
      expect(sandboxed(true, ["sh", "-c", `echo x > ${outside}`]).code).not.toBe(0);
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("gives a step without a shell no network", () => {
    const result = sandboxed(false, ["curl", "-sS", "-m", "8", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com"]);
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain("200");
  });

  /** Starts a call with the final argv in `cwd` until its first `turn.started` (made-up login, local address, so no outside model call), and returns the JSON lines up to then. */
  async function startCall(edit: boolean, ownSetup: boolean): Promise<string[]> {
    // Codex CLI always has a shell: a step may not run without one.
    const built = buildArgs({ model: "gpt-6.2-sol", prompt: "hi", cwd: work, limits: { edit, shell: true, web: false } }, { tokamaHome: join(home, ".tokama"), ownSetup });
    if (!built.ok) throw new Error(built.error);
    // Test-only, keeps the call local: Codex reads the address of its OpenAI provider from this config key, not from OPENAI_BASE_URL. The model call fails on the local address, after `turn.started`.
    const argv = [...built.value.slice(0, -1), "-c", 'openai_base_url="http://127.0.0.1:9"', "-"];
    const child = spawn(codex ?? "", argv, { cwd: work, env: { ...env(), ...fakeLogin }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end("hi\n");
    const lines: string[] = [];
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
    // The turn starts, then the call to the local address fails: everything before it is what Codex says about the settings.
    await new Promise<void>((resolve) => {
      let buffer = "";
      const stop = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.once("exit", () => (clearTimeout(stop), resolve()));
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          lines.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
        if (lines.some((line) => line.includes('"turn.started"'))) child.kill("SIGKILL");
      });
    });
    expect(lines.some((line) => line.includes('"turn.started"')), `stdout:\n${lines.join("\n")}\nstderr:\n${stderr}`).toBe(true);
    return lines.slice(0, lines.findIndex((line) => line.includes('"turn.started"')));
  }

  it.each([
    [false, true],
    [true, true],
    [true, false],
  ])("starts a call with the final argv without an error or warning before the turn, with edit=%s and ownSetup=%s (made-up login, local address, no outside model call)", async (edit, ownSetup) => {
    const before = await startCall(edit, ownSetup);
    expect(before.filter((line) => line.includes('"type":"error"')), "an error or warning before the turn").toEqual([]);
  });

  it.each([false, true])("passes the machine check of the sandbox, with shell=%s", async (shell) => {
    expect(await checkCodexSandbox({ command: [codex ?? ""], runner: createProcessRunner(), env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}` }, shell, signal: new AbortController().signal })).toEqual({ ok: true });
  });

  it("stops the sandboxed command with the CLI: SIGINT to the CLI, SIGKILL to what is left", async () => {
    const overrides = profileOverrides({ shell: true });
    if (!overrides.ok) throw new Error(overrides.error);
    const runner = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
    let pid = 0;
    const backstop = new AbortController();
    const run = runner.run({
      command: { argv: [codex ?? "", ...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, "-C", work, ...overrides.value, "-P", "tokama", "--", "sleep", "97"] },
      cwd: work,
      env: env(),
      signal: backstop.signal,
      onSpawn: (spawned) => void (pid = spawned),
    });
    // The tree, until the command is in it.
    let tree: number[] = [];
    for (const start = Date.now(); Date.now() - start < 15_000; ) {
      const snapshot = await posixProcessTable.list();
      const rootProcess = snapshot.find((p) => p.pid === pid);
      tree = rootProcess === undefined ? [] : descendants(snapshot, rootProcess).map((p) => p.pid);
      if (tree.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try {
      // Codex and the command at least (the npm wrapper makes it three where it does not hand over to the native binary).
      expect(tree.length).toBeGreaterThanOrEqual(2);
      await interruptTree(pid, { table: posixProcessTable, graceMs: 3_000 });
      backstop.abort();
      await run;
      const left = (await posixProcessTable.list()).filter((p) => tree.includes(p.pid));
      expect(left.map((p) => p.pid)).toEqual([]);
    } finally {
      // A failed check must not leave the command running: every pid of the tree is one this test started.
      for (const leftover of tree) {
        try {
          process.kill(leftover, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }, 60_000);
});
