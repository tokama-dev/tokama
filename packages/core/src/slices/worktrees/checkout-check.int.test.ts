import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import { differingFiles } from "./checkout-check.js";

const SLOW = { timeout: 30_000 };

let root: string;
let repo: string;
let git: Git;
let home: string;
let first: string;
let second: string;

async function plain(...args: string[]): Promise<string> {
  const out: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  const result = await runner.run({
    command: { argv: ["git", ...args] },
    cwd: repo,
    env: { GIT_CONFIG_NOSYSTEM: "1" },
    stdout: { onLine: (line) => out.push(line) },
  });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.join("\n").trim();
}

/** The files that differ between `from` and `to` as the checkout holds them now (the checkout is at `to`). */
const check = async (from = first, to = second) => {
  const result = await differingFiles(git, repo, from, to);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const differ = async (from = first, to = second) => (await check(from, to)).differing;

/** Commits the files (a null removes one) and returns the commit; the checkout is then at it. */
async function commit(files: Record<string, string | null>): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) unlinkSync(join(repo, path));
    else {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  }
  await plain("add", "-A");
  await plain("commit", "-q", "-m", "change");
  return plain("rev-parse", "HEAD");
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-checkout-check-")));
  home = join(root, "home");
  repo = join(root, "orders-api");
  mkdirSync(home);
  mkdirSync(repo);
  await plain("init", "-q", "-b", "main");
  await plain("config", "user.name", "Test");
  await plain("config", "user.email", "test@example.com");
  await plain("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "one\n");
  await plain("add", "-A");
  await plain("commit", "-q", "-m", "first");
  first = await plain("rev-parse", "HEAD");
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "out"));
  writeFileSync(join(repo, "a.txt"), "two\n");
  writeFileSync(join(repo, "src", "b.txt"), "b\n");
  writeFileSync(join(repo, "out", "x.txt"), "x\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n");
  symlinkSync("a.txt", join(repo, "link"));
  await plain("add", "-A");
  await plain("commit", "-q", "-m", "second");
  second = await plain("rev-parse", "HEAD");
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ancestryProven", () => {
  it("proves an ancestor and the same commit, and not a commit on another branch", SLOW, async () => {
    await plain("checkout", "-q", "-b", "side", first);
    const side = await commit({ "side.txt": "side\n" });
    expect(await git.ancestryProven(repo, first, second)).toEqual({ ok: true, value: { kind: "proved" } });
    expect(await git.ancestryProven(repo, second, second)).toEqual({ ok: true, value: { kind: "proved" } });
    expect(await git.ancestryProven(repo, side, second)).toEqual({ ok: true, value: { kind: "broken" } });
  });
});

describe("differingFiles", () => {
  it("finds nothing when the checkout holds what the move wrote", SLOW, async () => {
    expect(await check()).toEqual({ differing: [], unreadable: [] });
  });

  it("names a changed file, a file in a folder, and a link that holds other content, sorted", SLOW, async () => {
    writeFileSync(join(repo, "a.txt"), "forged\n");
    writeFileSync(join(repo, "src", "b.txt"), "forged\n");
    unlinkSync(join(repo, "link"));
    symlinkSync("../elsewhere", join(repo, "link"));
    expect(await differ()).toEqual(["a.txt", "link", "src/b.txt"]);
  });

  it("names a file that is gone and a link replaced by a file", SLOW, async () => {
    unlinkSync(join(repo, "run.sh"));
    unlinkSync(join(repo, "link"));
    writeFileSync(join(repo, "link"), "a.txt");
    expect(await differ()).toEqual(["link", "run.sh"]);
  });

  it("lists a file that cannot be read apart, and checks the others", SLOW, async () => {
    if (process.getuid?.() === 0) return;
    chmodSync(join(repo, "a.txt"), 0o000);
    writeFileSync(join(repo, "src", "b.txt"), "forged\n");
    expect(await check()).toEqual({ differing: ["src/b.txt"], unreadable: ["a.txt"] });
    chmodSync(join(repo, "a.txt"), 0o644);
  });

  describe("line ends and rewrites that git makes", () => {
    it("takes a text file written with CRLF as equal, also when the blob holds mixed line ends", SLOW, async () => {
      await plain("config", "core.autocrlf", "true");
      writeFileSync(join(repo, "a.txt"), "two\r\n");
      expect(await differ()).toEqual([]);
      const mixed = await commit({ ".gitattributes": "mixed.txt text eol=crlf\n", "mixed.txt": "a\r\nb\nc\n" });
      writeFileSync(join(repo, "mixed.txt"), "a\r\nb\r\nc\r\n");
      expect(await differ(second, mixed)).toEqual([]);
      writeFileSync(join(repo, "mixed.txt"), "forged\r\n");
      expect(await differ(second, mixed)).toEqual(["mixed.txt"]);
    });

    it("takes an expanded $Id$ (ident) as equal and other content as different", SLOW, async () => {
      const third = await commit({ ".gitattributes": "*.id ident\n", "x.id": "$Id$\n" });
      writeFileSync(join(repo, "x.id"), "$Id: 1234567890123456789012345678901234567890 $\n");
      expect(await differ(second, third)).toEqual([]);
      writeFileSync(join(repo, "x.id"), "$Id: 1234567890123456789012345678901234567890 $\nforged\n");
      expect(await differ(second, third)).toEqual(["x.id"]);
    });

    it("takes a file in another encoding (working-tree-encoding) as equal and other content as different", SLOW, async () => {
      writeFileSync(join(repo, ".gitattributes"), "*.u16 working-tree-encoding=UTF-16LE\n");
      writeFileSync(join(repo, "x.u16"), Buffer.from("café\n", "utf16le"));
      await plain("add", "-A");
      await plain("commit", "-q", "-m", "encoded");
      const third = await plain("rev-parse", "HEAD");
      expect(await differ(second, third)).toEqual([]);
      writeFileSync(join(repo, "x.u16"), Buffer.from("forged\n", "utf16le"));
      expect(await differ(second, third)).toEqual(["x.u16"]);
    });
  });

  describe("a sparse checkout", () => {
    it("leaves out the files git did not write, and still names a forged one it did", SLOW, async () => {
      await plain("sparse-checkout", "set", "--cone", "src");
      expect(await differ()).toEqual([]);
      writeFileSync(join(repo, "a.txt"), "forged\n");
      expect(await differ()).toEqual(["a.txt"]);
    });
  });

  describe("a skip-worktree flag with no sparse checkout", () => {
    it("names a forged file that git wrote although its index entry is flagged skip-worktree", SLOW, async () => {
      await plain("update-index", "--skip-worktree", "src/b.txt");
      writeFileSync(join(repo, "src", "b.txt"), "forged\n");
      expect(await differ()).toEqual(["src/b.txt"]);
    });

    it("names a file that is gone when it is only assume-unchanged", SLOW, async () => {
      await plain("update-index", "--assume-unchanged", "run.sh");
      unlinkSync(join(repo, "run.sh"));
      expect(await differ()).toEqual(["run.sh"]);
    });
  });

  // An agent that can write the shared `.git` may also change which attributes the checkout has, to make the check skip the file it forged.
  describe("attributes that an agent could use to hide a forged file", () => {
    it("names a forged file and a forged .gitattributes that gives both a filter", SLOW, async () => {
      const third = await commit({ ".gitattributes": "*.md text\n", "src/b.txt": "b2\n" });
      writeFileSync(join(repo, ".gitattributes"), ".gitattributes filter=nodriver\nsrc/b.txt filter=nodriver\n");
      writeFileSync(join(repo, "src", "b.txt"), "forged\n");
      expect(await differ(second, third)).toEqual([".gitattributes", "src/b.txt"]);
    });

    it("names a forged file when the item's own .gitattributes gives it a filter, ident or encoding that nothing defines", SLOW, async () => {
      for (const line of ["src/b.txt filter=nodriver", "src/b.txt ident", "src/b.txt working-tree-encoding=UTF-8"]) {
        const base = await plain("rev-parse", "HEAD");
        const next = await commit({ ".gitattributes": `${line}\n`, "src/b.txt": `${line}\n` });
        writeFileSync(join(repo, "src", "b.txt"), "forged\n");
        expect(await differ(base, next)).toEqual(["src/b.txt"]);
      }
    });

    it("names a forged file when the engineer's global attributes file gives it a filter that nothing defines", SLOW, async () => {
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "attributes"), "src/b.txt filter=nodriver\n");
      writeFileSync(join(repo, "src", "b.txt"), "forged\n");
      expect(await differ()).toEqual(["src/b.txt"]);
    });

    it("does not compare a file that a filter of the engineer's global config writes", SLOW, async () => {
      writeFileSync(join(home, ".gitconfig"), '[filter "upper"]\n\tsmudge = tr a-z A-Z\n');
      const third = await commit({ ".gitattributes": "*.up filter=upper\n", "x.up": "hello\n" });
      writeFileSync(join(repo, "x.up"), "HELLO\n");
      expect(await differ(second, third)).toEqual([]);
    });
  });
});
