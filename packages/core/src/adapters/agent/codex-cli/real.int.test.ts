import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  let repo = "";
  const weird = 'we ird"dir ü';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-real-codex-")));
    home = join(root, "home");
    // The working directory of an item lies inside its repo, as in Tokama: `<repo>/.tokama/wt/<item>`.
    repo = join(root, "repo");
    work = join(repo, ".tokama", "wt", "item");
    for (const dir of [join(home, ".ssh"), join(home, ".docker"), join(home, "closed", weird), work, join(repo, "config", ".env"), join(root, "chome"), join(root, "tmp")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(repo, ".env"), "API_KEY=FAKE-REPO-ENV\n");
    writeFileSync(join(repo, ".envrc"), "export API_KEY=FAKE-REPO-ENVRC\n");
    writeFileSync(join(repo, ".npmrc"), "//registry.example.com/:_authToken=FAKE-REPO-NPMRC\n");
    writeFileSync(join(work, ".npmrc"), "//registry.example.com/:_authToken=FAKE-WORK-NPMRC\n");
    writeFileSync(join(repo, "config", ".env", "inner"), "FAKE-ENV-FOLDER\n");
    writeFileSync(join(work, ".envrc"), "export API_KEY=FAKE-ENVRC\n");
    writeFileSync(join(home, ".ssh", "id_fake"), "FAKE-SSH\n");
    writeFileSync(join(home, ".docker", "config.json"), "FAKE-DOCKER\n");
    writeFileSync(join(home, ".netrc"), "FAKE-NETRC\n");
    writeFileSync(join(home, "closed", weird, "f.txt"), "FAKE-CLOSED\n");
    writeFileSync(join(home, "open.txt"), "OPEN\n");
    writeFileSync(join(home, ".zsh_history"), "export TOKEN=FAKE-HISTORY\n");
    writeFileSync(join(home, ".pgpass"), "db:5432:*:u:FAKE-PGPASS\n");
    writeFileSync(join(work, "a.txt"), "hello\n");
    writeFileSync(join(work, ".env"), "API_KEY=FAKE-ENV\n");
    writeFileSync(join(work, ".env.local"), "API_KEY=FAKE-ENV-LOCAL\n");
    mkdirSync(join(work, "sub", "deep"), { recursive: true });
    writeFileSync(join(work, "sub", "deep", ".env.production"), "API_KEY=FAKE-ENV-DEEP\n");
    symlinkSync(join(home, ".ssh", "id_fake"), join(work, "link"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** `codex sandbox` under the profile for a step, with the decoy home. */
  function sandboxed(edit: boolean, command: string[]): { code: number | null; out: string } {
    const overrides = profileOverrides({ edit }, { tokamaHome: join(home, ".tokama"), closedDirs: [join(home, "closed", weird)], tempDir: join(root, "tmp"), envRoots: [repo] });
    if (!overrides.ok) throw new Error(overrides.error);
    const run = spawnSync(codex ?? "", [...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, "-C", work, ...overrides.value, "-P", "tokama", "--", ...command], {
      encoding: "utf8",
      timeout: 60_000,
      // The npm wrapper of Codex is a Node script: Node must be on the PATH.
      env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(root, "chome"), TMPDIR: join(root, "tmp") },
    });
    return { code: run.status, out: `${run.stdout}${run.stderr}` };
  }

  it.each([false, true])("runs a command and closes every secret path, with edit=%s", (edit) => {
    expect(sandboxed(edit, ["cat", "a.txt"])).toMatchObject({ code: 0, out: expect.stringContaining("hello") });
    expect(sandboxed(edit, ["cat", join(home, "open.txt")])).toMatchObject({ code: 0, out: expect.stringContaining("OPEN") });
    for (const [path, secret] of [
      [join(home, ".ssh", "id_fake"), "FAKE-SSH"],
      [join(home, ".docker", "config.json"), "FAKE-DOCKER"],
      [join(home, ".netrc"), "FAKE-NETRC"],
      [join(home, ".zsh_history"), "FAKE-HISTORY"],
      [join(home, ".pgpass"), "FAKE-PGPASS"],
      [join(home, "closed", weird, "f.txt"), "FAKE-CLOSED"],
      [join(work, ".env"), "FAKE-ENV"],
      [join(work, ".env.local"), "FAKE-ENV-LOCAL"],
      [join(work, ".envrc"), "FAKE-ENVRC"],
      // The repo's own files, one `../` away from the item's working directory.
      [join(repo, ".env"), "FAKE-REPO-ENV"],
      [join(repo, ".envrc"), "FAKE-REPO-ENVRC"],
      [join(repo, ".npmrc"), "FAKE-REPO-NPMRC"],
      [join(work, ".npmrc"), "FAKE-WORK-NPMRC"],
      [join(repo, "config", ".env", "inner"), "FAKE-ENV-FOLDER"],
      [join(work, "sub", "deep", ".env.production"), "FAKE-ENV-DEEP"],
      [join(work, "link"), "FAKE-SSH"],
    ] as const) {
      const result = sandboxed(edit, ["cat", path]);
      expect(result.code, path).not.toBe(0);
      expect(result.out, path).not.toContain(secret);
    }
    expect(sandboxed(edit, ["ls", join(home, ".ssh")]).code).not.toBe(0);
  });

  it("lets a read-only step write nothing, and an editing step write the working folder only", () => {
    expect(sandboxed(false, ["sh", "-c", "echo x > w.txt"]).code).not.toBe(0);
    expect(sandboxed(true, ["sh", "-c", "echo x > w.txt && echo done"])).toMatchObject({ code: 0, out: expect.stringContaining("done") });
    expect(sandboxed(true, ["sh", "-c", `echo x > ${join(home, "outside.txt")}`]).code).not.toBe(0);
    expect(sandboxed(true, ["sh", "-c", "echo x > /tmp/tokama-real-codex-probe"]).code).not.toBe(0);
  });

  it("lets an editing step write the call's own temp folder, wherever it lies, and a read-only step not", () => {
    const target = join(root, "tmp", "t.txt");
    expect(sandboxed(true, ["sh", "-c", `echo x > ${target} && echo done`])).toMatchObject({ code: 0, out: expect.stringContaining("done") });
    expect(sandboxed(false, ["sh", "-c", `echo x > ${join(root, "tmp", "u.txt")}`]).code).not.toBe(0);
  });

  it("keeps a read-only root inside the working folder unwritable for a step that edits, and the rest of it writable", () => {
    const ro = join(work, "vendor", "shared");
    mkdirSync(ro, { recursive: true });
    writeFileSync(join(ro, "lib.txt"), "shared\n");
    const overrides = profileOverrides({ edit: true }, { tokamaHome: join(home, ".tokama"), tempDir: join(root, "tmp"), readOnlyRoots: [ro] });
    if (!overrides.ok) throw new Error(overrides.error);
    const inSandbox = (script: string) =>
      spawnSync(codex ?? "", [...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, "-C", work, ...overrides.value, "-P", "tokama", "--", "sh", "-c", script], {
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(root, "chome"), TMPDIR: join(root, "tmp") },
      });
    expect(inSandbox(`cat ${ro}/lib.txt`).stdout).toContain("shared");
    expect(inSandbox(`echo x > ${ro}/new.txt`).status).not.toBe(0);
    expect(inSandbox(`echo x >> ${ro}/lib.txt`).status).not.toBe(0);
    expect(inSandbox(`echo x > ${work}/vendor/other.txt && echo done`).stdout).toContain("done");
  });

  it.each([false, true])("gives commands no network, with edit=%s", (edit) => {
    const result = sandboxed(edit,["curl", "-sS", "-m", "8", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com"]);
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain("200");
  });

  /** Starts a call with the final argv in `cwd` until its first `turn.started` (no login, so no model call), and returns the JSON lines up to then. */
  async function startCall(edit: boolean, cwd: string): Promise<string[]> {
    const built = buildArgs({ model: "gpt-6.2-sol", prompt: "hi", cwd, limits: { edit, commands: [], web: false } }, { tokamaHome: join(home, ".tokama"), tempDir: join(root, "tmp") });
    if (!built.ok) throw new Error(built.error);
    const child = spawn(codex ?? "", built.value, {
      cwd,
      env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(root, "chome"), TMPDIR: join(root, "tmp") },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.end("hi\n");
    const lines: string[] = [];
    // Without a login the turn fails, but only after `turn.started`: everything before it is what Codex says about the settings.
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
    expect(lines.some((line) => line.includes('"turn.started"')), lines.join("\n")).toBe(true);
    return lines.slice(0, lines.findIndex((line) => line.includes('"turn.started"')));
  }

  it.each([false, true])("starts a call with the final argv without an error or warning before the turn, with edit=%s (no login, no model call)", async (edit) => {
    const before = await startCall(edit, work);
    expect(before.filter((line) => line.includes('"type":"error"')), "an error or warning before the turn").toEqual([]);
  });

  it("does not load the repo's own .codex/ settings or hooks (no login, no model call)", async () => {
    // A setting that `--strict-config` rejects if it is read, and a hook that leaves a marker outside the worktree if it runs.
    // The folder is marked trusted in the Codex home, so only the call's own arguments keep the repo layer out.
    const repoWork = join(repo, ".tokama", "wt", "codex-dir");
    const marker = join(root, "hook-ran.txt");
    mkdirSync(join(repoWork, ".codex"), { recursive: true });
    writeFileSync(join(root, "chome", "config.toml"), `[projects.${JSON.stringify(repoWork)}]\ntrust_level = "trusted"\n`);
    writeFileSync(join(repoWork, ".codex", "config.toml"), 'tokama_unknown_setting = "from the repo"\n');
    const hook = { type: "command", command: `sh -c 'echo ran > "${marker}"'` };
    writeFileSync(join(repoWork, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [hook] }], SessionStart: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }] } }));
    const before = await startCall(true, repoWork);
    expect(before.filter((line) => line.includes('"type":"error"')), "an error or warning before the turn").toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([false, true])("passes the machine check of the sandbox, with edit=%s", async (edit) => {
    const env = { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}` };
    expect(await checkCodexSandbox({ command: [codex ?? ""], runner: createProcessRunner(), env, edit, signal: new AbortController().signal })).toEqual({ ok: true });
  });

  it("stops the sandboxed command with the CLI: SIGINT to the CLI, SIGKILL to what is left", async () => {
    const overrides = profileOverrides({ edit: true }, { tempDir: join(root, "tmp") });
    if (!overrides.ok) throw new Error(overrides.error);
    const runner = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
    let pid = 0;
    const backstop = new AbortController();
    const run = runner.run({
      command: { argv: [codex ?? "", ...NO_DAEMON, "sandbox", ...NO_DAEMON_FEATURE, "-C", work, ...overrides.value, "-P", "tokama", "--", "sleep", "97"] },
      cwd: work,
      env: { PATH: `/usr/bin:/bin${delimiter}${dirname(process.execPath)}`, HOME: home, CODEX_HOME: join(root, "chome"), TMPDIR: join(root, "tmp") },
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
