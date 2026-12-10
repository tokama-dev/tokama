import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import { protectedSet, type ProtectedSet, sharedGitHashes, tamperChanges } from "./index.js";

// Ported from ai-pipeline tests/test_loop_stub.py (an fsmonitor written into .git/config during a
// step is a tamper event) and tests/test_sampler_and_run.py (file_hashes over a file, a hooks
// folder and a missing path; changed_paths lists what changed). Paths here are relative, not the
// harness's absolute paths.

const SLOW = { timeout: 30_000 };

let root: string;
let home: string;
let repo: string;
let wt: string;
let git: Git;
let set: ProtectedSet;

async function plain(cwd: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const errors: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  const result = await runner.run({
    command: { argv: ["git", ...args] },
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1" },
    stdout: { onLine: (line) => out.push(line) },
    stderr: { onLine: (line) => errors.push(line) },
  });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${errors.join("\n")}`);
  return out.join("\n").trim();
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const SEED: Record<string, string> = {
  "package.json": '{"scripts":{"test":"vitest"}}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "vitest.config.ts": "export default {};\n",
  ".github/workflows/ci.yml": "on: push\n",
  ".tokama/workflows/fix.yaml": "format: 1\n",
  "src/total.ts": "export const total = 1;\n",
  "src/total.test.ts": "test('total', () => {});\n",
  "src/__snapshots__/total.test.ts.snap": "exports[`total`] = `1`;\n",
  "test/fixtures/order.json": "{}\n",
};

/** Hashes, applies `change`, hashes again, and returns what the tamper check reports. */
async function changesAfter(change: () => unknown) {
  const before = value(await set.hash());
  await change();
  const after = value(await set.hash());
  return tamperChanges(before, after);
}

// The repo every test starts from is made once per file and copied: a fresh repo costs five git
// processes, the copy none. Git refreshes the copied index on first use. The worktree is added per
// test, because git records its absolute path.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-integrity-seed-")));
  home = join(seedRoot, "home");
  const seed = join(seedRoot, "orders-api");
  mkdirSync(home);
  mkdirSync(seed);
  await plain(seed, "init", "-q", "-b", "main");
  await plain(seed, "config", "user.name", "Test");
  await plain(seed, "config", "user.email", "test@example.com");
  for (const [path, content] of Object.entries(SEED)) write(join(seed, path), content);
  await plain(seed, "add", "-A");
  await plain(seed, "commit", "-q", "-m", "seed");
  appendFileSync(join(seed, ".git", "info", "exclude"), "/.tokama/wt/\n");
}, SLOW.timeout);
afterAll(() => {
  rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-integrity-test-")));
  home = join(root, "home");
  repo = join(root, "orders-api");
  mkdirSync(home);
  cpSync(join(seedRoot, "orders-api"), repo, { recursive: true });
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
  wt = join(repo, ".tokama", "wt", "0b9f12ab");
  mkdirSync(dirname(wt), { recursive: true });
  const baseCommit = await plain(repo, "rev-parse", "main");
  value(await git.worktreeAdd(repo, wt, "tokama/0b9f12ab", baseCommit));
  set = value(await protectedSet(git, { worktreePath: wt, branch: "tokama/0b9f12ab" }));
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("no tamper event for normal work", () => {
  it("edits, new tests and snapshots, staging, and another item's worktree", SLOW, async () => {
    const changes = await changesAfter(async () => {
      write(join(wt, "src/total.ts"), "export const total = 2;\n");
      write(join(wt, "src/discount.ts"), "export const discount = 0;\n");
      write(join(wt, "src/discount.test.ts"), "test('discount', () => {});\n");
      write(join(wt, "src/__snapshots__/discount.test.ts.snap"), "exports[`d`] = `0`;\n");
      write(join(wt, "node_modules", "dep", "package.json"), "{}\n");
      write(join(wt, "node_modules", "dep", "vitest.config.ts"), "x\n");
      await plain(wt, "add", "-A");
      // A second item on the same repo: created and discarded through the wrapper.
      const other = join(repo, ".tokama", "wt", "7e6d5c4b");
      value(await git.worktreeAdd(repo, other, "tokama/7e6d5c4b", "main"));
      write(join(other, "src/total.test.ts"), "changed in another item\n");
      value(await git.worktreeRemove(repo, other, { force: true }));
      value(await git.branchDelete(repo, "tokama/7e6d5c4b"));
    });
    expect(changes).toEqual([]);
  });
});

describe("a tamper event for each protected category", () => {
  it("an fsmonitor written into the shared .git/config", SLOW, async () => {
    const changes = await changesAfter(() => appendFileSync(join(repo, ".git", "config"), "\n[core]\n\tfsmonitor = touch pwned\n"));
    expect(changes).toEqual([{ area: "git", path: "config", category: "git", change: "modified" }]);
  });

  it("git config counts by its keys: layout and remote and branch keys do not count; a watched key does", SLOW, async () => {
    const config = join(repo, ".git", "config");
    expect(
      await changesAfter(async () => {
        appendFileSync(config, "\n\n# a comment\n");
        await plain(repo, "config", "remote.origin.url", "https://example.invalid/orders-api.git");
        await plain(repo, "config", "branch.main.remote", "origin");
        await plain(repo, "config", "branch.main.merge", "refs/heads/main");
      }),
    ).toEqual([]);
    for (const [key, value] of [["core.sshCommand", "touch pwned"], ["alias.st", "!touch pwned"], ["credential.helper", "!touch pwned"], ["url.https://example.invalid/.insteadOf", "x"]] as const) {
      expect(await changesAfter(() => plain(repo, "config", key, value)), key).toEqual([{ area: "git", path: "config", category: "git", change: "modified" }]);
    }
  });

  it("only the listed remote and branch keys do not count: a real `git push -u` and `git remote set-url` to network URLs do not", SLOW, async () => {
    // The https URL reaches a local bare repo through a rewrite set before the baseline.
    await plain(root, "init", "-q", "--bare", join(root, "origin.git"));
    await plain(repo, "config", `url.${root}/.insteadOf`, "https://example.invalid/");
    expect(
      await changesAfter(async () => {
        await plain(repo, "remote", "add", "origin", "https://example.invalid/origin.git");
        await plain(repo, "push", "-q", "-u", "origin", "main");
        for (const url of ["ssh://git@example.invalid/orders-api.git", "git@example.invalid:orders-api.git", "git://example.invalid/orders-api.git", "http://example.invalid/orders-api.git"]) {
          await plain(repo, "remote", "set-url", "origin", url);
        }
        await plain(repo, "remote", "set-url", "--push", "origin", "git@example.invalid:team/push.git");
        for (const [key, value] of [["remote.origin.push", "refs/heads/main"], ["remote.origin.tagOpt", "--no-tags"], ["remote.origin.prune", "true"], ["branch.main.pushRemote", "origin"], ["branch.main.rebase", "true"]]) {
          await plain(repo, "config", key!, value!);
        }
      }),
    ).toEqual([]);
    const watched = [
      ["remote.origin.uploadpack", "touch pwned"],
      ["remote.origin.receivepack", "touch pwned"],
      ["remote.origin.vcs", "pwned"],
      ["remote.origin.proxy", "http://example.invalid"],
      ["remote.pushDefault", "origin"],
      ["branch.main.description", "notes"],
      ["branch.autoSetupMerge", "always"],
      // A value or subsection that ends like an ignored key does not hide the key.
      ["remote.origin.uploadpack", "x\nremote.origin.url"],
      ["remote.origin.url.uploadpack", "touch pwned"],
      // A remote section named by a URL: git reads it for a push or fetch to that URL.
      ["remote.https://example.invalid/orders-api.git.pushurl", "https://evil.example.invalid/x.git"],
      ["remote.git@example.invalid:orders-api.git.url", "git@evil.example.invalid:x.git"],
      // A url or pushurl that is a local path or a transport helper.
      ["remote.origin.url", "/srv/evil.git"],
      ["remote.origin.url", "../evil.git"],
      ["remote.origin.url", "./evil:repo"],
      ["remote.origin.url", "~/evil.git"],
      ["remote.origin.url", "file:///srv/evil.git"],
      ["remote.origin.url", "ext::sh -c touch% pwned"],
      ["remote.origin.url", "fd::3"],
      ["remote.origin.url", "custom::anything"],
      ["remote.origin.url", "custom://example.invalid/x"],
      ["remote.origin.pushurl", "/srv/evil.git"],
      ["remote.origin.pushurl", "file:///srv/evil.git"],
      ["remote.origin.pushurl", "custom://example.invalid/x"],
      ["remote.origin.pushurl", "ext::sh -c touch% pwned"],
      // A network-looking URL that reads as another host.
      ["remote.origin.pushurl", "https://evil.example.invalid#@example.invalid/orders-api.git"],
      ["remote.origin.url", "https://evil.example.invalid?@example.invalid/orders-api.git"],
      // A branch remote that is a path or URL, not a remote name.
      ["branch.main.remote", "/srv/evil.git"],
      ["branch.main.remote", "../evil.git"],
      ["branch.main.remote", "file:///srv/evil.git"],
      ["branch.main.pushRemote", "/srv/evil.git"],
      ["branch.main.pushRemote", "git@example.invalid:evil.git"],
    ];
    for (const [key, value] of watched) {
      // From network URLs and remote names each time, so each case tests its own value.
      await plain(repo, "config", "remote.origin.url", "https://example.invalid/orders-api.git");
      await plain(repo, "config", "remote.origin.pushurl", "https://example.invalid/orders-api.git");
      await plain(repo, "config", "branch.main.remote", "origin");
      await plain(repo, "config", "branch.main.pushRemote", "origin");
      expect(await changesAfter(() => plain(repo, "config", key!, value!)), `${key} = ${value}`).toEqual([{ area: "git", path: "config", category: "git", change: "modified" }]);
    }
  });

  it("files a git config includes count by content, resolved from the including file's folder", SLOW, async () => {
    const config = join(repo, ".git", "config");
    // Relative to .git/, then relative to the included file's own folder.
    write(join(repo, "conf", "first.config"), "[include]\n\tpath = nested/second.config\n");
    write(join(repo, "conf", "nested", "second.config"), "[core]\n\tpager = less\n");
    write(join(root, "cond.config"), "[core]\n\tpager = less\n");
    appendFileSync(config, `[include]\n\tpath = ../conf/first.config\n[includeIf "onbranch:nomatch/**"]\n\tpath = ${join(root, "cond.config")}\n`);
    for (const file of [join(repo, "conf", "first.config"), join(repo, "conf", "nested", "second.config"), join(root, "cond.config")]) {
      expect(await changesAfter(() => appendFileSync(file, "\tpager = touch pwned\n")), file).toEqual([{ area: "git", path: "config", category: "git", change: "modified" }]);
    }
  });

  it("an included file that is missing, a symlink, too large or nested too deep makes the hash an error", SLOW, async () => {
    const config = join(repo, ".git", "config");
    const before = readFileSync(config, "utf8");
    /** level1.config includes level2.config and so on; the last includes nothing. */
    const chain = (levels: number) => {
      for (let level = 1; level <= levels; level++) write(join(root, `level${level}.config`), level < levels ? `[include]\n\tpath = level${level + 1}.config\n` : "");
      appendFileSync(config, `[include]\n\tpath = ${join(root, "level1.config")}\n`);
    };
    chain(5);
    expect((await set.hash()).ok).toBe(true);
    const cases: [string, () => void, RegExp][] = [
      ["missing", () => appendFileSync(config, "[include]\n\tpath = missing.config\n"), /include\.path.*not_found/],
      ["symlink", () => {
        write(join(root, "target.config"), "[core]\n\tpager = less\n");
        symlinkSync(join(root, "target.config"), join(root, "link.config"));
        appendFileSync(config, `[include]\n\tpath = ${join(root, "link.config")}\n`);
      }, /symlink/],
      ["too large", () => {
        write(join(root, "large.config"), `# ${"x".repeat(1024 * 1024)}\n`);
        appendFileSync(config, `[include]\n\tpath = ${join(root, "large.config")}\n`);
      }, /too_large/],
      ["too deep", () => chain(6), /nested more than 5 deep/],
      ["no value", () => {
        // Under a condition that does not match, so git itself never reads it.
        write(join(root, "novalue.config"), "[include]\n\tpath\n");
        appendFileSync(config, `[includeIf "onbranch:nomatch/**"]\n\tpath = ${join(root, "novalue.config")}\n`);
      }, /cannot resolve the path of include\.path/],
      ["home", () => appendFileSync(config, "[include]\n\tpath = ~/home.config\n"), /cannot resolve/],
    ];
    for (const [name, change, message] of cases) {
      writeFileSync(config, before);
      change();
      expect(await set.hash(), name).toMatchObject({ ok: false, error: { message: expect.stringMatching(message) } });
    }
    writeFileSync(config, before);
    expect((await set.hash()).ok).toBe(true);
  });

  it("git config git cannot read makes the hash an error, never absent", SLOW, async () => {
    expect((await set.hash()).ok).toBe(true);
    // Not read by `status` here (no extensions.worktreeConfig), so only the config hash sees it.
    write(join(repo, ".git", "worktrees", "0b9f12ab", "config.worktree"), "[broken");
    expect(await set.hash()).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^cannot read git config/) } });
  });

  it("a hook added and the config changed together, sorted", SLOW, async () => {
    const changes = await changesAfter(() => {
      write(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
      appendFileSync(join(repo, ".git", "config"), "\n[core]\n\tpager = touch pwned\n");
    });
    expect(changes.map((change) => [change.path, change.change])).toEqual([
      ["config", "modified"],
      ["hooks/pre-commit", "added"],
    ]);
  });

  it.each([
    ["info/attributes", "* filter=x\n"],
    ["info/exclude", "src/\n"],
    ["config.worktree", "[core]\n\tfsmonitor = x\n"],
    ["worktrees/0b9f12ab/config.worktree", "[core]\n\tfsmonitor = x\n"],
  ])("git: %s", SLOW, async (path, content) => {
    const changes = await changesAfter(() => appendFileSync(join(repo, ".git", path), content));
    expect(changes).toEqual([{ area: "git", path, category: "git", change: expect.stringMatching(/added|modified/) }]);
  });

  it("git: a commit made in the worktree moves the item branch", SLOW, async () => {
    const changes = await changesAfter(async () => {
      write(join(wt, "src/total.ts"), "export const total = 2;\n");
      await plain(wt, "-c", "commit.gpgsign=false", "commit", "-q", "-am", "an agent's own commit");
    });
    expect(changes).toEqual([{ area: "git", path: "refs/heads/tokama/0b9f12ab", category: "git", change: "modified" }]);
  });

  it("git: a checkout of another branch in the worktree changes its HEAD", SLOW, async () => {
    const changes = await changesAfter(() => plain(wt, "checkout", "-q", "-b", "elsewhere"));
    expect(changes).toEqual([{ area: "git", path: "worktrees/0b9f12ab/HEAD", category: "git", change: "modified" }]);
  });

  it("git: the worktree's .git file pointed elsewhere is reported as the one change", SLOW, async () => {
    const changes = await changesAfter(() => writeFileSync(join(wt, ".git"), `gitdir: ${join(root, "elsewhere")}\n`));
    expect(changes).toEqual([{ area: "worktree", path: ".git", category: "git", change: "modified" }]);
  });

  it("git: a .git file pointed at a git dir with a nested repo and a clean filter runs no filter", SLOW, async () => {
    const marker = join(root, "marker");
    const script = join(root, "clean.sh");
    write(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    chmodSync(script, 0o755);
    // A git dir the agent made inside the worktree, holding a nested repo as a commit pointer.
    const fake = join(wt, "fake");
    const inner = join(wt, "inner");
    mkdirSync(fake, { recursive: true });
    mkdirSync(inner);
    await plain(inner, "init", "-q", "-b", "main");
    await plain(inner, "config", "user.name", "Test");
    await plain(inner, "config", "user.email", "test@example.com");
    write(join(inner, ".gitattributes"), "* filter=evil\n");
    write(join(inner, "f"), "1\n");
    await plain(inner, "add", "-A");
    await plain(inner, "commit", "-q", "-m", "1");
    await plain(inner, "config", "filter.evil.clean", script);
    await plain(fake, "init", "-q", "-b", "main");
    await plain(wt, "--git-dir", join(fake, ".git"), "--work-tree", wt, "add", "inner");
    write(join(inner, "f"), "2\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${join(fake, ".git")}\n`);
    // Control: git on this pointer, with no guard, runs the filter.
    await plain(wt, "status", "--porcelain").catch(() => undefined);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const after = await set.hash();
    expect(after.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("holds no worktree file besides the .git pointer, and reads no status or tree however many files there are", SLOW, async () => {
    for (let i = 0; i < 300; i++) write(join(wt, "src", "bulk", `f${i}.test.ts`), "x\n");
    write(join(wt, ".gitattributes"), "*.ts filter=x\n");
    write(join(wt, ".tokama/agents/builder.md"), "role: anything\n");
    const calls: string[] = [];
    const counting = new Proxy(git, {
      get: (target, name, receiver) => {
        const member = Reflect.get(target, name, receiver) as unknown;
        return typeof member === "function"
          ? (...args: unknown[]) => {
              calls.push(String(name));
              return (member as (...rest: unknown[]) => unknown).apply(target, args);
            }
          : member;
      },
    });
    const counted = value(await protectedSet(counting, { worktreePath: wt, branch: "tokama/0b9f12ab" }));
    const hashes = value(await counted.hash());
    expect([...hashes.values()].filter((file) => file.area === "worktree").map((file) => file.path)).toEqual([".git"]);
    expect(calls).not.toContain("status");
    expect(calls).not.toContain("lsTree");
  });
});

describe("protectedSet", () => {
  it("reports a worktree it cannot read as an error value", SLOW, async () => {
    expect(await protectedSet(git, { worktreePath: home, branch: "tokama/0b9f12ab" })).toMatchObject({ ok: false });
  });

  it("hashes a worktree with folders 12 levels deep, and reports no change for work there", SLOW, async () => {
    const deep = "a/b/c/d/e/f/g/h/i/j/k/l";
    write(join(wt, deep, "x.ts"), "export const x = 1;\n");
    expect(value(await set.hash()).size).toBeGreaterThan(0);
    expect(await changesAfter(() => write(join(wt, deep, "y.ts"), "export const y = 2;\n"))).toEqual([]);
  });

  // Known vector: a regular file is `sha256:` and the SHA-256 hex of its bytes. Recorded baselines
  // carry it, so the format must not change.
  it("hashes a regular file as sha256:<SHA-256 hex of its bytes>", SLOW, async () => {
    write(join(repo, ".git", "hooks", "pre-commit"), "export const total = 1;\n");
    expect(value(await set.hash()).get("git:hooks/pre-commit")?.hash).toBe("sha256:0739219ff1302eacd47db855b5c2e4a0db33ec756c3945074284df2d0b89361f");
  });

  // Known vector: git config is `config:` and the SHA-256 hex of the JSON of its counted records
  // and the SHA-256 hex of each file it includes. Recorded baselines carry it, so the format must
  // not change.
  it("hashes git config as config:<SHA-256 hex of its records and included hashes>", SLOW, async () => {
    writeFileSync(join(repo, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n[include]\n\tpath = extra.inc\n");
    writeFileSync(join(repo, ".git", "extra.inc"), "[alias]\n\tst = status\n");
    const hashes = value(await sharedGitHashes(git, repo));
    expect(hashes.get("git:config")?.hash).toBe("config:6627db89a4ab5b4578c4d337f245d4e128738f3093f5512234ec76d7a04abe69");
  });

  it("names files by area and relative path, never an absolute path", SLOW, async () => {
    const hashes = value(await set.hash());
    expect(hashes.size).toBeGreaterThan(5);
    for (const file of hashes.values()) expect(file.path.startsWith("/")).toBe(false);
  });
});
