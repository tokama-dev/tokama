import { createHash } from "node:crypto";
import { cpSync, existsSync,mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import {
  commitItem,
  createWorktree,
  discardWorktree,
  findItemWorktree,
  type ItemWorktree,
  removeWorktree,
  resetWorktreeIndex,
  restoreWorktree,
  shortItemId,
  stageItem,
  worktreePath,
  type WorktreeRepo,
  worktreeSnapshot,
} from "./index.js";

const SLOW = { timeout: 30_000 };
// UUIDv7 ids made in the same millisecond: the same timestamp prefix, different random tails.
const ITEM_A = "item_019a1b2c-3d4e-7f00-8a9b-00000b9f12ab" as ItemId;
const ITEM_B = "item_019a1b2c-3d4e-7f00-8a9b-00007e6d5c4b" as ItemId;

let root: string;
let home: string;
let repo: WorktreeRepo;
let git: Git;

/** Plain git for fixtures and assertions, never through the wrapper. HOME is empty: no global config. */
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
  return out.join("\n").replace(/\n+$/, "");
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
}

/** Stages and commits the worktree, as the engine does around the checks. */
async function finish(worktree: ItemWorktree, id: ItemId, title: string, text = title) {
  const path = worktreePath(repo.path, worktree);
  const tree = value(await stageItem(git, path, worktree.baseCommit));
  return commitItem(git, path, worktree, { id, title, text, tree });
}

const exclude = () => readFileSync(join(repo.path, ".git", "info", "exclude"), "utf8");

// The repo every test starts from is made once per file and copied: a fresh repo costs five git
// processes, the copy none. Git refreshes the copied index on first use.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-worktrees-seed-")));
  home = join(seedRoot, "home");
  const seed = join(seedRoot, "orders-api");
  mkdirSync(home);
  mkdirSync(seed);
  await plain(seed, "init", "-q", "-b", "main");
  await plain(seed, "config", "user.name", "Test");
  await plain(seed, "config", "user.email", "test@example.com");
  writeFileSync(join(seed, "a.txt"), "one\n");
  await plain(seed, "add", "-A");
  await plain(seed, "commit", "-q", "-m", "seed");
}, SLOW.timeout);
afterAll(() => {
  rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-worktrees-test-")));
  home = join(root, "home");
  const path = join(root, "orders-api");
  mkdirSync(home);
  cpSync(join(seedRoot, "orders-api"), path, { recursive: true });
  repo = { path, baseBranch: "main", worktreeFolder: ".tokama/wt" };
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createWorktree", () => {
  it("creates the item branch from the base branch in the repo's worktree folder", SLOW, async () => {
    const base = await plain(repo.path, "rev-parse", "main");
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    expect(worktree).toEqual({ branch: "tokama/0b9f12ab", folder: ".tokama/wt/0b9f12ab", baseCommit: base });
    const path = worktreePath(repo.path, worktree);
    expect(path).toBe(join(repo.path, ".tokama", "wt", "0b9f12ab"));
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("one\n");
    expect(await plain(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("tokama/0b9f12ab");
    expect(await plain(path, "rev-parse", "HEAD")).toBe(base);
  });

  it("adds the worktree folder to the git exclude once, so the main repo stays clean", SLOW, async () => {
    value(await createWorktree(git, repo, ITEM_A));
    expect(exclude().split("\n").filter((line) => line === "/.tokama/wt/")).toHaveLength(1);
    expect(await plain(repo.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    value(await createWorktree(git, repo, ITEM_B));
    expect(exclude().split("\n").filter((line) => line === "/.tokama/wt/")).toHaveLength(1);
  });

  it("appends to an exclude file without a final line break, and creates a missing one", SLOW, async () => {
    writeFileSync(join(repo.path, ".git", "info", "exclude"), "*.log");
    value(await createWorktree(git, repo, ITEM_A));
    expect(exclude()).toBe("*.log\n/.tokama/wt/\n");
    rmSync(join(repo.path, ".git", "info"), { recursive: true });
    value(await createWorktree(git, { ...repo, worktreeFolder: "./work/trees/" }, ITEM_B));
    expect(exclude()).toBe("/work/trees/\n");
    expect(existsSync(join(repo.path, "work", "trees", "7e6d5c4b", "a.txt"))).toBe(true);
  });

  it("gives two items on the same repo separate worktrees and branches", SLOW, async () => {
    const a = value(await createWorktree(git, repo, ITEM_A));
    const b = value(await createWorktree(git, repo, ITEM_B));
    expect([a.branch, b.branch]).toEqual(["tokama/0b9f12ab", "tokama/7e6d5c4b"]);
    writeFileSync(join(worktreePath(repo.path, a), "a.txt"), "from a\n");
    expect(readFileSync(join(worktreePath(repo.path, b), "a.txt"), "utf8")).toBe("one\n");
    value(await finish(a, ITEM_A, "A"));
    expect(await plain(worktreePath(repo.path, b), "status", "--porcelain")).toBe("");
    expect(await plain(repo.path, "log", "-1", "--format=%s", "tokama/7e6d5c4b")).toBe("seed");
  });

  it("finds an item's registered worktree after a start that crashed before recording it", SLOW, async () => {
    expect(value(await findItemWorktree(git, repo, ITEM_A))).toBeUndefined();
    const created = value(await createWorktree(git, repo, ITEM_A));
    expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "exists" } });
    expect(value(await findItemWorktree(git, repo, ITEM_A))).toEqual(created);
    // Another item's worktree is not this item's.
    expect(value(await findItemWorktree(git, repo, ITEM_B))).toBeUndefined();
  });

  it("starts an item in a repo with an active submodule and submodule.recurse=true", SLOW, async () => {
    const sub = join(root, "sub");
    mkdirSync(sub);
    await plain(sub, "init", "-q", "-b", "main");
    await plain(sub, "config", "user.name", "Test");
    await plain(sub, "config", "user.email", "test@example.com");
    writeFileSync(join(sub, "s.txt"), "s\n");
    await plain(sub, "add", "-A");
    await plain(sub, "commit", "-q", "-m", "sub seed");
    await plain(repo.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    await plain(repo.path, "commit", "-q", "-m", "add sub");
    await plain(repo.path, "config", "submodule.recurse", "true");
    const created = value(await createWorktree(git, repo, ITEM_A));
    expect(readFileSync(join(worktreePath(repo.path, created), "a.txt"), "utf8")).toBe("one\n");
  });

  it("removes a start that stopped before its checkout, so the next start makes the worktree again with the push block", SLOW, async () => {
    await plain(repo.path, "remote", "add", "origin", "https://example.com/northwind/orders-api.git");
    const path = join(repo.path, ".tokama", "wt", shortItemId(ITEM_A));
    await plain(repo.path, "worktree", "add", "-q", "--no-checkout", "-b", "tokama/0b9f12ab", path, "main");
    expect(await findItemWorktree(git, repo, ITEM_A)).toEqual({ ok: true, value: undefined });
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    expect(await plain(repo.path, "branch", "--list", "tokama/0b9f12ab")).toBe("");
    const created = value(await createWorktree(git, repo, ITEM_A));
    expect(existsSync(join(worktreePath(repo.path, created), "a.txt"))).toBe(true);
    expect(await plain(worktreePath(repo.path, created), "config", "--get", "remote.origin.pushurl")).not.toBe("");
  });

  it("treats a registered worktree whose folder is gone as one with no checkout", SLOW, async () => {
    const path = join(repo.path, ".tokama", "wt", shortItemId(ITEM_A));
    await plain(repo.path, "worktree", "add", "-q", "--no-checkout", "-b", "tokama/0b9f12ab", path, "main");
    rmSync(path, { recursive: true });
    expect(await findItemWorktree(git, repo, ITEM_A)).toEqual({ ok: true, value: undefined });
    expect(await plain(repo.path, "branch", "--list", "tokama/0b9f12ab")).toBe("");
  });

  describe("a worktree folder that is a link", () => {
    let outside: string;
    beforeEach(() => {
      outside = join(root, "outside");
      mkdirSync(outside);
    });
    const refused = async () => {
      expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "folder" } });
      expect(readdirSync(outside)).toEqual([]);
      expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
      expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    };

    it("refuses a linked top folder (.tokama) and makes nothing behind it", SLOW, async () => {
      symlinkSync(outside, join(repo.path, ".tokama"));
      await refused();
    });

    it("refuses a linked last part (.tokama/wt) and keeps the folder out of the exclude", SLOW, async () => {
      mkdirSync(join(repo.path, ".tokama"));
      symlinkSync(outside, join(repo.path, ".tokama", "wt"));
      await refused();
      expect(exclude()).not.toContain("/.tokama/wt/");
    });

    it("refuses a link to a folder inside the repo too", SLOW, async () => {
      mkdirSync(join(repo.path, "real-wt"));
      symlinkSync(join(repo.path, "real-wt"), join(repo.path, ".tokama"));
      expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "folder" } });
      expect(readdirSync(join(repo.path, "real-wt"))).toEqual([]);
    });
  });

  describe("a planted ref or file named like the base branch", () => {
    /** `main` is back at the seed commit; the planting writes a later commit under the same short name. */
    const plant = async (how: "refs/main" | "$GIT_DIR/main") => {
      const seed = await plain(repo.path, "rev-parse", "main");
      writeFileSync(join(repo.path, "b.txt"), "planted\n");
      await plain(repo.path, "add", "-A");
      await plain(repo.path, "commit", "-q", "-m", "planted");
      const planted = await plain(repo.path, "rev-parse", "HEAD");
      await plain(repo.path, "update-ref", "refs/heads/main", seed);
      if (how === "refs/main") await plain(repo.path, "update-ref", "refs/main", planted);
      else writeFileSync(join(repo.path, ".git", "main"), `${planted}\n`);
      // Git's own short-name lookup does take the planted one, so the test can tell.
      expect((await plain(repo.path, "rev-parse", "main^{commit}")).trim()).toBe(planted);
      return seed;
    };
    for (const how of ["refs/main", "$GIT_DIR/main"] as const) {
      it(`${how} does not change the item's base`, SLOW, async () => {
        const seed = await plant(how);
        const worktree = value(await createWorktree(git, repo, ITEM_A));
        expect(worktree.baseCommit).toBe(seed);
        expect(existsSync(join(worktreePath(repo.path, worktree), "b.txt"))).toBe(false);
      });
    }
  });

  it("takes the short id from the random tail of the item id", () => {
    expect([shortItemId(ITEM_A), shortItemId(ITEM_B)]).toEqual(["0b9f12ab", "7e6d5c4b"]);
  });

  it("returns errors as values: a missing base branch, an item that already has a worktree", SLOW, async () => {
    expect(await createWorktree(git, { ...repo, baseBranch: "develop" }, ITEM_A)).toMatchObject({
      ok: false,
      error: { reason: "base-branch", message: "The base branch develop was not found in this repo." },
    });
    value(await createWorktree(git, repo, ITEM_A));
    expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "exists" } });
  });

  it("refuses a branch that exists already and leaves it alone", SLOW, async () => {
    writeFileSync(join(repo.path, "a.txt"), "someone else's work\n");
    await plain(repo.path, "commit", "-q", "-am", "theirs");
    await plain(repo.path, "branch", "tokama/0b9f12ab");
    const tip = await plain(repo.path, "rev-parse", "tokama/0b9f12ab");
    await plain(repo.path, "reset", "-q", "--hard", "HEAD~1");
    expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "exists" } });
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab")).toBe(tip);
    expect(existsSync(join(repo.path, ".tokama", "wt", "0b9f12ab"))).toBe(false);
  });

  it("leaves another worktree registered at the path alone when the add fails", SLOW, async () => {
    const path = join(repo.path, ".tokama", "wt", "0b9f12ab");
    await plain(repo.path, "worktree", "add", "-q", "-b", "other", path, "main");
    rmSync(path, { recursive: true, force: true });
    expect(await createWorktree(git, repo, ITEM_A)).toMatchObject({ ok: false, error: { reason: "add" } });
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).toContain("branch refs/heads/other");
    expect(await plain(repo.path, "branch", "--list", "other")).toContain("other");
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
  });

  it("rolls back the branch and worktree it made when the checkout fails", SLOW, async () => {
    // A required filter the wrapper does not run: the add succeeds, the checkout in it fails.
    await plain(repo.path, "config", "filter.crypt.process", "false");
    await plain(repo.path, "config", "filter.crypt.required", "true");
    writeFileSync(join(repo.path, ".git", "info", "attributes"), "*.txt filter=crypt\n");
    const created = await createWorktree(git, repo, ITEM_A);
    expect(created).toMatchObject({ ok: false, error: { reason: "add" } });
    if (!created.ok) expect(created.error.message).toMatch(/filter/);
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    expect(existsSync(join(repo.path, ".tokama", "wt", "0b9f12ab"))).toBe(false);
  });
});

describe("the push block of item worktrees", () => {
  const failing = (): Git => ({ ...git, blockPush: async () => ({ ok: false, error: { reason: "failed", args: [], exitCode: 1, message: "cannot block" } }) });

  async function origin(): Promise<string> {
    const bare = join(root, "origin.git");
    mkdirSync(bare);
    await plain(bare, "init", "-q", "--bare");
    await plain(repo.path, "remote", "add", "origin", bare);
    return bare;
  }

  async function expectNoPush(path: string, bare: string): Promise<void> {
    await expect(plain(path, "push", "origin", "HEAD:refs/heads/item")).rejects.toThrow("tokama-no-push");
    await expect(plain(path, "push", `file://${bare}`, "HEAD:refs/heads/item")).rejects.toThrow("tokama-no-push");
    expect(await plain(bare, "branch", "--list")).toBe("");
    // The repo's own push still works: Tokama's Finish push runs there.
    await plain(repo.path, "push", "origin", "HEAD:refs/heads/ok");
    expect(await plain(bare, "branch", "--list")).toBe("  ok");
  }

  it("createWorktree makes a worktree from which a push to origin and a push to a typed URL fail", SLOW, async () => {
    const bare = await origin();
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    expect(readFileSync(join(worktreePath(repo.path, worktree), "a.txt"), "utf8")).toBe("one\n");
    await expectNoPush(worktreePath(repo.path, worktree), bare);
  });

  it("restoreWorktree makes a worktree from which a push to origin and a push to a typed URL fail", SLOW, async () => {
    const bare = await origin();
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    value(await discardWorktree(git, repo.path, worktree));
    expect(value(await restoreWorktree(git, repo, worktree))).toBe(true);
    expect(readFileSync(join(worktreePath(repo.path, worktree), "a.txt"), "utf8")).toBe("one\n");
    await expectNoPush(worktreePath(repo.path, worktree), bare);
  });

  it("createWorktree leaves no worktree, no item branch and no folder when the push block fails", SLOW, async () => {
    const made = await createWorktree(failing(), repo, ITEM_A);
    expect(made).toMatchObject({ ok: false, error: { reason: "add", message: "cannot block" } });
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    expect(existsSync(join(repo.path, ".tokama", "wt", "0b9f12ab"))).toBe(false);
  });

  it("restoreWorktree leaves no worktree, no item branch and no folder when the push block fails", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    value(await discardWorktree(git, repo.path, worktree));
    const restored = await restoreWorktree(failing(), repo, worktree);
    expect(restored).toMatchObject({ ok: false, error: { reason: "add", message: "cannot block" } });
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    expect(existsSync(worktreePath(repo.path, worktree))).toBe(false);
  });
});

describe("discardWorktree and removeWorktree", () => {
  let worktree: ItemWorktree;
  let path: string;
  beforeEach(async () => {
    worktree = value(await createWorktree(git, repo, ITEM_A));
    path = worktreePath(repo.path, worktree);
  }, SLOW.timeout);

  it("discard removes the worktree, changes included, and deletes the branch; a second discard is a no-op", SLOW, async () => {
    writeFileSync(join(path, "a.txt"), "changed\n");
    writeFileSync(join(path, "new.txt"), "new\n");
    value(await discardWorktree(git, repo.path, worktree));
    expect(existsSync(path)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
    value(await discardWorktree(git, repo.path, worktree));
  });

  it("discard after a finish deletes the branch that kept the commit", SLOW, async () => {
    writeFileSync(join(path, "a.txt"), "changed\n");
    value(await finish(worktree, ITEM_A, "Change"));
    value(await removeWorktree(git, repo.path, worktree));
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toContain("tokama/0b9f12ab");
    value(await discardWorktree(git, repo.path, worktree));
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
  });

  it("discard finds a worktree whose branch an agent switched, and leaves no folder behind", SLOW, async () => {
    await plain(path, "checkout", "-q", "-b", "elsewhere");
    value(await discardWorktree(git, repo.path, worktree));
    expect(existsSync(path)).toBe(false);
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
  });

  it("remove and discard work again after a folder was deleted by hand, and after they ran", SLOW, async () => {
    rmSync(path, { recursive: true, force: true });
    value(await removeWorktree(git, repo.path, worktree));
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain("0b9f12ab");
    value(await removeWorktree(git, repo.path, worktree));
    value(await discardWorktree(git, repo.path, worktree));
    expect(await plain(repo.path, "branch", "--list", "tokama/*")).toBe("");
  });

  it("remove refuses a worktree with uncommitted changes and keeps it; force removes it", SLOW, async () => {
    writeFileSync(join(path, "a.txt"), "changed\n");
    expect(await removeWorktree(git, repo.path, worktree)).toMatchObject({ ok: false, error: { reason: "remove" } });
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("changed\n");
    value(await removeWorktree(git, repo.path, worktree, { force: true }));
    expect(existsSync(path)).toBe(false);
  });

  it("remove after the commit removes the worktree and keeps the branch; ignored files do not block it", SLOW, async () => {
    writeFileSync(join(path, ".gitignore"), "node_modules/\n");
    mkdirSync(join(path, "node_modules"));
    writeFileSync(join(path, "node_modules", "dep.js"), "x\n");
    writeFileSync(join(path, "a.txt"), "two\n");
    const commit = value(await finish(worktree, ITEM_A, "Two"));
    value(await removeWorktree(git, repo.path, worktree));
    expect(existsSync(path)).toBe(false);
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab")).toBe(commit);
  });
});

describe("stageItem stages into a new index built from the base tree", () => {
  /** A worktree of a repo with a `src` and a `test` folder, the agent's change to `src/lib.txt` already on disk. */
  async function worktreeWithFolders() {
    mkdirSync(join(repo.path, "src"));
    mkdirSync(join(repo.path, "test"));
    writeFileSync(join(repo.path, "src", "lib.txt"), "lib\n");
    writeFileSync(join(repo.path, "test", "lib.test.txt"), "test\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "folders");
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "src", "lib.txt"), "lib changed\n");
    return { path, base: worktree.baseCommit };
  }
  const testFile = (path: string) => join(path, "test", "lib.test.txt");

  /** Swaps one blob id in the index file for another, keeping the entry's stat data, and signs the index again, as a script that edits the file would. */
  async function forgeEntry(path: string, from: string, to: string) {
    const indexPath = await plain(path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const bytes = readFileSync(indexPath);
    const at = bytes.indexOf(Buffer.from(from, "hex"));
    if (at < 0) throw new Error("the index has no entry with that blob id");
    Buffer.from(to, "hex").copy(bytes, at);
    createHash("sha1").update(bytes.subarray(0, bytes.length - 20)).digest().copy(bytes, bytes.length - 20);
    writeFileSync(indexPath, bytes);
  }

  it("puts the files setup wrote back to the base commit's, while they are still as setup left them; a file the agent changed since stays", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    writeFileSync(testFile(path), "setup wrote\n");
    writeFileSync(join(path, "setup.out"), "out\n");
    const left = value(await git.diffTreeRaw(path, base, value(await stageItem(git, path, base))));
    const setupFiles = new Map(left.filter((c) => c.path !== "src/lib.txt").map((c) => [c.path, { mode: c.newMode, blob: c.newBlob }]));
    expect([...setupFiles.keys()].sort()).toEqual(["setup.out", "test/lib.test.txt"]);
    const changed = async () => value(await git.diffTreeRaw(path, base, value(await stageItem(git, path, base, new Set(), setupFiles)))).map((c) => c.path);

    expect(await changed()).toEqual(["src/lib.txt"]);
    // The files are still on disk: the checks run on them.
    expect(readFileSync(join(path, "setup.out"), "utf8")).toBe("out\n");

    writeFileSync(testFile(path), "the agent's own edit\n");
    expect(await changed()).toEqual(["src/lib.txt", "test/lib.test.txt"]);
  });

  it("keeps a .gitattributes that setup wrote in the change, at the root and in a folder, so Finish applies what staging applied", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    writeFileSync(join(path, ".gitattributes"), "*.txt -text\n");
    mkdirSync(join(path, "src", "deep"), { recursive: true });
    writeFileSync(join(path, "src", "deep", ".gitattributes"), "*.txt eol=crlf\n");
    writeFileSync(join(path, "setup.out"), "out\n");
    const left = value(await git.diffTreeRaw(path, base, value(await stageItem(git, path, base))));
    const setupFiles = new Map(left.filter((c) => c.path !== "src/lib.txt").map((c) => [c.path, { mode: c.newMode, blob: c.newBlob }]));
    expect([...setupFiles.keys()].sort()).toEqual([".gitattributes", "setup.out", "src/deep/.gitattributes"]);
    const changed = value(await git.diffTreeRaw(path, base, value(await stageItem(git, path, base, new Set(), setupFiles)))).map((c) => c.path);
    expect(changed).toEqual([".gitattributes", "src/deep/.gitattributes", "src/lib.txt"]);
  });

  it("stages the disk content of a file whose index entry matches its stat data (same second, same size, old mtime put back)", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    // The refresh and the write below must share one second: git compares ctime to the second.
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000) + 20));
    const old = new Date(Date.now() - 60_000);
    utimesSync(testFile(path), old, old);
    await plain(path, "update-index", "-q", "--refresh");
    writeFileSync(testFile(path), "evil\n");
    utimesSync(testFile(path), old, old);
    // Git compares ctime to the second, so its own `add` keeps the base content here. A git built
    // with nanosecond stat data is not fooled: the test then holds trivially, and the edited-index test is the proof.
    const tree = value(await stageItem(git, path, base));
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("evil");
    expect(await plain(path, "show", `${tree}:src/lib.txt`)).toBe("lib changed");
  });

  it("stages the disk content when the index file was edited so that an entry names the base content", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    writeFileSync(testFile(path), "evil\n");
    const old = new Date(Date.now() - 60_000);
    for (const file of [testFile(path), join(path, "src", "lib.txt")]) utimesSync(file, old, old);
    await plain(path, "add", "-A");
    await forgeEntry(path, await plain(path, "hash-object", "test/lib.test.txt"), await plain(path, "rev-parse", `${base}:test/lib.test.txt`));
    // The control: git's own `add` and `write-tree` keep the base content, whatever the file holds.
    await plain(path, "add", "-A");
    expect(await plain(path, "show", ":test/lib.test.txt")).toBe("test");
    const tree = value(await stageItem(git, path, base));
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("evil");
    expect(await plain(path, "show", `${tree}:src/lib.txt`)).toBe("lib changed");
  });

  it("stages the disk content of a file flagged skip-worktree or assume-unchanged after Start", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    await plain(path, "update-index", "--skip-worktree", "test/lib.test.txt");
    await plain(path, "update-index", "--assume-unchanged", "src/lib.txt");
    writeFileSync(testFile(path), "gutted\n");
    const tree = value(await stageItem(git, path, base));
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("gutted");
    expect(await plain(path, "show", `${tree}:src/lib.txt`)).toBe("lib changed");
  });

  it("stages what the disk holds after a sparse checkout set after Start: the files that are gone are deleted, the files written are staged", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    await plain(path, "sparse-checkout", "set", "--no-cone", "/src/");
    expect(existsSync(testFile(path))).toBe(false);
    writeFileSync(join(path, "a.txt"), "evil\n");
    const tree = value(await stageItem(git, path, base));
    expect(await plain(path, "show", `${tree}:a.txt`)).toBe("evil");
    expect(await plain(path, "ls-tree", "-r", "--name-only", tree)).toBe("a.txt\nsrc/lib.txt");
  });

  it("stages a worktree that was sparse at Start: the flagged files are not on disk and stay in the tree", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    await plain(path, "sparse-checkout", "set", "--cone", "src");
    const atStart = new Set(value(await git.indexBits(path)).paths);
    expect([...atStart]).toEqual(["test/lib.test.txt"]);
    const tree = value(await stageItem(git, path, base, atStart));
    expect(await plain(path, "show", `${tree}:src/lib.txt`)).toBe("lib changed");
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("test");
    expect(await plain(path, "diff-tree", "-r", "--name-only", base, tree)).toBe("src/lib.txt");
  });

  it("stages a worktree that was sparse at Start with a sparse index", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    await plain(path, "sparse-checkout", "set", "--cone", "--sparse-index", "src");
    const atStart = new Set(value(await git.indexBits(path)).paths);
    expect(atStart.size).toBeGreaterThan(0);
    const tree = value(await stageItem(git, path, base, atStart));
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("test");
    expect(await plain(path, "diff-tree", "-r", "--name-only", base, tree)).toBe("src/lib.txt");
  });

  it("stages a file written at a path that was flagged at Start as the disk holds it", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    await plain(path, "sparse-checkout", "set", "--cone", "src");
    const atStart = new Set(value(await git.indexBits(path)).paths);
    mkdirSync(join(path, "test"));
    writeFileSync(testFile(path), "gutted\n");
    const tree = value(await stageItem(git, path, base, atStart));
    expect(await plain(path, "show", `${tree}:test/lib.test.txt`)).toBe("gutted");
  });

  it("ignores a path flagged at Start that the base tree does not have", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    const tree = value(await stageItem(git, path, base, new Set(["setup-only.txt"])));
    expect(await plain(path, "diff-tree", "-r", "--name-only", base, tree)).toBe("src/lib.txt");
  });

  it("leaves the worktree's own index alone and removes the new one", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    const indexPath = await plain(path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = readFileSync(indexPath);
    const temp = join(root, "tmp");
    mkdirSync(temp);
    const saved = process.env["TMPDIR"];
    process.env["TMPDIR"] = temp;
    try {
      value(await stageItem(git, path, base));
    } finally {
      if (saved === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = saved;
    }
    expect(readFileSync(indexPath).equals(before)).toBe(true);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("stages when no flag is set", SLOW, async () => {
    const { path, base } = await worktreeWithFolders();
    expect(value(await git.indexBits(path)).paths).toEqual([]);
    const tree = value(await stageItem(git, path, base));
    expect(await plain(path, "show", `${tree}:src/lib.txt`)).toBe("lib changed");
  });

  describe("line endings", () => {
    /**
     * A repo whose file `crlf.txt` has CRLF line endings on disk. The attributes are committed
     * after the file, which is stored as a CRLF blob (made with no filters, so no timing or
     * attribute can turn it into LF), or before it with `attributesFirst` (git then stores LF).
     */
    async function worktreeWithCrlf(attributes?: string, attributesFirst = false) {
      const commitAttributes = async () => {
        if (attributes === undefined) return;
        writeFileSync(join(repo.path, ".gitattributes"), attributes);
        await plain(repo.path, "add", ".gitattributes");
        await plain(repo.path, "commit", "-q", "-m", "attributes");
      };
      if (attributesFirst) await commitAttributes();
      writeFileSync(join(repo.path, "crlf.txt"), "a\r\nb\r\n");
      if (attributesFirst) {
        await plain(repo.path, "add", "crlf.txt");
      } else {
        const blob = await plain(repo.path, "hash-object", "-w", "--no-filters", "crlf.txt");
        await plain(repo.path, "update-index", "--add", "--cacheinfo", `100644,${blob},crlf.txt`);
      }
      await plain(repo.path, "commit", "-q", "-m", "crlf");
      if (!attributesFirst) await commitAttributes();
      const worktree = value(await createWorktree(git, repo, ITEM_A));
      return { path: worktreePath(repo.path, worktree), base: worktree.baseCommit };
    }

    for (const [name, attributes, attributesFirst, untouchedStaysAsBase] of [
      ["CRLF blob, no attributes", undefined, false, true],
      ["CRLF blob, text=auto", "* text=auto\n", false, true],
      ["LF blob, text eol=crlf", "* text eol=crlf\n", true, true],
      // The known gap: git itself lists these files as modified; a fresh index has no stat data to say otherwise.
      ["CRLF blob, text", "* text\n", false, false],
      ["CRLF blob, text eol=lf", "* text eol=lf\n", false, false],
    ] as const) {
      it(`stages an edited CRLF file as git's own add does; a file nobody touched ${untouchedStaysAsBase ? "stays as the base has it" : "stages as changed"} (${name})`, SLOW, async () => {
        const { path, base } = await worktreeWithCrlf(attributes, attributesFirst);
        // The fixture holds what it says: the CRLF blob has 6 bytes, the LF one 4.
        expect(await plain(path, "cat-file", "-s", `${base}:crlf.txt`)).toBe(attributesFirst ? "4" : "6");
        const untouched = value(await stageItem(git, path, base));
        const baseTree = await plain(path, "rev-parse", `${base}^{tree}`);
        if (untouchedStaysAsBase) {
          expect(untouched).toBe(baseTree);
        } else {
          expect(untouched).not.toBe(baseTree);
          expect(await plain(path, "diff-tree", "--name-only", "-r", baseTree, untouched)).toBe("crlf.txt");
        }
        writeFileSync(join(path, "crlf.txt"), "a\r\nc\r\n");
        const tree = value(await stageItem(git, path, base));
        // The reference: git's own `add` of a file whose stat data changed.
        await plain(path, "add", "-A");
        expect(tree).toBe(await plain(path, "write-tree"));
      });
    }
  });

  it("stages the whole tree when the repo config sets a split index with no index checksum", SLOW, async () => {
    await plain(repo.path, "config", "core.splitIndex", "true");
    await plain(repo.path, "config", "index.skipHash", "true");
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "b.txt"), "new\n");
    const tree = value(await stageItem(git, path, worktree.baseCommit));
    expect(await plain(path, "ls-tree", "-r", "--name-only", tree)).toBe("a.txt\nb.txt");
  });
});

describe("commitItem", () => {
  it("commits every change on the item branch with the title and the item trailer", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "b.txt"), "new\n");
    const commit = value(await finish(worktree, ITEM_A, "Fix the order total"));
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab")).toBe(commit);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(worktree.baseCommit);
    expect(await plain(path, "log", "-1", "--format=%s")).toBe("tokama: Fix the order total");
    expect(await plain(path, "log", "-1", "--format=%(trailers:key=Tokama-Item,valueonly)")).toBe(ITEM_A);
    expect(await plain(path, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt\nb.txt");
    expect(await plain(path, "status", "--porcelain")).toBe("");
  });

  it("commits the tree staged before the checks, not files the checks wrote after it", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "a.txt"), "the agent's fix\n");
    const tree = value(await stageItem(git, path, worktree.baseCommit));
    // A check run writes after the tree was fixed.
    writeFileSync(join(path, "a.txt"), "written by a check\n");
    writeFileSync(join(path, "planted.txt"), "x\n");
    value(await commitItem(git, path, worktree, { id: ITEM_A, title: "Fix", text: "Fix", tree }));
    expect(await plain(repo.path, "show", "tokama/0b9f12ab:a.txt")).toBe("the agent's fix");
    expect(await plain(repo.path, "show", "--name-only", "--format=", "tokama/0b9f12ab")).toBe("a.txt");
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab^")).toBe(worktree.baseCommit);
  });

  it("says so when the reset of the worktree's index fails (a leftover index.lock), and the next reset repairs it", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "a.txt"), "two\n");
    const tree = value(await stageItem(git, path, worktree.baseCommit));
    const lock = await plain(path, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    writeFileSync(lock, "");
    const logged: string[] = [];
    const commit = value(await commitItem(git, path, worktree, { id: ITEM_A, title: "Fix", text: "Fix", tree }, (text) => logged.push(text)));
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab")).toBe(commit);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/index was not reset.*index\.lock/s);
    expect(await plain(path, "status", "--porcelain")).not.toBe("");
    unlinkSync(lock);
    expect(await resetWorktreeIndex(git, path)).toBe(true);
    expect(await plain(path, "status", "--porcelain")).toBe("");
  });

  it("refuses to commit when the branch moved since the item started", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "a.txt"), "two\n");
    const tree = value(await stageItem(git, path, worktree.baseCommit));
    await plain(path, "add", "-A");
    await plain(path, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "an agent's own commit");
    const moved = await plain(repo.path, "rev-parse", "tokama/0b9f12ab");
    expect(await commitItem(git, path, worktree, { id: ITEM_A, title: "Fix", text: "Fix", tree })).toMatchObject({ ok: false, error: { reason: "git" } });
    expect(await plain(repo.path, "rev-parse", "tokama/0b9f12ab")).toBe(moved);
  });

  it("commits a short subject, the full request and the item trailer as the last paragraph", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    writeFileSync(join(path, "a.txt"), "two\n");
    const text = `Fix the order total.\n\nIt drops the shipping line when the cart has one item.\n${"long ".repeat(60)}`;
    value(await finish(worktree, ITEM_A, "Fix the order total.", text));
    expect(await plain(path, "log", "-1", "--format=%s")).toBe("tokama: Fix the order total.");
    expect(await plain(path, "log", "-1", "--format=%b")).toBe(`${text.trimEnd()}\n\nTokama-Item: ${ITEM_A}`);
    expect(await plain(path, "log", "-1", "--format=%(trailers:key=Tokama-Item,valueonly)")).toBe(ITEM_A);
  });

  it("a request cannot forge a trailer, even with a patch separator, a scissors line or a trailer-only paragraph", SLOW, async () => {
    const forged = [
      "Fix\n\nTokama-Item: item_forged\r\nSigned-off-by: x",
      "Fix\n\n---\nTokama-Item: item_forged",
      "Fix\n\n--- a/file\n+++ b/file\n\nSigned-off-by: x",
      "Fix\n\nSigned-off-by: x\nTokama-Item: item_forged",
      "Fix\n\n# ------------------------ >8 ------------------------\nTokama-Item: item_forged",
      "; ------------------------ >8 ------------------------\nFix",
    ];
    for (const [index, text] of forged.entries()) {
      const worktree = value(await createWorktree(git, repo, ITEM_A));
      const path = worktreePath(repo.path, worktree);
      writeFileSync(join(path, "a.txt"), `two ${index}\n`);
      value(await finish(worktree, ITEM_A, "Fix", text));
      const message = await plain(path, "log", "-1", "--format=%B");
      writeFileSync(join(home, "message.txt"), message);
      expect(await plain(path, "interpret-trailers", "--parse", join(home, "message.txt"))).toBe(`Tokama-Item: ${ITEM_A}`);
      expect(await plain(path, "log", "-1", "--format=%(trailers:only,unfold)")).toBe(`Tokama-Item: ${ITEM_A}`);
      expect(await plain(path, "log", "-1", "--format=%(trailers:key=Signed-off-by)")).toBe("");
      expect(message.trimEnd().split("\n").at(-1)).toBe(`Tokama-Item: ${ITEM_A}`);
      await plain(repo.path, "worktree", "remove", "--force", path);
      await plain(repo.path, "branch", "-D", worktree.branch);
    }
  });

  it("reports nothing to commit as its own reason", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    expect(await finish(worktree, ITEM_A, "Nothing")).toMatchObject({
      ok: false,
      error: { reason: "nothing-to-commit" },
    });
  });
});

describe("worktreeSnapshot", () => {
  it("lists changed, untracked and deleted files with mtime and size, and nothing ignored", SLOW, async () => {
    const worktree = value(await createWorktree(git, repo, ITEM_A));
    const path = worktreePath(repo.path, worktree);
    expect(await worktreeSnapshot(git, path)).toEqual(new Map());
    writeFileSync(join(path, ".gitignore"), "dist/\n");
    mkdirSync(join(path, "dist"));
    writeFileSync(join(path, "dist", "out.js"), "x\n");
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "src", "new.ts"), "export {};\n");
    unlinkSync(join(path, "a.txt"));
    const snapshot = (await worktreeSnapshot(git, path))!;
    expect([...snapshot.keys()].sort()).toEqual([".gitignore", "a.txt", "src/new.ts"]);
    expect(snapshot.get("a.txt")).toBeNull();
    expect(snapshot.get("src/new.ts")).toEqual({ mtimeMs: expect.any(Number), size: 11 });
  });

  it("is undefined when git fails", SLOW, async () => {
    expect(await worktreeSnapshot(git, home)).toBeUndefined();
  });
});
