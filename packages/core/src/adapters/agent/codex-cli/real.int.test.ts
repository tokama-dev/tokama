import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profileOverrides } from "./args.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";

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
    for (const dir of [join(home, ".ssh"), join(home, ".docker"), join(home, "closed", weird), work, join(repo, "config", ".env"), join(root, "chome")]) mkdirSync(dir, { recursive: true });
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
    const overrides = profileOverrides({ edit }, { tokamaHome: join(home, ".tokama"), closedDirs: [join(home, "closed", weird)], envRoots: [repo] });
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

  it("gives commands no network", () => {
    const result = sandboxed(true, ["curl", "-sS", "-m", "8", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com"]);
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain("200");
  });
});
