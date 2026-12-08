import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Git, GitError, WorktreeEntry } from "../../kernel/git/index.js";
import { err, ok } from "../../kernel/result/index.js";
import { previewFirstCommit } from "./first-commit.js";
import { addRepo, initRepo, loadRemovedRepos, loadRepos, makeFirstCommit, REMOVED_REPOS_FILE, removeRepo, repoBranches, suggestRepo, updateRepo, type RepoEditOptions } from "./index.js";

let root: string;
let home: string;
/** Folders the fake git treats as repo top folders, with their branch (undefined: detached HEAD). */
let worktrees: Map<string, string | undefined>;
/** What the fake git answers for a folder it doesn't know. */
let gitError: GitError;
/** Folders the fake git gives no HEAD commit. */
let unborn: Set<string>;
/** What the fake git was asked to do to a folder, in order, as `init:<branch>`, `add` and `commit`. */
let calls: string[];
/** The local branches the fake git lists; empty: just the folder's own. */
let extraBranches: string[];
/** The branch the fake remote's HEAD names; undefined: none recorded. */
let originHead: string | undefined;
/** The paths the fake `git diff --cached` lists; undefined: what the preview names. */
let stagedPaths: string[] | undefined;
/** Where the fake git says a folder's work tree is, when not the folder itself. */
let topLevels: Map<string, string>;
/** What the fake `git commit` answers; undefined: it works. */
let commitError: GitError | undefined;
/** What the fake `git var GIT_AUTHOR_IDENT` answers; undefined: git knows who commits. */
let identityError: GitError | undefined;
/** Branch names the fake git has no local branch for; every other name resolves. */
let missingBranches: Set<string>;
beforeEach(() => {
  identityError = undefined;
  missingBranches = new Set();
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-repos-edit-")));
  home = join(root, "tokama-home");
  worktrees = new Map();
  unborn = new Set();
  calls = [];
  extraBranches = [];
  originHead = undefined;
  stagedPaths = undefined;
  topLevels = new Map();
  commitError = undefined;
  gitError = { reason: "failed", args: [], exitCode: 128, message: "fatal: not a git repository (or any of the parent directories): .git" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git: Pick<Git, "gitDirs" | "worktreeList" | "revParse" | "topLevel" | "branches" | "remoteHead" | "currentRef" | "init" | "addAll" | "diffCachedNumstat" | "commit" | "identity"> = {
  gitDirs: async (repo) => (worktrees.has(repo) ? ok({ gitDir: join(repo, ".git"), commonDir: join(repo, ".git") }) : err(gitError)),
  identity: async () => (identityError === undefined ? ok(undefined) : err(identityError)),
  branches: async (repo) => (worktrees.has(repo) ? ok(extraBranches.length > 0 ? extraBranches : [worktrees.get(repo)].filter((branch) => branch !== undefined)) : err(gitError)),
  remoteHead: async () => ok(originHead),
  currentRef: async (repo) => {
    const branch = worktrees.get(repo);
    return ok(branch === undefined ? undefined : `refs/heads/${branch}`);
  },
  diffCachedNumstat: async (repo) => ok((stagedPaths ?? [...(await previewFirstCommit(repo, root)).paths]).map((path) => ({ path, added: 1, removed: 0 }))),
  topLevel: async (repo) => ok(topLevels.get(repo) ?? repo),
  init: async (repo, branch) => {
    calls.push(`init:${branch}`);
    worktrees.set(repo, branch);
    unborn.add(repo);
    return ok(undefined);
  },
  addAll: async () => {
    calls.push("add");
    return ok(undefined);
  },
  commit: async (repo) => {
    calls.push("commit");
    if (commitError !== undefined) return err(commitError);
    unborn.delete(repo);
    return ok("a".repeat(40));
  },
  revParse: async (repo, rev) =>
    unborn.has(repo) || [...missingBranches].some((name) => rev === `refs/heads/${name}^{commit}`)
      ? err({ reason: "failed", args: [], exitCode: 128, message: "fatal: Needed a single revision" })
      : ok("a".repeat(40)),
  worktreeList: async (repo) => {
    if (!worktrees.has(repo)) return err(gitError);
    const branch = worktrees.get(repo);
    const entry: WorktreeEntry = { path: repo, detached: branch === undefined, bare: false, ...(branch === undefined ? {} : { branch: `refs/heads/${branch}` }) };
    return ok([entry]);
  },
};
const options = (): RepoEditOptions => ({ tokamaHome: home, home: root, git });
const reposFile = () => join(home, "repos.yaml");

/** A folder the fake git sees as a repo on `branch`, with the given files. */
function repo(name: string, files: Record<string, string> = {}, branch: string | null = "main"): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), content);
  }
  worktrees.set(path, branch ?? undefined);
  return path;
}

async function ids(): Promise<string[]> {
  const loaded = await loadRepos({ tokamaHome: home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
  return loaded.value.map((entry) => entry.id);
}

describe("addRepo", () => {
  it("creates repos.yaml with the format version, mode 0600, and no temp file left", async () => {
    const path = repo("orders-api");
    const added = await addRepo(options(), { path, checks: ["pnpm test"] });
    expect(added).toEqual({ ok: true, value: { id: "orders-api", path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: ["pnpm test"] } });
    const text = readFileSync(reposFile(), "utf8");
    expect(text).toMatch(/^# .*\n\nformat: 1\nrepos:\n {2}- id: orders-api\n/);
    expect(text).toContain(`path: ${path}\n`);
    expect(statSync(reposFile()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["repos.yaml"]);
    expect(await ids()).toEqual(["orders-api"]);
  });

  it("adds a repo while git does not know who commits, with a warning that says how to fix it", async () => {
    const path = repo("orders-api");
    const WARNING = `git doesn't know who you are. Run git config --global user.name "Your Name" and git config --global user.email "you@example.com" before you start work that commits.`;
    identityError = { reason: "failed", args: ["var", "GIT_AUTHOR_IDENT"], exitCode: 128, message: "Author identity unknown\n\n*** Please tell me who you are." };
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { problem: undefined, warning: WARNING } });
    const added = await addRepo(options(), { path });
    expect(added).toMatchObject({ ok: true, value: { id: "orders-api", warning: WARNING } });
    expect(await ids()).toEqual(["orders-api"]);
    // Linux with no domain on the host name: git fails to guess an address.
    identityError = { reason: "failed", args: [], exitCode: 128, message: "fatal: unable to auto-detect email address (got 'me@nuc.(none)')" };
    expect(await addRepo(options(), { path: repo("billing-api") })).toMatchObject({ ok: true, value: { warning: expect.stringContaining("git doesn't know who you are") } });
  });

  it("gives no warning when git knows who commits, or when the check failed for another reason", async () => {
    const first = await addRepo(options(), { path: repo("orders-api") });
    expect(first.ok && first.value.warning).toBeUndefined();
    identityError = { reason: "timed-out", args: [], exitCode: null, message: "" };
    const second = await addRepo(options(), { path: repo("billing-api") });
    expect(second.ok && second.value.warning).toBeUndefined();
  });

  it("keeps the user's comments, order and format line", async () => {
    mkdirSync(home);
    const before = `# My repos.
format: 1
repos:
  # The API first.
  - id: billing
    path: /srv/billing # on the big disk
    base_branch: main
  - { id: web, path: /srv/web, base_branch: develop }
# The end.
`;
    writeFileSync(reposFile(), before);
    const path = repo("orders-api");
    expect((await addRepo(options(), { path, id: "orders", baseBranch: "release/2.x" })).ok).toBe(true);
    const after = readFileSync(reposFile(), "utf8");
    for (const line of ["# My repos.", "  # The API first.", "    path: /srv/billing # on the big disk", "  - { id: web, path: /srv/web, base_branch: develop }", "# The end."]) {
      expect(after).toContain(line);
    }
    expect(after.indexOf("id: billing")).toBeLessThan(after.indexOf("id: web"));
    expect(await ids()).toEqual(["billing", "web", "orders"]);

    expect((await removeRepo(options(), "web")).ok).toBe(true);
    const removed = readFileSync(reposFile(), "utf8");
    expect(removed).not.toContain("id: web");
    expect(removed).toContain("# My repos.");
    expect(removed).toContain("# on the big disk");
    expect(await ids()).toEqual(["billing", "orders"]);
  });

  it("adds to an empty flow list as a block list", async () => {
    mkdirSync(home);
    writeFileSync(reposFile(), "format: 1\nrepos: []\n");
    expect((await addRepo(options(), { path: repo("a") })).ok).toBe(true);
    expect(readFileSync(reposFile(), "utf8")).toMatch(/repos:\n {2}- id: a\n/);
  });

  it("writes the file behind a linked repos.yaml and keeps the link", async () => {
    mkdirSync(home);
    mkdirSync(join(root, "dotfiles"));
    const target = join(root, "dotfiles", "repos.yaml");
    writeFileSync(target, "format: 1\nrepos: []\n");
    symlinkSync(target, reposFile());
    expect((await addRepo(options(), { path: repo("a") })).ok).toBe(true);
    expect(lstatSync(reposFile()).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toContain("id: a");
    expect(readdirSync(join(root, "dotfiles"))).toEqual(["repos.yaml"]);
  });

  it("refuses a duplicate id and the same folder twice, also through a link", async () => {
    const path = repo("orders-api");
    expect((await addRepo(options(), { path })).ok).toBe(true);
    const before = readFileSync(reposFile(), "utf8");
    symlinkSync(path, join(root, "link-to-orders"));
    expect(await addRepo(options(), { path: join(root, "link-to-orders"), id: "other" })).toEqual({
      ok: false,
      error: { code: "already_exists", message: "This folder is already added as 'orders-api'." },
    });
    expect(await addRepo(options(), { path: repo("second"), id: "orders-api" })).toEqual({
      ok: false,
      error: { code: "already_exists", message: "A repo with the id 'orders-api' is already added." },
    });
    expect(readFileSync(reposFile(), "utf8")).toBe(before);
  });

  it.each(["builtin", "personal"])("refuses %s as an id, since workflow names start with it", async (id) => {
    const path = repo("orders-api");
    expect(await addRepo(options(), { path, id })).toEqual({
      ok: false,
      error: { code: "invalid_request", message: `The id '${id}' is reserved: workflow names start with builtin/ and personal/. Pick another id.` },
    });
    expect(existsSync(reposFile())).toBe(false);
  });

  it("suggests another id for a folder named personal", async () => {
    const path = repo("personal");
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { id: "personal-2" } });
    expect(await addRepo(options(), { path })).toMatchObject({ ok: true, value: { id: "personal-2" } });
  });

  it("refuses a folder that isn't a git repo, is missing, or isn't a full path", async () => {
    mkdirSync(join(root, "plain"));
    writeFileSync(join(root, "file.txt"), "x");
    const cases: [string, string][] = [
      [join(root, "plain"), "This folder isn't a git repo yet."],
      [join(root, "missing"), `The folder '${join(root, "missing")}' doesn't exist.`],
      [join(root, "file.txt"), `'${join(root, "file.txt")}' isn't a folder.`],
      ["code/orders-api", "The folder must be a full path, such as /home/me/code/orders-api."],
      ["/a\0b", "The folder must be a full path, such as /home/me/code/orders-api."],
    ];
    for (const [path, message] of cases) expect(await addRepo(options(), { path }), path).toEqual({ ok: false, error: { code: "invalid_request", message } });
    expect(() => statSync(reposFile())).toThrow();
  });

  it("tells when git can't run or refuses the folder, rather than calling it no repo", async () => {
    mkdirSync(join(root, "plain"));
    const message = async () => {
      const result = await addRepo(options(), { path: join(root, "plain") });
      return result.ok ? "added" : result.error.message;
    };
    gitError = { reason: "spawn-error", args: [], exitCode: null, message: "spawn git ENOENT" };
    expect(await message()).toBe("Tokama couldn't run git to check this folder (spawn-error).");
    gitError = { reason: "timed-out", args: [], exitCode: null, message: "" };
    expect(await message()).toBe("Tokama couldn't run git to check this folder (timed-out).");
    gitError = { reason: "failed", args: [], exitCode: 128, message: "fatal: detected dubious ownership in repository at '/x'\nTo add an exception..." };
    expect(await message()).toBe("git can't use this folder: detected dubious ownership in repository at '/x'");
  });

  it("refuses a base branch that is no local branch, and suggests the local name when it exists", async () => {
    const path = repo("a");
    missingBranches = new Set(["origin/main", "refs/heads/main", "origin/gone", "gone"]);
    const refusal = async (baseBranch: string) => {
      const result = await addRepo(options(), { path, baseBranch });
      return result.ok ? "added" : `${result.error.code}: ${result.error.message}`;
    };
    expect(await refusal("origin/main")).toBe("invalid_request: The base branch 'origin/main' is not a local branch of this repo. Use 'main' instead.");
    expect(await refusal("refs/heads/main")).toBe("invalid_request: The base branch 'refs/heads/main' is not a local branch of this repo. Use 'main' instead.");
    expect(await refusal("origin/gone")).toBe("invalid_request: The base branch 'origin/gone' is not a local branch of this repo. Pick one of its local branches.");
    expect(await refusal("gone")).toBe("invalid_request: The base branch 'gone' is not a local branch of this repo. Pick one of its local branches.");
    expect(() => statSync(reposFile())).toThrow();
    expect(await refusal("release/1.2")).toBe("added");
  });

  it("does not take a git that cannot run for a missing branch", async () => {
    const path = repo("a");
    const broken: RepoEditOptions = { ...options(), git: { ...git, revParse: async (folder, rev) => (rev.startsWith("refs/heads/") ? err({ reason: "timed-out", args: [], exitCode: null, message: "" }) : git.revParse(folder, rev)) } };
    expect(await addRepo(broken, { path, baseBranch: "main" })).toEqual({ ok: false, error: { code: "invalid_request", message: "Tokama couldn't run git to check the base branch (timed-out)." } });
  });

  it("refuses a check that isn't one simple command, a bad branch, and a bad id", async () => {
    const path = repo("a");
    const refused = async (input: Parameters<typeof addRepo>[1]) => {
      const result = await addRepo(options(), input);
      return result.ok ? "added" : result.error.message;
    };
    expect(await refused({ path, checks: ["pnpm test", "pnpm build && rm -rf /"] })).toBe("The check 'pnpm build && rm -rf /' must be one command, with no &&, ||, ; or |.");
    expect(await refused({ path, checks: ["pnpm test > out"] })).toBe("The check 'pnpm test > out' can't use a redirect (>, <).");
    expect(await refused({ path, checks: ["pnpmㅤtest"] })).toContain("has a control, invisible or line-break character");
    expect(await refused({ path, baseBranch: "--force" })).toBe("The base branch '--force' must be a branch name, such as main.");
    expect(await refused({ path, id: "Orders API" })).toBe("The id 'Orders API' must be lowercase letters, digits and hyphens (at most 64).");
    expect(() => statSync(reposFile())).toThrow();
    // Blank checks are dropped, not refused.
    expect(await refused({ path, checks: ["  ", " pnpm test "] })).toBe("added");
    expect(readFileSync(reposFile(), "utf8")).toContain("- pnpm test\n");
  });

  it("refuses a setup command that isn't one simple command, before it writes, and takes a good one trimmed", async () => {
    const path = repo("a");
    const refused = async (setup: string) => {
      const result = await addRepo(options(), { path, setup });
      return result.ok ? "added" : result.error.message;
    };
    expect(await refused("pnpm install && pnpm build")).toBe("The setup command 'pnpm install && pnpm build' must be one command, with no &&, ||, ; or |.");
    expect(await refused("pnpm install | tee log")).toContain("The setup command 'pnpm install | tee log'");
    expect(await refused("npm ci > out")).toBe("The setup command 'npm ci > out' can't use a redirect (>, <).");
    expect(await refused("npm ci\nrm -rf /")).toContain("a line break");
    expect(await refused("x".repeat(501))).toContain("must be at most 500 characters");
    expect(() => statSync(reposFile())).toThrow();
    expect(await addRepo(options(), { path, setup: "  npm ci " })).toMatchObject({ ok: true, value: { setup: "npm ci" } });
    expect(readFileSync(reposFile(), "utf8")).toContain("setup: npm ci\n");
    expect(await loadRepos({ tokamaHome: home })).toMatchObject({ ok: true, value: [{ setup: "npm ci" }] });
  });

  it("writes no setup key for a blank setup", async () => {
    expect(await addRepo(options(), { path: repo("a"), setup: "   " })).toMatchObject({ ok: true });
    expect(readFileSync(reposFile(), "utf8")).not.toContain("setup");
  });

  it("keeps check commands to 500 characters, as loading does", async () => {
    const path = repo("a");
    const long = `pnpm test ${"x".repeat(491)}`;
    expect(long).toHaveLength(501);
    expect(await addRepo(options(), { path, checks: [long] })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("must be at most 500 characters") } });
    expect((await addRepo(options(), { path, checks: [long.slice(0, 500)] })).ok).toBe(true);
    writeFileSync(reposFile(), `format: 1\nrepos:\n  - { id: b, path: /b, base_branch: main, checks: ["${long}"] }\n`);
    const loaded = await loadRepos({ tokamaHome: home });
    expect(loaded.ok ? "loaded" : loaded.error.problems[0]?.message).toBe("checks item 1 must be at most 500 characters");
  });

  it("never takes a reserved id, such as a sample repo's, and suggests the next one", async () => {
    const reserved = { ...options(), reservedIds: ["orders-api"] };
    const path = repo("orders-api");
    expect(await suggestRepo(reserved, path)).toMatchObject({ ok: true, value: { id: "orders-api-2", problem: undefined } });
    expect(await addRepo(reserved, { path, id: "orders-api" })).toEqual({
      ok: false,
      error: { code: "already_exists", message: "The id 'orders-api' is taken by a sample repo. Pick another id." },
    });
    expect(await addRepo(reserved, { path })).toMatchObject({ ok: true, value: { id: "orders-api-2" } });
  });

  it("takes the repo's default branch as the base branch, not the current one; an explicit branch wins", async () => {
    extraBranches = ["develop", "main", "feature/receipt-tax"];
    originHead = "main";
    const path = repo("orders-api", {}, "develop");
    expect(await addRepo(options(), { path })).toMatchObject({ ok: true, value: { baseBranch: "main" } });
    expect(await addRepo(options(), { path: repo("billing-api", {}, "develop"), baseBranch: "feature/receipt-tax" })).toMatchObject({ ok: true, value: { baseBranch: "feature/receipt-tax" } });
  });

  it("takes a usual branch as the base branch when HEAD is detached and one exists", async () => {
    extraBranches = ["feature/receipt-tax", "master"];
    expect(await addRepo(options(), { path: repo("a", {}, null) })).toMatchObject({ ok: true, value: { baseBranch: "master" } });
  });

  it("needs a base branch when HEAD is detached", async () => {
    const path = repo("a", {}, null);
    expect(await addRepo(options(), { path })).toEqual({
      ok: false,
      error: { code: "invalid_request", message: "The repo has no current branch (its HEAD is detached). Give a base branch, such as main." },
    });
    expect((await addRepo(options(), { path, baseBranch: "main" })).ok).toBe(true);
  });

  it("never rewrites a repos.yaml that has problems", async () => {
    mkdirSync(home);
    const broken = "format: 1\nrepos:\n  - { id: a, path: /a }\n";
    writeFileSync(reposFile(), broken);
    expect(await addRepo(options(), { path: repo("b") })).toEqual({
      ok: false,
      error: { code: "invalid_config", message: "repos.yaml has problems; fix them first. repos.yaml line 3: base_branch is missing" },
    });
    expect(await removeRepo(options(), "a")).toMatchObject({ ok: false, error: { code: "invalid_config" } });
    expect(readFileSync(reposFile(), "utf8")).toBe(broken);
  });
});

describe("a repo without commits", () => {
  it("is refused by addRepo and reported by suggestRepo", async () => {
    const path = repo("fresh");
    unborn.add(path);
    const message = "This repo has no commits yet. Make a first commit, then add it.";
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { gitRepo: true, hasCommits: false, branch: "main", problem: message } });
    expect(await addRepo(options(), { path })).toEqual({ ok: false, error: { code: "invalid_request", message } });
    expect(existsSync(reposFile())).toBe(false);
    unborn.delete(path);
    expect(await addRepo(options(), { path })).toMatchObject({ ok: true });
  });

  it("is not taken for a git failure: only a git that cannot run is reported as that", async () => {
    const path = repo("odd");
    const broken: RepoEditOptions = { ...options(), git: { ...git, revParse: async () => err({ reason: "timed-out", args: [], exitCode: null, message: "" }) } };
    expect(await suggestRepo(broken, path)).toMatchObject({ ok: true, value: { gitRepo: false, problem: "Tokama couldn't run git to check this folder (timed-out)." } });
  });
});

/** Both steps, as the dialog runs them. */
async function setUpRepo(opts: RepoEditOptions, input: { path: string; baseBranch?: string }) {
  const first = await initRepo(opts, input);
  if (!first.ok) return first;
  const second = await makeFirstCommit(opts, { path: input.path });
  return second.ok ? ({ ok: true, value: undefined } as const) : second;
}

describe("first commit", () => {
  const folder = (name: string, files: Record<string, string> = { "index.js": "1" }) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), content);
    }
    return path;
  };

  it("previews a folder that is no repo: counts the files, skips the default ignores, names the first ten", async () => {
    const files: Record<string, string> = { "node_modules/x/a.js": "1", "dist/b.js": "1", ".env": "1", ".env.local": "1", ".DS_Store": "1", "build/c": "1", "src/main.js": "1" };
    for (let i = 0; i < 12; i++) files[`f${String(i).padStart(2, "0")}.txt`] = "x";
    const path = folder("plain", files);
    const suggestion = await suggestRepo(options(), path);
    expect(suggestion).toMatchObject({ ok: true, value: { gitRepo: false, hasCommits: false, problem: "This folder isn't a git repo yet." } });
    const preview = suggestion.ok ? suggestion.value.firstCommit : undefined;
    expect(preview).toMatchObject({ files: 14, addsGitignore: true, refusal: undefined });
    expect(preview?.sample).toHaveLength(10);
    expect(preview?.sample[0]).toMatchObject({ path: ".gitignore", bytes: 43 });
    expect(preview?.sample[1]).toMatchObject({ path: "f00.txt", bytes: 1 });
    expect(preview?.leftOut).toEqual([{ name: ".DS_Store", files: 1 }, { name: ".env", files: 1 }, { name: ".env.local", files: 1 }, { name: "build/", files: 1 }, { name: "dist/", files: 1 }, { name: "node_modules/", files: 1 }]);
    expect(preview?.bytes).toBe(13 + 43);
  });

  it("uses the plain names of the folder's own .gitignore instead of the defaults (anchored and wildcard rules are not applied, so the count can only be high)", async () => {
    const path = folder("own", { ".gitignore": "# c\n/target/\n*.log\nvendor\n", "target/x": "1", "vendor/y": "1", "a.log": "1", "node_modules/z": "1", "keep.txt": "1" });
    const suggestion = await suggestRepo(options(), path);
    expect(suggestion).toMatchObject({ ok: true, value: { firstCommit: { files: 5, addsGitignore: false } } });
  });

  it("offers a first commit for a repo without commits, and none for a repo with one or a subfolder", async () => {
    const fresh = repo("fresh", { "a.txt": "1" });
    unborn.add(fresh);
    expect(await suggestRepo(options(), fresh)).toMatchObject({ ok: true, value: { gitRepo: true, firstCommit: { files: 2 } } });
    expect((await suggestRepo(options(), repo("done", { "a.txt": "1" }))) as { value: { firstCommit: unknown } }).toMatchObject({ value: { firstCommit: undefined } });
    gitError = { reason: "failed", args: [], exitCode: 128, message: "x" };
    mkdirSync(join(root, "sub"));
    expect((await suggestRepo(options(), join(root, "sub"))) as { value: { firstCommit: unknown } }).toMatchObject({ value: { firstCommit: undefined } });
  });

  // The refusal needs 5001 real files, and the preview reads each one (a stat each): about 0.4 s alone,
  // over 5 s on a machine with a load average of 25. The work cannot shrink, so these two get more time.
  const MANY_FILES_TIMEOUT_MS = 30_000;
  it("refuses a folder with more than 5,000 files", async () => {
    const path = folder("many", {});
    for (let i = 0; i < 5001; i++) writeFileSync(join(path, `f${i}`), "");
    const many = await suggestRepo(options(), path);
    expect(many).toMatchObject({ ok: true, value: { firstCommit: { refusal: expect.stringContaining("up to 5,000 files") } } });
    expect(calls).toEqual([]);
    // Removing 5001 files is as slow as making them, and a hook has only 10 s.
    rmSync(path, { recursive: true, force: true });
  }, MANY_FILES_TIMEOUT_MS);

  it("does not set up git in a folder with more than 5,000 files", async () => {
    const path = folder("many", {});
    for (let i = 0; i < 5001; i++) writeFileSync(join(path, `f${i}`), "");
    expect(await setUpRepo(options(), { path })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("up to 5,000 files") } });
    expect(calls).toEqual([]);
    rmSync(path, { recursive: true, force: true });
  }, MANY_FILES_TIMEOUT_MS);

  it("refuses the home folder", async () => {
    const homeDir = folder("home-dir");
    const atHome = { ...options(), home: homeDir };
    expect(await suggestRepo(atHome, homeDir)).toMatchObject({ ok: true, value: { firstCommit: { refusal: expect.stringContaining("home folder") } } });
    expect(await setUpRepo(atHome, { path: homeDir })).toMatchObject({ ok: false, error: { message: expect.stringContaining("home folder") } });
    expect(calls).toEqual([]);
  });

  it("sets up git, writes the default .gitignore and commits; the folder can then be added", async () => {
    const path = folder("plain", { "index.js": "1", "node_modules/x": "1" });
    expect(await setUpRepo(options(), { path })).toEqual({ ok: true, value: undefined });
    expect(calls).toEqual(["init:main", "add", "commit"]);
    expect(readFileSync(join(path, ".gitignore"), "utf8")).toBe(".DS_Store\nnode_modules/\n.env*\ndist/\nbuild/\n");
    expect(await addRepo(options(), { path })).toMatchObject({ ok: true, value: { baseBranch: "main" } });
  });

  it("uses the base branch given, keeps an existing .gitignore, and refuses a bad branch", async () => {
    const path = folder("own", { ".gitignore": "secret\n", "a": "1" });
    expect(await setUpRepo(options(), { path, baseBranch: "bad branch" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("base branch") } });
    expect(calls).toEqual([]);
    expect(await setUpRepo(options(), { path, baseBranch: "trunk" })).toMatchObject({ ok: true });
    expect(calls[0]).toBe("init:trunk");
    expect(readFileSync(join(path, ".gitignore"), "utf8")).toBe("secret\n");
  });

  it("commits in a repo that has none, and does nothing for a repo that has one", async () => {
    const fresh = repo("fresh", { "a.txt": "1" });
    unborn.add(fresh);
    expect(await setUpRepo(options(), { path: fresh })).toMatchObject({ ok: true });
    expect(calls).toEqual(["add", "commit"]);
    expect(await setUpRepo(options(), { path: fresh })).toMatchObject({ ok: true });
    expect(calls).toEqual(["add", "commit"]);
  });

  it("refuses to commit a path the preview did not name, such as one staged before or let through by a negation", async () => {
    const fresh = repo("fresh", { "a.txt": "1", ".gitignore": "secret*\n!secret.key\n", "secret.key": "k" });
    unborn.add(fresh);
    // The walk skips `secret*`; git, with the negation, would commit secret.key.
    stagedPaths = ["a.txt", ".gitignore", "secret.key", "node_modules/x"];
    expect(await setUpRepo(options(), { path: fresh })).toMatchObject({ ok: false, error: { message: expect.stringContaining("Git would also commit 2 files, such as 'secret.key', 'node_modules/x'") } });
    expect(calls).toEqual(["add"]);
    stagedPaths = ["a.txt", ".gitignore"];
    expect(await setUpRepo(options(), { path: fresh })).toMatchObject({ ok: true });
  });

  it("skips a name/ rule for folders only, so a file named build is committed and not listed as left out", async () => {
    const path = folder("scripts", { build: "#!/bin/sh", "index.js": "1", "dist/a.js": "1" });
    const suggestion = await suggestRepo(options(), path);
    expect(suggestion).toMatchObject({ ok: true, value: { firstCommit: { files: 3, leftOut: [{ name: "dist/", files: 1 }] } } });
    expect(suggestion.ok && suggestion.value.firstCommit?.sample.map((file) => file.path)).toEqual([".gitignore", "build", "index.js"]);
  });

  it("does not skip nested folders for an anchored rule, and skips name* prefixes", async () => {
    const path = folder("mono", { ".gitignore": "/node_modules\nsecret*\n", "node_modules/a": "1", "packages/p/node_modules/b": "1", "secret.key": "1", "secrets/c": "1", "ok.txt": "1" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { firstCommit: { files: 4 } } });
  });

  it("refuses a repo whose work tree is another folder, a .gitignore that is a link, and a .git git can't use", async () => {
    const fresh = repo("fresh", { "a.txt": "1" });
    unborn.add(fresh);
    topLevels.set(fresh, join(root, "elsewhere"));
    expect(await setUpRepo(options(), { path: fresh })).toMatchObject({ ok: false, error: { message: "This repo's git settings point outside the folder, so Tokama won't use it." } });
    expect(await addRepo(options(), { path: fresh })).toMatchObject({ ok: false });
    expect(calls).toEqual([]);

    const linked = folder("linked", { "real-ignore": "x", ".env": "1" });
    symlinkSync(join(linked, "real-ignore"), join(linked, ".gitignore"));
    expect(await setUpRepo(options(), { path: linked })).toMatchObject({ ok: false, error: { message: expect.stringContaining("link or a folder") } });
    const dirIgnore = folder("dir-ignore", {});
    mkdirSync(join(dirIgnore, ".gitignore"));
    expect(await suggestRepo(options(), dirIgnore)).toMatchObject({ ok: true, value: { firstCommit: { refusal: expect.stringContaining("link or a folder") } } });

    const dotGit = folder("dot-git", {});
    symlinkSync(join(root, "nowhere"), join(dotGit, ".git"));
    expect(await setUpRepo(options(), { path: dotGit })).toMatchObject({ ok: false, error: { message: expect.stringContaining(".git entry") } });
    expect(calls).toEqual([]);
  });

  it("refuses a subfolder of a repo, and explains a missing git identity", async () => {
    gitError = { reason: "failed", args: [], exitCode: 128, message: "fatal: something else" };
    expect(await setUpRepo(options(), { path: folder("sub") })).toMatchObject({ ok: false, error: { message: "git can't use this folder: something else" } });
    gitError = { reason: "failed", args: [], exitCode: 128, message: "fatal: not a git repository" };
    commitError = { reason: "failed", args: [], exitCode: 128, message: "Author identity unknown\n\n*** Please tell me who you are." };
    expect(await setUpRepo(options(), { path: folder("noid") })).toMatchObject({ ok: false, error: { message: expect.stringContaining(`git config --global user.name "Your Name"`) } });
  });
});

describe("updateRepo", () => {
  const FILE = `# My repos.
format: 1
repos:
  # first
  - id: a
    path: PATH_A
    base_branch: main # trunk
    checks:
      # tests first
      - pnpm test
  - id: b
    path: PATH_B
    base_branch: develop
`;
  async function seed(): Promise<void> {
    const a = repo("a");
    const b = repo("b");
    mkdirSync(home, { recursive: true });
    writeFileSync(reposFile(), FILE.replace("PATH_A", a).replace("PATH_B", b));
  }

  it("replaces the base branch and the checks, keeps comments and the other repo, and leaves no temp file", async () => {
    await seed();
    const updated = await updateRepo(options(), { repoId: "a", baseBranch: " release/1 ", checks: ["pnpm test", " pnpm lint ", ""] });
    expect(updated).toMatchObject({ ok: true, value: { id: "a", baseBranch: "release/1", checks: ["pnpm test", "pnpm lint"] } });
    const text = readFileSync(reposFile(), "utf8");
    expect(text).toContain("# My repos.");
    expect(text).toContain("  # first\n");
    expect(text).toContain("base_branch: release/1 # trunk");
    expect(text).toContain("# tests first");
    expect(text).toContain("- pnpm lint");
    expect(text).toContain("base_branch: develop");
    expect(readdirSync(home)).toEqual(["repos.yaml"]);
    expect(statSync(reposFile()).mode & 0o777).toBe(0o600);
    const loaded = await loadRepos({ tokamaHome: home });
    expect(loaded).toMatchObject({ ok: true, value: [{ id: "a", baseBranch: "release/1", checks: ["pnpm test", "pnpm lint"] }, { id: "b", baseBranch: "develop", checks: [] }] });
  });

  it("keeps a comment on a check line that stays, and the flow style of a list", async () => {
    const a = repo("a");
    mkdirSync(home, { recursive: true });
    writeFileSync(reposFile(), `format: 1\nrepos:\n  - id: a\n    path: ${a}\n    base_branch: main\n    checks:\n      - pnpm test # unit tests\n      - pnpm lint # style\n`);
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "develop", checks: ["pnpm test", "pnpm lint"] })).toMatchObject({ ok: true });
    let text = readFileSync(reposFile(), "utf8");
    expect(text).toContain("- pnpm test # unit tests");
    expect(text).toContain("- pnpm lint # style");
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "develop", checks: ["pnpm lint", "pnpm build"] })).toMatchObject({ ok: true });
    text = readFileSync(reposFile(), "utf8");
    expect(text).toContain("- pnpm lint # style");
    expect(text).not.toContain("unit tests");
    expect(text).toContain("- pnpm build");
  });

  it("adds checks to a repo that had none, and removes them with an empty list", async () => {
    await seed();
    expect(await updateRepo(options(), { repoId: "b", baseBranch: "develop", checks: ["npm test"] })).toMatchObject({ ok: true });
    expect(readFileSync(reposFile(), "utf8")).toMatch(/base_branch: develop\n {4}checks:\n {6}- npm test\n/);
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [] })).toMatchObject({ ok: true, value: { checks: [] } });
    expect(readFileSync(reposFile(), "utf8")).not.toContain("pnpm test");
    expect(await loadRepos({ tokamaHome: home })).toMatchObject({ ok: true, value: [{ checks: [] }, { checks: ["npm test"] }] });
  });

  it("keeps the setup command when none is given, sets it, replaces it, and removes it with an empty one, with comments kept", async () => {
    const a = repo("a");
    mkdirSync(home, { recursive: true });
    writeFileSync(reposFile(), `# Mine.\nformat: 1\nrepos:\n  - id: a\n    path: ${a}\n    base_branch: main\n    setup: npm ci # install\n`);
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: ["npm test"] })).toMatchObject({ ok: true, value: { setup: "npm ci" } });
    expect(readFileSync(reposFile(), "utf8")).toContain("setup: npm ci # install");
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [], setup: " pnpm install " })).toMatchObject({ ok: true, value: { setup: "pnpm install" } });
    const text = readFileSync(reposFile(), "utf8");
    expect(text).toContain("# Mine.");
    expect(text).toContain("setup: pnpm install");
    expect(await loadRepos({ tokamaHome: home })).toMatchObject({ ok: true, value: [{ setup: "pnpm install" }] });
    const removed = await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [], setup: "" });
    expect(removed.ok && "setup" in removed.value).toBe(false);
    expect(readFileSync(reposFile(), "utf8")).not.toContain("setup");
  });

  describe("the repo's own MCP servers", () => {
    const A = "a".repeat(64);
    const B = "b".repeat(64);
    const mcpOf = async (id: string) => {
      const loaded = await loadRepos({ tokamaHome: home });
      if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
      return loaded.value.find((entry) => entry.id === id)?.mcpServers;
    };

    it("keeps the choice when none is given, so saving other settings changes nothing; turning it on stores the hashes, off removes them", async () => {
      await seed();
      expect(await mcpOf("a")).toBeUndefined();
      expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [], mcp: { start: true, approved: { sql: A, logs: B } } })).toMatchObject({ ok: true, value: { mcpServers: { start: true, approved: { sql: A, logs: B } } } });
      expect(readFileSync(reposFile(), "utf8")).toContain(`mcp_servers:\n      start: true\n      approved:\n        sql: ${A}\n`);
      expect(await mcpOf("a")).toEqual({ start: true, approved: { sql: A, logs: B } });
      // Absent: what was approved stays, and the result says so.
      expect(await updateRepo(options(), { repoId: "a", baseBranch: "develop", checks: ["pnpm test"] })).toMatchObject({ ok: true, value: { mcpServers: { start: true, approved: { sql: A, logs: B } } } });
      expect(await mcpOf("a")).toEqual({ start: true, approved: { sql: A, logs: B } });
      // The other repo has none.
      expect(await mcpOf("b")).toBeUndefined();
      const off = await updateRepo(options(), { repoId: "a", baseBranch: "develop", checks: ["pnpm test"], mcp: { start: false, approved: {} } });
      expect(off.ok && "mcpServers" in off.value).toBe(false);
      expect(readFileSync(reposFile(), "utf8")).not.toContain("mcp_servers");
      expect(await mcpOf("a")).toBeUndefined();
    });

    it("keeps the comments of the file when it writes the choice", async () => {
      await seed();
      await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: ["pnpm test"], mcp: { start: true, approved: {} } });
      const text = readFileSync(reposFile(), "utf8");
      expect(text).toContain("# My repos.");
      expect(text).toContain("# tests first");
      // Nothing to approve yet: no `approved` key.
      expect(text).toMatch(/mcp_servers:\n {6}start: true\n/);
      expect(await mcpOf("a")).toEqual({ start: true, approved: {} });
    });

    it("adds a repo with the servers off by default, and on with their hashes when asked", async () => {
      const plain = repo("plain");
      const added = await addRepo(options(), { path: plain });
      expect(added.ok && "mcpServers" in added.value).toBe(false);
      expect(readFileSync(reposFile(), "utf8")).not.toContain("mcp_servers");
      const started = repo("started");
      expect(await addRepo(options(), { path: started, mcp: { start: true, approved: { sql: A } } })).toMatchObject({ ok: true, value: { mcpServers: { start: true, approved: { sql: A } } } });
      expect(await mcpOf("started")).toEqual({ start: true, approved: { sql: A } });
      // An add that says off writes no key.
      const off = repo("off");
      await addRepo(options(), { path: off, mcp: { start: false, approved: { sql: A } } });
      expect(await mcpOf("off")).toBeUndefined();
    });
  });

  it("refuses a bad setup command and writes nothing", async () => {
    await seed();
    const before = readFileSync(reposFile(), "utf8");
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [], setup: "npm ci && npm run build" })).toMatchObject({ ok: false, error: { code: "invalid_request", message: "The setup command 'npm ci && npm run build' must be one command, with no &&, ||, ; or |." } });
    expect(readFileSync(reposFile(), "utf8")).toBe(before);
  });

  it("refuses a base branch that is no local branch, as addRepo does, and writes nothing", async () => {
    await seed();
    const before = readFileSync(reposFile(), "utf8");
    missingBranches = new Set(["origin/main", "refs/heads/main", "develop2"]);
    const refusal = async (baseBranch: string) => {
      const result = await updateRepo(options(), { repoId: "a", baseBranch, checks: [] });
      return result.ok ? "saved" : `${result.error.code}: ${result.error.message}`;
    };
    expect(await refusal("origin/main")).toBe("invalid_request: The base branch 'origin/main' is not a local branch of this repo. Use 'main' instead.");
    expect(await refusal("refs/heads/main")).toBe("invalid_request: The base branch 'refs/heads/main' is not a local branch of this repo. Use 'main' instead.");
    expect(await refusal("develop2")).toBe("invalid_request: The base branch 'develop2' is not a local branch of this repo. Pick one of its local branches.");
    expect(readFileSync(reposFile(), "utf8")).toBe(before);
  });

  it("names a repo folder that is gone instead of blaming git", async () => {
    await seed();
    rmSync(join(root, "a"), { recursive: true });
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [] })).toEqual({
      ok: false,
      error: { code: "invalid_request", message: `The repo folder '${join(root, "a")}' can't be found, so the base branch can't be checked. Put the folder back or remove the repo.` },
    });
  });

  it("keeps a repos.yaml with a bad base branch loadable", async () => {
    await seed();
    writeFileSync(reposFile(), readFileSync(reposFile(), "utf8").replace("base_branch: main", "base_branch: origin/main"));
    expect(await loadRepos({ tokamaHome: home })).toMatchObject({ ok: true, value: [{ id: "a", baseBranch: "origin/main" }, { id: "b" }] });
  });

  it("refuses what addRepo refuses, and writes nothing", async () => {
    await seed();
    const before = readFileSync(reposFile(), "utf8");
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "bad branch", checks: [] })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("base branch") } });
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "", checks: [] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: ["a && b"] })).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("no &&") } });
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: ["x".repeat(501)] })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(readFileSync(reposFile(), "utf8")).toBe(before);
  });

  it("answers not_found for an unknown id, also without a file, and never rewrites a broken file", async () => {
    expect(await updateRepo(options(), { repoId: "nope", baseBranch: "main", checks: [] })).toMatchObject({ ok: false, error: { code: "not_found" } });
    await seed();
    expect(await updateRepo(options(), { repoId: "nope", baseBranch: "main", checks: [] })).toMatchObject({ ok: false, error: { code: "not_found" } });
    writeFileSync(reposFile(), "format: 9\nrepos: []\n");
    expect(await updateRepo(options(), { repoId: "a", baseBranch: "main", checks: [] })).toMatchObject({ ok: false, error: { code: "invalid_config" } });
  });
});

describe("removeRepo", () => {
  it("removes the repo and leaves its folder alone", async () => {
    const path = repo("a", { "keep.txt": "x" });
    await addRepo(options(), { path });
    await addRepo(options(), { path: repo("b") });
    expect(await removeRepo(options(), "a")).toMatchObject({ ok: true, value: { id: "a", path } });
    expect(await ids()).toEqual(["b"]);
    expect(readFileSync(join(path, "keep.txt"), "utf8")).toBe("x");
    expect(statSync(reposFile()).mode & 0o777).toBe(0o600);
  });

  it("notes where the repo was, with its git dir, so Discard can still reach its items", async () => {
    const path = repo("a");
    mkdirSync(join(path, ".git"));
    await addRepo(options(), { path });
    expect((await removeRepo(options(), "a")).ok).toBe(true);
    expect(await loadRemovedRepos(home)).toEqual(new Map([["a", { path, worktreeFolder: ".tokama/wt", gitDir: join(path, ".git") }]]));
    expect(statSync(join(home, REMOVED_REPOS_FILE)).mode & 0o777).toBe(0o600);
    // A second removal keeps the first note.
    const other = repo("b");
    await addRepo(options(), { path: other });
    await removeRepo(options(), "b");
    expect([...(await loadRemovedRepos(home)).keys()]).toEqual(["a", "b"]);
  });

  it("notes a repo git can't read without its git dir", async () => {
    const path = repo("a");
    await addRepo(options(), { path });
    worktrees.delete(path);
    expect((await removeRepo(options(), "a")).ok).toBe(true);
    expect(await loadRemovedRepos(home)).toEqual(new Map([["a", { path, worktreeFolder: ".tokama/wt" }]]));
  });

  it("writes the note with a format version", async () => {
    await addRepo(options(), { path: repo("a") });
    await removeRepo(options(), "a");
    expect(JSON.parse(readFileSync(join(home, REMOVED_REPOS_FILE), "utf8"))).toMatchObject({ format: 1, repos: { a: { worktreeFolder: ".tokama/wt" } } });
  });

  it("keeps a note file it cannot use under another name, and the entries that are valid", async () => {
    const a = repo("a");
    await addRepo(options(), { path: a });
    await addRepo(options(), { path: repo("b") });
    await addRepo(options(), { path: repo("c") });
    await removeRepo(options(), "a");
    // One entry is damaged, another is fine.
    const damaged = JSON.stringify({ format: 1, repos: { a: { path: a, worktreeFolder: ".tokama/wt" }, broken: { path: 3 } } });
    writeFileSync(join(home, REMOVED_REPOS_FILE), damaged);
    expect((await removeRepo(options(), "b")).ok).toBe(true);
    expect([...(await loadRemovedRepos(home)).keys()]).toEqual(["a", "b"]);
    expect(readFileSync(`${join(home, REMOVED_REPOS_FILE)}.invalid`, "utf8")).toBe(damaged);
    // A file that is not JSON is kept whole, and the new note stands alone.
    writeFileSync(join(home, REMOVED_REPOS_FILE), "not json");
    expect((await removeRepo(options(), "c")).ok).toBe(true);
    expect([...(await loadRemovedRepos(home)).keys()]).toEqual(["c"]);
    expect(readFileSync(`${join(home, REMOVED_REPOS_FILE)}.invalid`, "utf8")).toBe("not json");
  });

  it("keeps the repo when the note file can't be read or written", async () => {
    const path = repo("a");
    await addRepo(options(), { path });
    // A folder stands where the note file goes: it can't be read, so no older note is taken for empty.
    mkdirSync(join(home, REMOVED_REPOS_FILE));
    expect(await removeRepo(options(), "a")).toMatchObject({ ok: false, error: { code: "write_failed" } });
    expect(await ids()).toEqual(["a"]);
  });

  it("answers not_found for an unknown id, also without a file", async () => {
    expect(await removeRepo(options(), "nope")).toEqual({ ok: false, error: { code: "not_found", message: "No repo has the id 'nope'." } });
    await addRepo(options(), { path: repo("a") });
    expect(await removeRepo(options(), "nope")).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("repoBranches", () => {
  it("lists the choices of an added repo, with its default first", async () => {
    extraBranches = ["develop", "main", "feature/receipt-tax"];
    originHead = "main";
    await addRepo(options(), { path: repo("orders-api", {}, "develop") });
    expect(await repoBranches(options(), "orders-api")).toEqual({
      ok: true,
      value: { defaultBranch: "main", branches: [{ name: "main", group: "default" }, { name: "develop", group: "usual" }, { name: "feature/receipt-tax", group: "other" }], more: 0 },
    });
  });

  it("gives an empty list when the folder is no repo any more, and not_found for an unknown id", async () => {
    const path = repo("orders-api");
    await addRepo(options(), { path });
    worktrees.delete(path);
    expect(await repoBranches(options(), "orders-api")).toEqual({ ok: true, value: { defaultBranch: undefined, branches: [], more: 0 } });
    expect(await repoBranches(options(), "nope")).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("suggestRepo", () => {
  it("suggests pnpm checks from package.json scripts and the pnpm lockfile", async () => {
    const path = repo("Orders_API", { "package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "eslint .", build: "tsc" } }), "pnpm-lock.yaml": "" }, "develop");
    expect(await suggestRepo(options(), path)).toEqual({
      ok: true,
      value: { path, displayPath: path.replace(root, "~"), gitRepo: true, hasCommits: true, branch: "develop", id: "orders-api", checks: ["pnpm test", "pnpm lint"], checksFrom: ["test", "lint"], setup: "pnpm install --frozen-lockfile", setupFrom: "pnpm-lock.yaml", defaultBranch: "develop", branches: [{ name: "develop", group: "default" }], moreBranches: 0, firstCommit: undefined, fallbackCheck: undefined, fallbackFromPackage: false, problem: undefined },
    });
  });

  it.each([
    ["package-lock.json", "npm ci"],
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["go.mod", "go mod download"],
    ["Orders.sln", "dotnet restore"],
    ["src.csproj", "dotnet restore"],
  ])("suggests a setup command from %s in the top folder", async (file, command) => {
    const path = repo("app", { [file]: "" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { setup: command, setupFrom: file } });
  });

  it("suggests no setup command with two kinds of file, with none, or with the file only in a subfolder", async () => {
    const cases: Record<string, string>[] = [{ "pnpm-lock.yaml": "", "package-lock.json": "" }, { "go.mod": "", "Orders.sln": "" }, {}, { "sub/package-lock.json": "" }];
    for (const [index, files] of cases.entries()) {
      const result = await suggestRepo(options(), repo(`app${index}`, files));
      expect(result).toMatchObject({ ok: true, value: { setup: undefined, setupFrom: undefined } });
    }
  });

  it("suggests the yarn command by the lockfile's version: --immutable for Yarn 2 and later, --frozen-lockfile for Yarn 1", async () => {
    const berry = repo("berry", { "yarn.lock": "__metadata:\n  version: 8\n" });
    expect(await suggestRepo(options(), berry)).toMatchObject({ ok: true, value: { setup: "yarn install --immutable", setupFrom: "yarn.lock" } });
    const classic = repo("classic", { "yarn.lock": "# yarn lockfile v1\n" });
    expect(await suggestRepo(options(), classic)).toMatchObject({ ok: true, value: { setup: "yarn install --frozen-lockfile", setupFrom: "yarn.lock" } });
  });

  it("does not offer a project file whose name has invisible or direction characters", async () => {
    const path = repo("odd", { "Ord‮ers.sln": "" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { setup: undefined, setupFrom: undefined } });
  });

  it("counts two .sln or .csproj files as one kind", async () => {
    const path = repo("net", { "A.sln": "", "B.csproj": "" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { setup: "dotnet restore", setupFrom: "A.sln" } });
  });

  it("writes the home folder as ~ also when home is given as a link to it", async () => {
    const path = repo("Linked_App");
    symlinkSync(root, join(tmpdir(), `tokama-home-link-${process.pid}`));
    const link = join(tmpdir(), `tokama-home-link-${process.pid}`);
    try {
      expect(await suggestRepo({ ...options(), home: link }, path)).toMatchObject({ ok: true, value: { displayPath: "~/Linked_App" } });
    } finally {
      rmSync(link, { force: true });
    }
  });

  it("suggests npm checks without a lockfile, and skips npm's placeholder test", async () => {
    const path = repo("web", { "package.json": JSON.stringify({ scripts: { test: "jest", lint: "eslint ." } }) });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { checks: ["npm test", "npm run lint"] } });
    writeFileSync(join(path, "package-lock.json"), "{}");
    writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { checks: [] } });
  });

  it("uses yarn with a yarn lockfile, and suggests nothing without package.json", async () => {
    const path = repo("y", { "package.json": JSON.stringify({ scripts: { test: "jest" } }), "yarn.lock": "" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { checks: ["yarn test"] } });
    expect(await suggestRepo(options(), repo("bare-files"))).toMatchObject({ ok: true, value: { checks: [] } });
  });

  it("offers node --check on the first entry file when there is no package.json", async () => {
    expect(await suggestRepo(options(), repo("js", { "index.js": "1", "main.js": "1" }))).toMatchObject({ ok: true, value: { checks: [], fallbackCheck: "node --check main.js" } });
    expect(await suggestRepo(options(), repo("js2", { "index.js": "1", "src/main.js": "1" }))).toMatchObject({ value: { fallbackCheck: "node --check src/main.js" } });
    expect(await suggestRepo(options(), repo("js3", { "index.js": "1" }))).toMatchObject({ value: { fallbackCheck: "node --check index.js" } });
    expect((await suggestRepo(options(), repo("none", { "readme.md": "x" }))) as { value: { fallbackCheck: unknown } }).toMatchObject({ value: { fallbackCheck: undefined } });
  });

  it("offers node --check on the main file of package.json when it has no checks, and lists the branches", async () => {
    extraBranches = ["zeta", "develop", "main"];
    const path = repo("lib", { "package.json": JSON.stringify({ main: "src/main.js", scripts: { build: "tsc" } }), "src/main.js": "1" });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { checks: [], fallbackCheck: "node --check src/main.js", fallbackFromPackage: true, defaultBranch: "main", branches: [{ name: "main", group: "default" }, { name: "develop", group: "usual" }, { name: "zeta", group: "other" }] } });
    const hostile = repo("hostile", { "package.json": JSON.stringify({ main: "../x.js; rm -rf /" }) });
    expect(await suggestRepo(options(), hostile)).toMatchObject({ value: { fallbackCheck: undefined } });
  });

  it("offers no fallback with a package.json, or when package.json gives checks", async () => {
    expect(await suggestRepo(options(), repo("pkg", { "package.json": "{}", "index.js": "1" }))).toMatchObject({ value: { checks: [], fallbackCheck: undefined } });
    expect(await suggestRepo(options(), repo("pkg2", { "package.json": JSON.stringify({ scripts: { test: "jest" } }), "index.js": "1" }))).toMatchObject({ value: { fallbackCheck: undefined } });
  });

  it("makes the suggested id unique and reports a folder added already", async () => {
    const path = repo("api");
    await addRepo(options(), { path });
    expect(await suggestRepo(options(), repo("other/api"))).toMatchObject({ ok: true, value: { id: "api-2", problem: undefined } });
    expect(await suggestRepo(options(), path)).toMatchObject({ ok: true, value: { problem: "This folder is already added as 'api'." } });
  });

  it("tells a folder that isn't a git repo, and refuses a missing one", async () => {
    mkdirSync(join(root, "plain"));
    expect(await suggestRepo(options(), join(root, "plain"))).toMatchObject({
      ok: true,
      value: { gitRepo: false, branch: undefined, id: "plain", problem: "This folder isn't a git repo yet." },
    });
    expect(await suggestRepo(options(), join(root, "missing"))).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });
});
