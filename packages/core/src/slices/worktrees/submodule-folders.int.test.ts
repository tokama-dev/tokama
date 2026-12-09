import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner, type ProcessRunner } from "../../kernel/process/index.js";
import { stageItem, type SubmoduleRecord } from "./commit.js";

// Real git, an empty HOME and no system config: a repo with a filled submodule, and what `stageItem`
// and `submoduleStates` say about the files in its folder.

const SLOW = { timeout: 30_000 };

let root: string;
let repo: string;
let sub: string;
let runner: ProcessRunner;
let git: Git;
let spawned: string[][];

async function plain(cwd: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const result = await runner.run({ command: { argv: ["git", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args] }, cwd, env: { GIT_CONFIG_NOSYSTEM: "1" }, stdout: { onLine: (line) => out.push(line) } });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.join("\n");
}

async function init(path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  await plain(path, "init", "-q", "-b", "main");
  await plain(path, "config", "user.name", "Test");
  await plain(path, "config", "user.email", "test@example.com");
}

/** The folder of the submodule in the outer repo. */
const inSub = (...parts: string[]) => join(repo, "sm", ...parts);

/** A loose object or a pack file, relative to the object folder: not a lock or temp file that git's background maintenance leaves there for a moment. */
const OBJECT_FILE = /^(?:[0-9a-f]{2}\/[0-9a-f]{38,}|pack\/pack-[0-9a-f]+\.(?:pack|idx))$/;

/** Every object file (loose or in a pack) under the real object folder of the outer repo. */
function objectFiles(): string[] {
  const found: string[] = [];
  const root = join(repo, ".git", "objects");
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else found.push(join(dir, entry.name));
    }
  };
  walk(root);
  return found.filter((file) => OBJECT_FILE.test(relative(root, file))).sort();
}

const state = async (): Promise<string> => {
  const states = await git.submoduleStates(repo, ["sm"]);
  if (!states.ok) throw new Error(states.error.message);
  return states.value[0]!.state;
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-submodule-")));
  const home = join(root, "home");
  mkdirSync(home);
  spawned = [];
  const inner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  runner = inner;
  git = createGit({
    runner: {
      run: (request) => {
        if ("argv" in request.command) spawned.push([...request.command.argv]);
        return inner.run(request);
      },
    },
  });
  sub = join(root, "sub");
  await init(sub);
  writeFileSync(join(sub, "f.txt"), "one\n");
  writeFileSync(join(sub, "g.txt"), "two\n");
  writeFileSync(join(sub, ".gitignore"), "*.log\n");
  await plain(sub, "add", "-A");
  await plain(sub, "commit", "-q", "-m", "sub seed");
  repo = join(root, "repo");
  await init(repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await plain(repo, "add", "-A");
  await plain(repo, "commit", "-q", "-m", "seed");
  await plain(repo, "submodule", "add", "-q", sub, "sm");
  await plain(repo, "commit", "-q", "-m", "add sm");
}, SLOW.timeout);
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("submoduleStates", () => {
  it("is the same on every call while the folder is untouched", SLOW, async () => {
    const first = await state();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await state()).toBe(first);
  });

  it("changes on an edit, a new file, a delete, an edit hidden by assume-unchanged, and a new folder", SLOW, async () => {
    const start = await state();
    const seen = new Set([start]);
    const differs = async () => {
      const now = await state();
      expect(seen.has(now)).toBe(false);
      seen.add(now);
    };
    writeFileSync(inSub("f.txt"), "edited\n");
    await differs();
    writeFileSync(inSub("f.txt"), "one\n");
    expect(await state()).toBe(start);
    writeFileSync(inSub("new.txt"), "new\n");
    await differs();
    unlinkSync(inSub("new.txt"));
    unlinkSync(inSub("g.txt"));
    await differs();
    writeFileSync(inSub("g.txt"), "two\n");
    expect(await state()).toBe(start);
    // The submodule's own index says the file is unchanged: its `status` would stay quiet.
    await plain(inSub(), "update-index", "--assume-unchanged", "g.txt");
    writeFileSync(inSub("g.txt"), "hidden\n");
    expect(await plain(inSub(), "status", "--porcelain")).toBe("");
    await differs();
    writeFileSync(inSub("g.txt"), "two\n");
    mkdirSync(inSub("deep"));
    writeFileSync(inSub("deep", "x.txt"), "x\n");
    await differs();
  });

  it("does not change on a file the submodule ignores", SLOW, async () => {
    const start = await state();
    writeFileSync(inSub("debug.log"), "noise\n");
    expect(await state()).toBe(start);
  });

  it("changes on an edit inside a repo nested in the submodule folder", SLOW, async () => {
    await init(inSub("vendor", "lib"));
    writeFileSync(inSub("vendor", "lib", "l.txt"), "l\n");
    const start = await state();
    expect(await state()).toBe(start);
    writeFileSync(inSub("vendor", "lib", "l.txt"), "changed\n");
    expect(await state()).not.toBe(start);
  });

  it("says empty for a missing or empty folder and other for a file or a link, and reads nothing through a link", SLOW, async () => {
    const states = async (path: string) => {
      const out = await git.submoduleStates(repo, [path]);
      if (!out.ok) throw new Error(out.error.message);
      return out.value[0]!.state;
    };
    expect(await states("missing")).toBe("empty");
    mkdirSync(join(repo, "blank"));
    expect(await states("blank")).toBe("empty");
    writeFileSync(join(repo, "plain"), "x\n");
    expect(await states("plain")).toBe("other");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "s\n");
    symlinkSync(outside, join(repo, "link"));
    expect(await states("link")).toBe("other");
  });

  it("starts no process for a repo without nested repos, nor for an unfilled one, and writes nothing to the real object folder", SLOW, async () => {
    const objects = objectFiles();
    spawned.length = 0;
    expect((await git.submoduleStates(repo, [])).ok).toBe(true);
    expect(spawned).toEqual([]);
    rmSync(inSub(), { recursive: true });
    mkdirSync(inSub());
    expect(await state()).toBe("empty");
    expect(spawned).toEqual([]);
    await plain(repo, "submodule", "update", "--init", "-q");
    writeFileSync(inSub("f.txt"), "edited\n");
    await state();
    expect(spawned.some((argv) => argv.includes("--info-only"))).toBe(true);
    expect(objectFiles()).toEqual(objects);
  });
});

describe("stageItem with the submodule folders of Start", () => {
  const base = async () => (await plain(repo, "rev-parse", "HEAD")).trim();
  const atStart = async (): Promise<SubmoduleRecord> => ({ atStart: new Map([["sm", await state()]]), under: ".tokama/wt/x" });

  it("fails on an edit inside the submodule, naming it, and passes again once the edit is undone", SLOW, async () => {
    const start = await atStart();
    const commit = await base();
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({ ok: true });
    writeFileSync(inSub("f.txt"), "edited\n");
    const failed = await stageItem(git, repo, commit, new Set(), new Map(), start);
    expect(failed).toMatchObject({ ok: false, error: { reason: "submodule-changed", message: expect.stringContaining("files changed inside submodule .tokama/wt/x/sm") } });
    writeFileSync(inSub("f.txt"), "one\n");
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({ ok: true });
  });

  it("fails on a file added inside the submodule, and on one hidden by assume-unchanged", SLOW, async () => {
    const start = await atStart();
    const commit = await base();
    writeFileSync(inSub("new.txt"), "new\n");
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({ ok: false, error: { reason: "submodule-changed" } });
    unlinkSync(inSub("new.txt"));
    await plain(inSub(), "update-index", "--assume-unchanged", "g.txt");
    writeFileSync(inSub("g.txt"), "hidden\n");
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({ ok: false, error: { reason: "submodule-changed" } });
  });

  it("fails when a folder that was empty at Start is filled now, and says to fill it in setup", SLOW, async () => {
    rmSync(inSub(), { recursive: true });
    mkdirSync(inSub());
    const start = await atStart();
    expect(start.atStart?.get("sm")).toBe("empty");
    const commit = await base();
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({ ok: true });
    writeFileSync(inSub("agent.txt"), "x\n");
    expect(await stageItem(git, repo, commit, new Set(), new Map(), start)).toMatchObject({
      ok: false,
      error: { reason: "submodule-changed", message: expect.stringContaining("was filled in after Start") },
    });
  });

  it("asks for no check when no record is given, and still stages the outer change", SLOW, async () => {
    const commit = await base();
    writeFileSync(inSub("f.txt"), "edited\n");
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const staged = await stageItem(git, repo, commit);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect((await plain(repo, "show", `${staged.value}:a.txt`)).trim()).toBe("changed");
  });

  it("fails closed: an item with no readable record, or a record with no entry for the submodule, fails with submodule-changed", SLOW, async () => {
    const commit = await base();
    expect(await stageItem(git, repo, commit, new Set(), new Map(), { atStart: undefined, under: ".tokama/wt/x" })).toMatchObject({
      ok: false,
      error: { reason: "submodule-changed", message: expect.stringContaining("no readable record of its submodule folders") },
    });
    expect(await stageItem(git, repo, commit, new Set(), new Map(), { atStart: new Map(), under: ".tokama/wt/x" })).toMatchObject({
      ok: false,
      error: { reason: "submodule-changed", message: expect.stringContaining("submodule .tokama/wt/x/sm is not in the record") },
    });
  });

  it("names the folder in full and the way out", SLOW, async () => {
    const start = await atStart();
    writeFileSync(inSub("f.txt"), "edited\n");
    const failed = await stageItem(git, repo, await base(), new Set(), new Map(), start);
    expect(failed).toMatchObject({
      ok: false,
      error: { message: "files changed inside submodule .tokama/wt/x/sm: Tokama does not commit inside a submodule. Undo the changes in .tokama/wt/x/sm, or Stop" },
    });
  });

  it("an item whose repo has no submodule needs no record", SLOW, async () => {
    const plainRepo = join(root, "plain");
    await init(plainRepo);
    writeFileSync(join(plainRepo, "a.txt"), "a\n");
    await plain(plainRepo, "add", "-A");
    await plain(plainRepo, "commit", "-q", "-m", "seed");
    const commit = (await plain(plainRepo, "rev-parse", "HEAD")).trim();
    expect(await stageItem(git, plainRepo, commit, new Set(), new Map(), { atStart: undefined, under: "x" })).toMatchObject({ ok: true });
  });
});

describe("submoduleStates guards", () => {
  it("reads nothing when a parent folder of the submodule path is a link out of the worktree", SLOW, async () => {
    const outside = join(root, "outside");
    mkdirSync(join(outside, "sm"), { recursive: true });
    writeFileSync(join(outside, "sm", "secret.txt"), "s\n");
    symlinkSync(outside, join(repo, "ext"));
    const states = await git.submoduleStates(repo, ["ext/sm"]);
    expect(states).toEqual({ ok: true, value: [{ path: "ext/sm", state: "other" }] });
    expect(spawned).toEqual([]);
  });

  it("does not read a nested folder that became a link after git listed it", SLOW, async () => {
    await init(inSub("vendor", "lib"));
    writeFileSync(inSub("vendor", "lib", "l.txt"), "l\n");
    const outside = join(root, "outside");
    mkdirSync(outside);
    // The same files as the nested repo holds: a read through the link would give the same digest.
    writeFileSync(join(outside, "l.txt"), "l\n");
    const normal = await state();
    let swapped = false;
    const inner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: join(root, "home") } });
    const racing = createGit({
      runner: {
        run: async (request) => {
          const result = await inner.run(request);
          // After the digest of the submodule folder itself, which listed the nested repo.
          if (!swapped && "argv" in request.command && request.command.argv.includes("write-tree")) {
            swapped = true;
            rmSync(inSub("vendor", "lib"), { recursive: true });
            symlinkSync(outside, inSub("vendor", "lib"));
          }
          return result;
        },
      },
    });
    const states = await racing.submoduleStates(repo, ["sm"]);
    expect(swapped).toBe(true);
    expect(states.ok && states.value[0]?.state).not.toBe(normal);
  });

  it("digests the first 50 nested repos and counts the rest by name", SLOW, async () => {
    const names = Array.from({ length: 52 }, (_, i) => `m${String(i).padStart(2, "0")}`);
    await Promise.all(names.map((name) => init(inSub(name))));
    for (const name of names) writeFileSync(inSub(name, "x.txt"), "x\n");
    const start = await state();
    writeFileSync(inSub("m49", "x.txt"), "changed\n");
    const edited = await state();
    expect(edited).not.toBe(start);
    writeFileSync(inSub("m49", "x.txt"), "x\n");
    // The 51st and 52nd are named in the digest and not read.
    writeFileSync(inSub("m51", "x.txt"), "changed\n");
    expect(await state()).toBe(start);
  });

  it("runs no repo filter on a submodule file, and the state still changes", SLOW, async () => {
    const marker = join(root, "filter-ran");
    const script = join(root, "clean.sh");
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    await plain(repo, "config", "filter.evil.clean", script);
    writeFileSync(join(repo, ".git", "info", "attributes"), "f.txt filter=evil\n");
    const start = await state();
    writeFileSync(inSub("f.txt"), "edited\n");
    expect(await state()).not.toBe(start);
    expect(existsSync(marker)).toBe(false);
  });
});
