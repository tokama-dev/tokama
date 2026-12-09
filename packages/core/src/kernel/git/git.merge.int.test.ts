import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProcessRunner, type ProcessRunner } from "../process/index.js";
import { MERGE_BASE_GIT_VERSION, createGit, type Git } from "./git.js";
import { gitAtLeast } from "./testing/installed-git.js";

// `mergeTreeChecked` against real git: the merge of an item's commit into a base branch that moved, made
// in a private folder of hashed objects and in the repo's own, and refused when they do not agree.

const SLOW = { timeout: 30_000 };

let root: string;
let home: string;
let repo: string;
let git: Git;
let runner: ProcessRunner;

async function plain(cwd: string, args: string[]): Promise<string> {
  const out: string[] = [];
  const stderr: string[] = [];
  const result = await createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }).run({
    command: { argv: ["git", "-c", "commit.gpgsign=false", ...args] },
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1" },
    stdout: { onLine: (line) => out.push(line) },
    stderr: { onLine: (line) => stderr.push(line) },
  });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.join("\n")}`);
  return out.join("\n");
}
const rev = async (...args: string[]) => (await plain(repo, args)).trim();
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.value;
};
const write = (path: string, text: string, where = repo) => {
  mkdirSync(join(where, path, ".."), { recursive: true });
  writeFileSync(join(where, path), text);
};
const objectFile = (id: string) => join(repo, ".git", "objects", id.slice(0, 2), id.slice(2));
function forge(id: string, type: string, content: string): void {
  const body = Buffer.from(content);
  rmSync(objectFile(id), { force: true });
  mkdirSync(join(objectFile(id), ".."), { recursive: true });
  writeFileSync(objectFile(id), deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}

async function init(where: string, ...extra: string[]) {
  mkdirSync(where, { recursive: true });
  await plain(where, ["init", "-q", "-b", "main", ...extra]);
  await plain(where, ["config", "user.name", "Test"]);
  await plain(where, ["config", "user.email", "test@example.com"]);
}

/** Commits the worktree on the current branch and returns the commit. */
async function commit(message: string, where = repo): Promise<string> {
  await plain(where, ["add", "-A"]);
  await plain(where, ["commit", "-q", "-m", message, "--allow-empty"]);
  return (await plain(where, ["rev-parse", "HEAD"])).trim();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-merge-")));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(home);
  runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  git = createGit({ runner });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const LINES = "1\n2\n3\n4\n5\n6\n7\n8\n";

/** A base commit, then the item's commit on it (on a branch) and the base branch's own commit on it. */
async function moved(files: Record<string, string>, onMain: () => void | Promise<void>, onItem: () => void | Promise<void>) {
  await init(repo);
  for (const [path, text] of Object.entries(files)) write(path, text);
  const base = await commit("base");
  await plain(repo, ["checkout", "-q", "-b", "item"]);
  await onItem();
  const item = await commit("item");
  await plain(repo, ["checkout", "-q", "main"]);
  await onMain();
  const main = await commit("main");
  return { base, item, main };
}

// Below git 2.40 `mergeTreeChecked` answers "unsupported" (the last describe of this file), so the
// two groups that merge for real need git 2.40.
const mergeBase = gitAtLeast(MERGE_BASE_GIT_VERSION);

describe.skipIf(!mergeBase)("mergeTreeChecked: an honest merge gives the tree git gives", () => {
  const shapes: Record<string, { files: Record<string, string>; main: () => void; item: () => void }> = {
    "a line on each side of one file": { files: { "f.txt": LINES }, main: () => write("f.txt", `${LINES}9\n`), item: () => write("f.txt", `0\n${LINES}`) },
    "different files, and a .gitattributes in a folder that neither side touches": {
      files: { ".gitattributes": "*.txt text\n", "quiet/.gitattributes": "*.bin binary\n", "quiet/q.bin": "q\n", "a.txt": "a\n", "b.txt": "b\n" },
      main: () => write("a.txt", "a2\n"),
      item: () => write("b.txt", "b2\n"),
    },
    "a rename on one side and an edit of the file on the other": {
      files: { "old.txt": LINES },
      main: () => write("old.txt", `${LINES}9\n`),
      item: () => {
        rmSync(join(repo, "old.txt"));
        write("new.txt", LINES);
      },
    },
    "a delete on one side and a new file on the other": { files: { "gone.txt": "gone\n", "keep.txt": "keep\n" }, main: () => rmSync(join(repo, "gone.txt")), item: () => write("added/deep/new.txt", "new\n") },
    "a mode change on one side": { files: { "run.sh": "echo\n", "doc.md": "doc\n" }, main: () => write("doc.md", "doc2\n"), item: () => chmodSync(join(repo, "run.sh"), 0o755) },
    "a symlink on one side": { files: { "a.txt": "a\n" }, main: () => write("a.txt", "a2\n"), item: () => symlinkSync("a.txt", join(repo, "link")) },
    "a file that becomes a folder on one side": { files: { "x": "x\n", "y.txt": "y\n" }, main: () => write("y.txt", "y2\n"), item: () => { rmSync(join(repo, "x")); write("x/inner.txt", "inner\n"); } },
    "an empty change on both sides": { files: { "a.txt": "a\n" }, main: () => undefined, item: () => undefined },
  };
  for (const [name, shape] of Object.entries(shapes)) {
    it(name, SLOW, async () => {
      const { base, item, main } = await moved(shape.files, shape.main, shape.item);
      const plainMerge = value(await git.mergeTree(repo, main, item, base));
      const checked = value(await git.mergeTreeChecked(repo, base, main, item));
      expect(plainMerge.clean).toBe(true);
      expect(checked).toEqual({ kind: "merged", tree: plainMerge.clean ? plainMerge.tree : "" });
    });
  }

  it("gives the tree `merge-tree` gives without a named base when the base branch only moved forward", SLOW, async () => {
    const { base, item, main } = await moved({ "f.txt": LINES }, () => write("f.txt", `${LINES}9\n`), () => write("f.txt", `0\n${LINES}`));
    const withoutBase = value(await git.mergeTree(repo, main, item));
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "merged", tree: withoutBase.clean ? withoutBase.tree : "" });
  });

  it("reports the conflicted paths of both merges, as `mergeTree` does", SLOW, async () => {
    const { base, item, main } = await moved({ "f.txt": "one\n", "g.txt": "g\n" }, () => write("f.txt", "main\n"), () => write("f.txt", "item\n"));
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "conflict", conflicts: ["f.txt"] });
  });

  it("merges in a SHA-256 repo", SLOW, async () => {
    repo = join(root, "sha256");
    await init(repo, "--object-format=sha256");
    write("f.txt", LINES);
    const base = await commit("base");
    await plain(repo, ["checkout", "-q", "-b", "item"]);
    write("f.txt", `0\n${LINES}`);
    const item = await commit("item");
    await plain(repo, ["checkout", "-q", "main"]);
    write("f.txt", `${LINES}9\n`);
    const main = await commit("main");
    expect(base).toHaveLength(64);
    const checked = value(await git.mergeTreeChecked(repo, base, main, item));
    expect(checked.kind).toBe("merged");
  });

  it("does not write a ref or touch the worktree, and leaves no private folder behind", SLOW, async () => {
    const { base, item, main } = await moved({ "f.txt": LINES }, () => write("f.txt", `${LINES}9\n`), () => write("f.txt", `0\n${LINES}`));
    // The private folder is the object folder that one call of git names; it is gone when the check returns.
    const folders = new Set<string>();
    const watching: ProcessRunner = {
      run: (request) => {
        const folder = request.env?.["GIT_OBJECT_DIRECTORY"];
        if (folder !== undefined) folders.add(folder);
        return runner.run(request);
      },
    };
    expect(value(await createGit({ runner: watching }).mergeTreeChecked(repo, base, main, item)).kind).toBe("merged");
    expect(folders.size).toBe(1);
    expect(existsSync([...folders][0]!)).toBe(false);
    expect(await rev("rev-parse", "HEAD")).toBe(main);
    expect(await rev("status", "--porcelain")).toBe("");
  });
});

describe.skipIf(!mergeBase)("mergeTreeChecked: objects that do not match their ids", () => {
  const setup = () => moved({ "src/auth.ts": "a\nb\nc\nd\ne\nf\ng\nh\n" }, () => write("src/auth.ts", "a\nb\nc\nVERIFY\nd\ne\nf\ng\nh\n"), () => write("src/auth.ts", "a\nb\nc\nd\ne\nf\ng\nh // tidy\n"));

  it("finds the base branch's blob that holds the base content", SLOW, async () => {
    const { base, item, main } = await setup();
    const blob = await rev("rev-parse", `${main}:src/auth.ts`);
    forge(blob, "blob", "a\nb\nc\nd\ne\nf\ng\nh\n");
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "forged", forged: [{ kind: "blob", id: blob, path: "src/auth.ts", why: "mismatch" }] });
  });

  it("finds a tree of the item's side", SLOW, async () => {
    const { base, item, main } = await setup();
    const itemTree = await rev("rev-parse", `${item}:src`);
    forge(itemTree, "tree", "");
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "forged", forged: [{ kind: "tree", id: itemTree, path: "src", why: "mismatch" }] });
  });

  it("finds the base's blob", SLOW, async () => {
    const { base, item, main } = await setup();
    const baseBlob = await rev("rev-parse", `${base}:src/auth.ts`);
    forge(baseBlob, "blob", "other\n");
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "forged", forged: [{ kind: "blob", id: baseBlob, path: "src/auth.ts", why: "mismatch" }] });
  });

  it("finds a commit that holds other content than its id names: the item's, the base branch's and the base", SLOW, async () => {
    const { base, item, main } = await setup();
    for (const [id, path] of [[item, "(new commit)"], [main, "(new commit)"], [base, "(base commit)"]] as const) {
      const real = readFileSync(objectFile(id));
      forge(id, "commit", (await plain(repo, ["cat-file", "commit", id])).replace(/\n\n[\s\S]*$/, "\n\nother"));
      expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "forged", forged: [{ kind: "commit", id, path, why: "mismatch" }] });
      rmSync(objectFile(id));
      writeFileSync(objectFile(id), real);
    }
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "merged" });
  });

  it("finds another content stored ahead of time under the id of what the merge makes: the merged file and the merged tree", SLOW, async () => {
    const { base, item, main } = await setup();
    const honest = value(await git.mergeTree(repo, main, item, base));
    if (!honest.clean) throw new Error("expected a clean merge");
    const mergedBlob = await rev("rev-parse", `${honest.tree}:src/auth.ts`);
    const real = readFileSync(objectFile(mergedBlob));
    forge(mergedBlob, "blob", "a\nb\nc\nd\ne\nf\ng\nh // tidy\n");
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "forged", forged: [{ kind: "blob", id: mergedBlob, path: "(merged object)", why: "mismatch" }] });
    rmSync(objectFile(mergedBlob));
    writeFileSync(objectFile(mergedBlob), real);
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "merged", tree: honest.tree });
    forge(honest.tree, "tree", "");
    // Either the repo's own merge fails on the forged tree (the two merges differ) or the hash of the result finds it.
    const found = value(await git.mergeTreeChecked(repo, base, main, item));
    expect(["forged", "differs"]).toContain(found.kind);
    if (found.kind === "forged") expect(found.forged).toContainEqual({ kind: "tree", id: honest.tree, path: "(merged tree)", why: "mismatch" });
  });

  it("finds an object that is gone", SLOW, async () => {
    const { base, item, main } = await setup();
    const blob = await rev("rev-parse", `${item}:src/auth.ts`);
    rmSync(objectFile(blob));
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "forged", forged: [{ kind: "blob", id: blob, why: "missing" }] });
  });

  it("refuses an item commit that is not made on the base commit, and one with two parents", SLOW, async () => {
    const { base, item, main } = await setup();
    expect(value(await git.mergeTreeChecked(repo, main, main, item))).toEqual({ kind: "other-parent" });
    expect(value(await git.mergeTreeChecked(repo, base, main, item))).toMatchObject({ kind: "merged" });
    await plain(repo, ["checkout", "-q", "-b", "twice", item]);
    const twoParents = (await rev("commit-tree", `${item}^{tree}`, "-p", base, "-p", main, "-m", "two")).trim();
    expect(value(await git.mergeTreeChecked(repo, base, main, twoParents))).toEqual({ kind: "other-parent" });
    const noParent = (await rev("commit-tree", `${item}^{tree}`, "-m", "root")).trim();
    expect(value(await git.mergeTreeChecked(repo, base, main, noParent))).toEqual({ kind: "other-parent" });
  });

  it("finds two merges that differ: the repo's own folder changes after the objects were hashed", SLOW, async () => {
    const { base, item, main } = await setup();
    const blob = await rev("rev-parse", `${main}:src/auth.ts`);
    let forged = false;
    // The first `merge-tree` starts after the hash check: another copy is stored then, as a second writer to `.git` can.
    const racing: ProcessRunner = {
      run: (request) => {
        if ("argv" in request.command && request.command.argv.includes("merge-tree") && !forged) {
          forged = true;
          forge(blob, "blob", "a\nb\nc\nd\ne\nf\ng\nh\n");
        }
        return runner.run(request);
      },
    };
    expect(value(await createGit({ runner: racing }).mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "differs" });
    expect(forged).toBe(true);
  });

  it("refuses a revision that is an option", SLOW, async () => {
    const { base, item } = await setup();
    expect(await git.mergeTreeChecked(repo, base, "--help", item)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
    expect(await git.mergeTreeChecked(repo, "--output=x", item, item)).toMatchObject({ ok: false, error: { reason: "invalid-argument" } });
  });
});

describe("mergeTreeChecked: a git older than 2.40", () => {
  it("says so and reads nothing", SLOW, async () => {
    const { base, item, main } = await moved({ "f.txt": LINES }, () => write("f.txt", `${LINES}9\n`), () => write("f.txt", `0\n${LINES}`));
    const spawned: string[][] = [];
    const counting: ProcessRunner = { run: (request) => ("argv" in request.command ? (spawned.push([...request.command.argv]), runner.run(request)) : runner.run(request)) };
    // A git that says it is 2.39 (the wrapper puts options before the command, so `--version` is looked for in every argument).
    const script = join(root, "git-2.39");
    writeFileSync(script, '#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "--version" ] && { echo "git version 2.39.5"; exit 0; }; done\nexec git "$@"\n');
    chmodSync(script, 0o755);
    expect(value(await createGit({ runner: counting, gitPath: script }).mergeTreeChecked(repo, base, main, item))).toEqual({ kind: "unsupported" });
    expect(spawned.some((argv) => argv.includes("merge-tree") || argv.includes("cat-file"))).toBe(false);
  });
});
