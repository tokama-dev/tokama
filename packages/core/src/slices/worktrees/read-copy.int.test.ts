import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import type { ItemId } from "../../kernel/schemas/index.js";
import { checkReadCopy, createReadCopy, createWorktree, pointsHome, readCopyPath, removeItemFolder, removeReadCopy, restoreReadCopy, worktreePath, type ReadCopy, type WorktreeRepo } from "./index.js";

const SLOW = { timeout: 30_000 };
const ITEM = "item_019a1b2c-3d4e-7f00-8a9b-00000b9f12ab" as ItemId;

let root: string;
let home: string;
let git: Git;
let orders: WorktreeRepo;
let payments: string;

async function plain(cwd: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const errors: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  const result = await runner.run({ command: { argv: ["git", ...args] }, cwd, env: { GIT_CONFIG_NOSYSTEM: "1" }, stdout: { onLine: (line) => out.push(line) }, stderr: { onLine: (line) => errors.push(line) } });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${errors.join("\n")}`);
  return out.join("\n").replace(/\n+$/, "");
}

async function repoWith(name: string, files: Record<string, string>, parent = root): Promise<string> {
  const path = join(parent, name);
  mkdirSync(path);
  await plain(path, "init", "-q", "-b", "main");
  await plain(path, "config", "user.name", "Test");
  await plain(path, "config", "user.email", "test@example.com");
  for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
  await plain(path, "add", "-A");
  await plain(path, "commit", "-q", "-m", "seed");
  return path;
}

const value = <T,>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
};

/** The item's folder, the copy of payments-api in it, and the commit it shows. */
async function setup(): Promise<{ folder: string; copy: ReadCopy }> {
  const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
  const folder = join(orders.path, ".tokama", "wt", "0b9f12ab");
  expect(worktreePath(orders.path, main)).toBe(join(folder, "orders-api"));
  const commit = await plain(payments, "rev-parse", "main");
  return { folder, copy: { repoPath: payments, path: readCopyPath(folder, "payments-api"), commit } };
}

// The two repos every test starts from are made once per file and copied: a fresh repo costs five
// git processes, the copy none. Git refreshes the copied index on first use.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-read-copy-seed-")));
  home = join(seedRoot, "home");
  mkdirSync(home);
  await repoWith("orders-api", { "a.txt": "one\n" }, seedRoot);
  await repoWith("payments-api", { "schema.sql": "name varchar(40)\n" }, seedRoot);
}, SLOW.timeout);
afterAll(() => {
  rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-read-copy-test-")));
  home = join(root, "home");
  mkdirSync(home);
  const path = join(root, "orders-api");
  payments = join(root, "payments-api");
  cpSync(join(seedRoot, "orders-api"), path, { recursive: true });
  cpSync(join(seedRoot, "payments-api"), payments, { recursive: true });
  orders = { path, baseBranch: "main", worktreeFolder: ".tokama/wt" };
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createWorktree with a subfolder", () => {
  it("puts the worktree inside the item's folder, so copies fit beside it", SLOW, async () => {
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    expect(main.folder).toBe(".tokama/wt/0b9f12ab/orders-api");
    expect(readFileSync(join(worktreePath(orders.path, main), "a.txt"), "utf8")).toBe("one\n");
    expect(await plain(orders.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });
});

describe("createReadCopy", () => {
  it("makes a detached copy at the commit, with the files of that commit only", SLOW, async () => {
    const { copy } = await setup();
    // Work the engineer has not committed is not in the copy, and a later commit is not either.
    writeFileSync(join(payments, "schema.sql"), "name varchar(255)\n");
    writeFileSync(join(payments, "dirty.txt"), "secret\n");
    value(await createReadCopy(git, copy, { fresh: true }));
    expect(readFileSync(join(copy.path, "schema.sql"), "utf8")).toBe("name varchar(40)\n");
    expect(existsSync(join(copy.path, "dirty.txt"))).toBe(false);
    expect(await plain(copy.path, "rev-parse", "HEAD")).toBe(copy.commit);
    expect(await plain(copy.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await plain(payments, "status", "--porcelain")).toBe(" M schema.sql\n?? dirty.txt");
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
  });

  it("gives the copy a push URL that cannot be pushed to, and leaves the repo's own push URL alone", SLOW, async () => {
    await plain(payments, "remote", "add", "origin", "https://example.com/payments-api.git");
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    expect(await plain(copy.path, "config", "--worktree", "--get", "remote.origin.pushurl")).not.toBe("");
    expect(await plain(payments, "remote", "get-url", "--push", "origin")).toBe("https://example.com/payments-api.git");
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
  });

  it("keeps an unchanged copy, makes a deleted one again, and refuses a changed one", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    value(await createReadCopy(git, copy, { fresh: false }));
    rmSync(copy.path, { recursive: true });
    expect(value(await checkReadCopy(git, copy))).toBe("missing");
    value(await createReadCopy(git, copy, { fresh: false }));
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
    writeFileSync(join(copy.path, "schema.sql"), "changed\n");
    const refused = await createReadCopy(git, copy, { fresh: false });
    expect(refused).toMatchObject({ ok: false, error: { reason: "folder" } });
    expect(readFileSync(join(copy.path, "schema.sql"), "utf8")).toBe("changed\n");
  });

  it("replaces a half-made copy when nothing was recorded yet", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    writeFileSync(join(copy.path, "schema.sql"), "half\n");
    value(await createReadCopy(git, copy, { fresh: true }));
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
  });

  it("refuses a commit the repo no longer has, and a folder that is not a repo id", SLOW, async () => {
    const { copy, folder } = await setup();
    expect(await createReadCopy(git, { ...copy, commit: "0".repeat(40) }, { fresh: true })).toMatchObject({ ok: false, error: { reason: "commit" } });
    expect(await createReadCopy(git, { ...copy, path: join(folder, ".claude") }, { fresh: true })).toMatchObject({ ok: false });
  });
});

describe("checkReadCopy", () => {
  it("sees a changed file, a new file, a deleted file, a moved HEAD and a new commit", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    const schema = join(copy.path, "schema.sql");
    writeFileSync(schema, "changed\n");
    expect(value(await checkReadCopy(git, copy))).toBe("changed");
    await plain(copy.path, "checkout", "-q", "--", "schema.sql");
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
    writeFileSync(join(copy.path, "new.txt"), "x\n");
    expect(value(await checkReadCopy(git, copy))).toBe("changed");
    rmSync(join(copy.path, "new.txt"));
    rmSync(schema);
    expect(value(await checkReadCopy(git, copy))).toBe("changed");
    await plain(copy.path, "checkout", "-q", "--", "schema.sql");
    await plain(copy.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "moved");
    expect(value(await checkReadCopy(git, copy))).toBe("changed");
  });

  it("leaves a file the repo ignores out, as the other checks of an item do", SLOW, async () => {
    const path = await repoWith("inventory-service", { ".gitignore": "cache/\n", "x.txt": "x\n" });
    const { folder } = await setup();
    const copy: ReadCopy = { repoPath: path, path: readCopyPath(folder, "inventory-service"), commit: await plain(path, "rev-parse", "main") };
    value(await createReadCopy(git, copy, { fresh: true }));
    mkdirSync(join(copy.path, "cache"));
    writeFileSync(join(copy.path, "cache", "a"), "x\n");
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
  });

  it("reads a folder that is not a directory as changed", SLOW, async () => {
    const { copy, folder } = await setup();
    symlinkSync(payments, join(folder, "payments-api"));
    expect(value(await checkReadCopy(git, copy))).toBe("changed");
  });
});

describe("restoreReadCopy", () => {
  it("puts back an edited, a deleted and a new file, lists them, and leaves an ignored file", SLOW, async () => {
    const path = await repoWith("inventory-service", { ".gitignore": "cache/\n", "x.txt": "x\n", "y.txt": "y\n" });
    const { folder } = await setup();
    const copy: ReadCopy = { repoPath: path, path: readCopyPath(folder, "inventory-service"), commit: await plain(path, "rev-parse", "main") };
    value(await createReadCopy(git, copy, { fresh: true }));
    expect(value(await restoreReadCopy(git, copy))).toEqual([]);
    writeFileSync(join(copy.path, "x.txt"), "changed\n");
    rmSync(join(copy.path, "y.txt"));
    writeFileSync(join(copy.path, "new.txt"), "n\n");
    mkdirSync(join(copy.path, "cache"));
    writeFileSync(join(copy.path, "cache", "a"), "kept\n");
    expect(value(await restoreReadCopy(git, copy)).sort()).toEqual(["new.txt", "x.txt", "y.txt"]);
    expect(value(await checkReadCopy(git, copy))).toBe("unchanged");
    expect(readFileSync(join(copy.path, "x.txt"), "utf8")).toBe("x\n");
    expect(readFileSync(join(copy.path, "y.txt"), "utf8")).toBe("y\n");
    expect(existsSync(join(copy.path, "new.txt"))).toBe(false);
    expect(readFileSync(join(copy.path, "cache", "a"), "utf8")).toBe("kept\n");
  });

  it("refuses a copy folder replaced by a link to the repo's own checkout, and leaves that checkout's work alone", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    writeFileSync(join(payments, "schema.sql"), "uncommitted\n");
    writeFileSync(join(payments, "notes.md"), "mine\n");
    rmSync(copy.path, { recursive: true });
    symlinkSync(payments, copy.path);
    expect(await restoreReadCopy(git, copy)).toMatchObject({ ok: false });
    expect(readFileSync(join(payments, "schema.sql"), "utf8")).toBe("uncommitted\n");
    expect(readFileSync(join(payments, "notes.md"), "utf8")).toBe("mine\n");
  });

  it("refuses a copy whose item folder was replaced by a link to a folder holding another worktree of the repo", SLOW, async () => {
    const { copy, folder } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    const other = join(root, "other");
    mkdirSync(other);
    await plain(payments, "worktree", "add", "-q", "--detach", join(other, "payments-api"), copy.commit);
    writeFileSync(join(other, "payments-api", "schema.sql"), "their work\n");
    writeFileSync(join(other, "payments-api", "notes.md"), "mine\n");
    rmSync(folder, { recursive: true, force: true });
    symlinkSync(other, folder);
    expect(await restoreReadCopy(git, copy)).toMatchObject({ ok: false });
    expect(readFileSync(join(other, "payments-api", "schema.sql"), "utf8")).toBe("their work\n");
    expect(readFileSync(join(other, "payments-api", "notes.md"), "utf8")).toBe("mine\n");
  });

  it("refuses a copy folder that is a plain folder holding another checkout's .git", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    writeFileSync(join(payments, "notes.md"), "mine\n");
    rmSync(copy.path, { recursive: true });
    mkdirSync(copy.path);
    writeFileSync(join(copy.path, ".git"), `gitdir: ${join(payments, ".git")}\n`);
    expect(await restoreReadCopy(git, copy)).toMatchObject({ ok: false });
    expect(readFileSync(join(payments, "notes.md"), "utf8")).toBe("mine\n");
  });

  it("refuses a copy whose HEAD moved, and changes nothing in it", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    writeFileSync(join(copy.path, "schema.sql"), "committed\n");
    await plain(copy.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-am", "moved");
    writeFileSync(join(copy.path, "more.txt"), "x\n");
    expect(await restoreReadCopy(git, copy)).toMatchObject({ ok: false });
    expect(readFileSync(join(copy.path, "schema.sql"), "utf8")).toBe("committed\n");
    expect(existsSync(join(copy.path, "more.txt"))).toBe(true);
  });
});

describe("removeReadCopy", () => {
  it("removes the copy and git's entry for it, and leaves the repo and its branches alone", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    writeFileSync(join(copy.path, "schema.sql"), "changed\n");
    value(await removeReadCopy(git, copy));
    expect(existsSync(copy.path)).toBe(false);
    expect(await plain(payments, "worktree", "list", "--porcelain")).not.toContain("payments-api/.tokama");
    expect(await plain(payments, "branch", "--list")).toContain("main");
    expect(readFileSync(join(payments, "schema.sql"), "utf8")).toBe("name varchar(40)\n");
    // Again, with nothing there: done.
    value(await removeReadCopy(git, copy));
  });

  it("removes the entry of a copy whose folder was deleted", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    rmSync(copy.path, { recursive: true });
    value(await removeReadCopy(git, copy));
    expect(await plain(payments, "worktree", "list", "--porcelain")).not.toContain(copy.path);
  });

  it("refuses a link at the copy path and leaves the worktree it points to, with its uncommitted work", SLOW, async () => {
    const { folder, copy } = await setup();
    // Another detached worktree of the same repo, holding work that was not committed.
    const other = join(root, "other-copy");
    value(await createReadCopy(git, { repoPath: payments, path: other, commit: copy.commit }, { fresh: true }));
    writeFileSync(join(other, "notes.txt"), "uncommitted\n");
    symlinkSync(other, copy.path);
    const removed = await removeReadCopy(git, copy);
    expect(removed.ok).toBe(false);
    expect(readFileSync(join(other, "notes.txt"), "utf8")).toBe("uncommitted\n");
    expect(await plain(payments, "worktree", "list", "--porcelain")).toContain(other);
    expect(lstatSync(copy.path).isSymbolicLink()).toBe(true);
    // The item folder is not removed over a link either.
    expect((await removeItemFolder(folder)).removed).toBe(false);
  });

  it("removes a copy the agent switched to a branch only when asked to, and leaves no git entry for it", SLOW, async () => {
    const { copy } = await setup();
    value(await createReadCopy(git, copy, { fresh: true }));
    await plain(copy.path, "checkout", "-q", "-b", "x");
    value(await removeReadCopy(git, copy));
    expect(existsSync(copy.path)).toBe(true);
    value(await removeReadCopy(git, copy, { onBranch: true }));
    expect(existsSync(copy.path)).toBe(false);
    expect(await plain(payments, "worktree", "list", "--porcelain")).not.toContain(copy.path);
  });

  it("never removes an item's own worktree, which is on a branch", SLOW, async () => {
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(orders.path, main);
    value(await removeReadCopy(git, { repoPath: orders.path, path }));
    expect(existsSync(path)).toBe(true);
    expect(await plain(orders.path, "rev-parse", "--abbrev-ref", "tokama/0b9f12ab")).toBe("tokama/0b9f12ab");
  });
});

describe("pointsHome", () => {
  it("is true for the pointer git wrote, and false for a redirected, missing or folder .git", SLOW, async () => {
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(orders.path, main);
    expect(await pointsHome(git, orders.path, path)).toBe(true);
    const own = readFileSync(join(path, ".git"), "utf8");
    // Another repo's git dir, and a worktree entry of that repo that names some other worktree.
    await plain(payments, "worktree", "add", "-q", "--detach", join(root, "elsewhere"));
    const foreign = readFileSync(join(root, "elsewhere", ".git"), "utf8");
    writeFileSync(join(path, ".git"), foreign);
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    writeFileSync(join(path, ".git"), `gitdir: ${join(payments, ".git")}\n`);
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    writeFileSync(join(path, ".git"), "nonsense\n");
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    rmSync(join(path, ".git"));
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    mkdirSync(join(path, ".git"));
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    rmSync(join(path, ".git"), { recursive: true });
    writeFileSync(join(path, ".git"), own);
    expect(await pointsHome(git, orders.path, path)).toBe(true);
  });

  it("is true for a worktree git wrote with relative paths (worktree.useRelativePaths in the global config)", SLOW, async () => {
    // The wrapper's children get HOME only, so the test's own home folder holds the global config.
    writeFileSync(join(home, ".gitconfig"), "[worktree]\n\tuseRelativePaths = true\n");
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(orders.path, main);
    const admin = join(orders.path, ".git", "worktrees", "orders-api");
    // Git older than 2.48 ignores the setting and writes absolute pointers.
    const [, major = 0, minor = 0] = /git version (\d+)\.(\d+)/.exec(await plain(root, "--version"))?.map(Number) ?? [];
    if (major > 2 || (major === 2 && minor >= 48)) {
      expect(readFileSync(join(path, ".git"), "utf8")).toMatch(/^gitdir: \.\.\//);
      expect(readFileSync(join(admin, "gitdir"), "utf8")).toMatch(/^\.\.\//);
    }
    expect(await pointsHome(git, orders.path, path)).toBe(true);
    // The back pointer is still checked: one that names another real worktree's .git is refused.
    await plain(payments, "worktree", "add", "-q", "--detach", join(root, "elsewhere"));
    writeFileSync(join(admin, "gitdir"), `${join(root, "elsewhere", ".git")}\n`);
    expect(await pointsHome(git, orders.path, path)).toBe(false);
  });

  // Each pointer names a git dir that the agent made, in a way that a text parse and git read
  // differently. The control: real git, run in the worktree, opens the agent's dir, not the admin dir.
  const routes: { name: string; pointer: string; fake: string; prepare?: (wt: string) => void }[] = [
    { name: "a `..` after a symlink", pointer: "gitdir: s/../q\n", fake: "fake/q", prepare: (wt) => {
      mkdirSync(join(wt, "fake", "deep"), { recursive: true });
      symlinkSync(join(wt, "fake", "deep"), join(wt, "s"));
    } },
    // `q` links to the admin dir, so a parser that trims the name would reach it and return true.
    { name: "a trailing space", pointer: "gitdir: q \n", fake: "q " },
    { name: "a trailing tab", pointer: "gitdir: q\t\n", fake: "q\t" },
    { name: "a non-ASCII target", pointer: "gitdir: gdé\n", fake: "gdé" },
  ];
  it.each(routes)("is false for $name, and real git opens the agent's git dir", SLOW, async ({ pointer, fake, prepare }) => {
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(orders.path, main);
    const own = readFileSync(join(path, ".git"));
    const admin = realpathSync(own.toString("utf8").replace(/^gitdir: /, "").trim());
    prepare?.(path);
    mkdirSync(join(path, dirname(fake)), { recursive: true });
    await plain(path, "init", "-q", "--bare", join(path, fake));
    // "s/../q" reaches the real admin dir when `..` is removed first, and the agent's dir through the link.
    symlinkSync(admin, join(path, "q"));
    writeFileSync(join(path, ".git"), pointer);
    const opened = (await plain(path, "rev-parse", "--absolute-git-dir")).replace(/\n$/, "");
    expect(opened).toBe(join(path, fake));
    expect(opened).not.toBe(admin);
    expect(await pointsHome(git, orders.path, path)).toBe(false);
    writeFileSync(join(path, ".git"), own);
    expect(await pointsHome(git, orders.path, path)).toBe(true);
  });

  // APFS refuses a file name that is not UTF-8, so git cannot open such a folder on macOS.
  it.skipIf(process.platform === "darwin")("is false for a pointer that is not UTF-8, even when a link has the name a lossy decode gives", SLOW, async () => {
    const main = value(await createWorktree(git, orders, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(orders.path, main);
    const own = readFileSync(join(path, ".git"));
    const admin = realpathSync(own.toString("utf8").replace(/^gitdir: /, "").trim());
    // The agent's dir has the raw byte 0xe9 in its name; the link `q<U+FFFD>` (UTF-8) goes to the admin dir.
    const raw = Buffer.concat([Buffer.from(join(path, "q")), Buffer.from([0xe9])]);
    mkdirSync(raw);
    mkdirSync(Buffer.concat([raw, Buffer.from("/objects")]));
    mkdirSync(Buffer.concat([raw, Buffer.from("/refs")]));
    writeFileSync(Buffer.concat([raw, Buffer.from("/HEAD")]), "ref: refs/heads/main\n");
    symlinkSync(admin, join(path, "q�"));
    writeFileSync(join(path, ".git"), Buffer.concat([Buffer.from("gitdir: q"), Buffer.from([0xe9, 0x0a])]));
    // The control: git opens the raw-byte dir (its path shows U+FFFD), not the admin dir.
    const opened = await plain(path, "rev-parse", "--absolute-git-dir");
    expect(opened).not.toBe(admin);
    expect(opened.startsWith(join(path, "q"))).toBe(true);
    expect(await pointsHome(git, orders.path, path)).toBe(false);
  });

  it.each([["Café", "Café"], ["Café (decomposed)", "Café".normalize("NFD")], ["项目", "项目"], ["a folder with a space", "my projects"]])("is true for a repo below %s, as git opens the admin dir", SLOW, async (_name, folder) => {
    mkdirSync(join(root, folder));
    const repoPath = await repoWith(join(folder, "orders-api"), { "a.txt": "one\n" });
    const repo: WorktreeRepo = { path: repoPath, baseBranch: "main", worktreeFolder: ".tokama/wt" };
    const main = value(await createWorktree(git, repo, ITEM, { subfolder: "orders-api" }));
    const path = worktreePath(repo.path, main);
    expect(readFileSync(join(path, ".git"), "utf8")).toContain(folder);
    // The control: git, run in the worktree, opens the admin dir of the repo.
    expect(await plain(path, "rev-parse", "--absolute-git-dir")).toBe(realpathSync(join(repoPath, ".git", "worktrees", "orders-api")));
    expect(await pointsHome(git, repo.path, path)).toBe(true);
  });
});

describe("removeItemFolder", () => {
  it("removes a folder that holds only the empty files and folders the sandbox leaves", SLOW, async () => {
    const { folder } = await setup();
    mkdirSync(join(folder, ".claude", ".cc-writes"), { recursive: true });
    writeFileSync(join(folder, ".bashrc"), "");
    // The item's own worktree is gone, as after a discard.
    rmSync(join(folder, "orders-api"), { recursive: true });
    await plain(orders.path, "worktree", "prune");
    expect(await removeItemFolder(folder)).toEqual({ removed: true, left: [] });
    expect(existsSync(folder)).toBe(false);
    expect(lstatSync(join(orders.path, ".tokama", "wt")).isDirectory()).toBe(true);
  });

  it("keeps a folder that holds anything else, and deletes nothing in it", SLOW, async () => {
    const { folder } = await setup();
    writeFileSync(join(folder, "notes.txt"), "mine\n");
    writeFileSync(join(folder, ".bashrc"), "");
    const kept = await removeItemFolder(folder);
    expect(kept.removed).toBe(false);
    expect(kept.left.sort()).toEqual(["notes.txt", "orders-api"]);
    expect(existsSync(join(folder, ".bashrc"))).toBe(true);
    expect(existsSync(join(folder, "orders-api", "a.txt"))).toBe(true);
  });

  it("keeps a placeholder with content or a link, and treats a missing folder as done", SLOW, async () => {
    const { folder } = await setup();
    rmSync(join(folder, "orders-api"), { recursive: true });
    writeFileSync(join(folder, ".bashrc"), "export X=1\n");
    expect(await removeItemFolder(folder)).toEqual({ removed: false, left: [".bashrc"] });
    rmSync(join(folder, ".bashrc"));
    symlinkSync(root, join(folder, ".idea"));
    expect(await removeItemFolder(folder)).toEqual({ removed: false, left: [".idea"] });
    rmSync(join(folder, ".idea"));
    expect(await removeItemFolder(folder)).toEqual({ removed: true, left: [] });
    expect(await removeItemFolder(folder)).toEqual({ removed: true, left: [] });
  });
});
