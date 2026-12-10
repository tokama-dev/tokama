import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createGit, type CrlfConfig, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import { differingFiles } from "./checkout-check.js";

const SLOW = { timeout: 30_000 };
/** A config read that names no file and excuses nothing by config. */
const NO_CONFIG: CrlfConfig = { crlf: false, attributesFile: undefined, included: [] };

/** Whether the file system of the temporary folder treats two names that differ only in case as one file (the default on macOS). */
const caseInsensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), "tokama-case-probe-"));
  try {
    writeFileSync(join(probe, "probe.txt"), "");
    return existsSync(join(probe, "PROBE.TXT"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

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
const check = async (from = first, to = second, config?: CrlfConfig | null) => {
  const read = config === undefined ? await git.crlfFromConfig(repo) : undefined;
  const result = await differingFiles(git, repo, from, to, config === undefined ? (read!.ok ? read!.value : null) : config);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const differ = async (from = first, to = second, config?: CrlfConfig | null) => (await check(from, to, config)).differing;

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

// The repo every test starts from (two commits) is made once per file and copied: it costs eleven
// git processes, the copy none. Git refreshes the copied index on first use. The link keeps its
// relative target (verbatimSymlinks), so it still points into the copy.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "tokama-checkout-check-seed-")));
  home = join(seedRoot, "home");
  repo = join(seedRoot, "orders-api");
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
}, SLOW.timeout);
afterAll(() => {
  rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-checkout-check-")));
  home = join(root, "home");
  repo = join(root, "orders-api");
  mkdirSync(home);
  cpSync(join(seedRoot, "orders-api"), repo, { recursive: true, verbatimSymlinks: true });
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home, GIT_CONFIG_NOSYSTEM: "1" } }) });
  // The config read resolves `~` and the default attributes file from the HOME of the process, which git gets too.
  vi.stubEnv("HOME", home);
}, SLOW.timeout);
afterEach(() => {
  vi.unstubAllEnvs();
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

  // Names that are not UTF-8 can only be made on Linux (macOS refuses them).
  describe.skipIf(process.platform === "darwin")("names that are not UTF-8", () => {
    const rawPath = (...parts: (string | number[])[]) => Buffer.concat(parts.map((part, at) => Buffer.concat([Buffer.from(at === 0 ? `${repo}/` : "/"), Buffer.from(part)])));
    /** Commits `ff/x.sh` and `fe/y.txt` (the two folders both read as U+FFFD) and returns the commit before. */
    async function commitRaw(): Promise<string> {
      const before = second;
      for (const [dir, file, text] of [[0xff, "x.sh", "run\n"], [0xfe, "y.txt", "y\n"]] as const) {
        mkdirSync(rawPath([dir]));
        writeFileSync(rawPath([dir], file), text);
      }
      await plain("add", "-A");
      await plain("commit", "-q", "-m", "raw names");
      return before;
    }

    it("finds nothing when the checkout holds what the move wrote", SLOW, async () => {
      const before = await commitRaw();
      expect(await check(before, await plain("rev-parse", "HEAD"))).toEqual({ differing: [], unreadable: [] });
    });

    it("warns for a forged file under such a name, a file that is gone, and a name that only reads the same", SLOW, async () => {
      const before = await commitRaw();
      const to = await plain("rev-parse", "HEAD");
      writeFileSync(rawPath([0xff], "x.sh"), "forged\n");
      expect((await check(before, to)).unreadable).toEqual(["�/x.sh"]);
      writeFileSync(rawPath([0xff], "x.sh"), "run\n");
      // `fe/x.sh` holds the right bytes, but the file the tree names is `ff/x.sh`, which is gone.
      mkdirSync(rawPath([0xfe]), { recursive: true });
      writeFileSync(rawPath([0xfe], "x.sh"), "run\n");
      unlinkSync(rawPath([0xff], "x.sh"));
      expect((await check(before, to)).unreadable).toEqual(["�/x.sh"]);
    });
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

  describe("a file that git writes other than the blob holds", () => {
    /** Stores the bytes as a blob exactly as given (no line-end or attribute conversion) and returns its id. */
    async function rawBlob(content: string): Promise<string> {
      writeFileSync(join(root, "blob"), content);
      return plain("hash-object", "-w", "--no-filters", join(root, "blob"));
    }
    /** Commits blobs that are put in the index as they are, then lets git write them: the checkout goes to `before` and back. */
    async function commitRaw(entries: Record<string, string>): Promise<string> {
      const before = await plain("rev-parse", "HEAD");
      for (const [path, id] of Object.entries(entries)) await plain("update-index", "--add", "--cacheinfo", `100644,${id},${path}`);
      await plain("commit", "-q", "-m", "raw");
      const after = await plain("rev-parse", "HEAD");
      await plain("checkout", "-q", before);
      await plain("checkout", "-q", after);
      return after;
    }

    describe("core.symlinks=false", () => {
      beforeEach(async () => {
        await plain("checkout", "-q", first);
        await plain("config", "core.symlinks", "false");
        await plain("checkout", "-q", second);
      });

      it("takes a link that git wrote as a file with the link's text as equal, and other text as different", SLOW, async () => {
        expect(lstatSync(join(repo, "link")).isFile()).toBe(true);
        expect(readFileSync(join(repo, "link"), "utf8")).toBe("a.txt");
        expect(await check()).toEqual({ differing: [], unreadable: [] });
        writeFileSync(join(repo, "link"), "../elsewhere");
        expect(await differ()).toEqual(["link"]);
      });

      it("names a link that is a real link holding other content, and a link that is gone", SLOW, async () => {
        unlinkSync(join(repo, "link"));
        symlinkSync("../elsewhere", join(repo, "link"));
        expect(await differ()).toEqual(["link"]);
        unlinkSync(join(repo, "link"));
        expect(await differ()).toEqual(["link"]);
      });
    });

    it("names a link that is a file with the link's text when links are written as links", SLOW, async () => {
      unlinkSync(join(repo, "link"));
      writeFileSync(join(repo, "link"), "a.txt");
      expect(await differ()).toEqual(["link"]);
    });

    describe("paths that differ only in case", () => {
      // `add` cannot make two such paths on a case-insensitive file system, so the index is written directly.
      async function collide(): Promise<string> {
        await plain("config", "core.ignorecase", "false");
        return commitRaw({ "Case.txt": await rawBlob("upper\n"), "case.txt": await rawBlob("lower\n") });
      }

      it("takes the one file of two paths as equal when it holds either blob, and other content as different", SLOW, async (context) => {
        if (!caseInsensitive) context.skip("the file system of the temporary folder is case-sensitive");
        const third = await collide();
        expect(readdirSync(repo).filter((name) => name.toLowerCase() === "case.txt")).toHaveLength(1);
        expect(await differ(second, third)).toEqual([]);
        writeFileSync(join(repo, "Case.txt"), "forged\n");
        expect(await differ(second, third)).toEqual(["Case.txt", "case.txt"]);
      });

      it("names a file that holds the blob of the other path when the two are two files", SLOW, async (context) => {
        if (caseInsensitive) context.skip("the file system of the temporary folder is case-insensitive");
        const third = await collide();
        expect(await differ(second, third)).toEqual([]);
        writeFileSync(join(repo, "Case.txt"), "lower\n");
        expect(await differ(second, third)).toEqual(["Case.txt"]);
      });
    });

    describe("mixed line ends under eol=crlf", () => {
      let crlf: string;
      let third: string;
      let blob: string;
      beforeEach(async () => {
        crlf = await commit({ ".gitattributes": "* text eol=crlf\n" });
        blob = await rawBlob("a\r\nb\nc\n");
        expect(await plain("cat-file", "-s", blob)).toBe("7");
        third = await commitRaw({ "mixed.txt": blob });
      });

      it("takes the file git wrote, with all lines CRLF, as equal", SLOW, async () => {
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe("a\r\nb\r\nc\r\n");
        expect(await differ(crlf, third)).toEqual([]);
      });

      it("names a file that holds other content, also with CRLF lines", SLOW, async () => {
        for (const forged of ["forged\r\n", "a\r\nb\r\nc\r\nmore\r\n", "a\nb\nc\n"]) {
          writeFileSync(join(repo, "mixed.txt"), forged);
          expect(await differ(crlf, third)).toEqual(["mixed.txt"]);
        }
      });

      it("names a file when the object behind the blob id is forged, whatever the file holds", SLOW, async () => {
        // The loose object of the blob holds other bytes, and the file is what git writes from them: the bytes do not hash to the id, so nothing excuses the file.
        const object = join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2));
        const bytes = Buffer.from("x\r\ny\nz\n");
        chmodSync(object, 0o644);
        writeFileSync(object, deflateSync(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])));
        writeFileSync(join(repo, "mixed.txt"), "x\r\ny\r\nz\r\n");
        expect(await differ(crlf, third)).toEqual(["mixed.txt"]);
      });
    });

    describe("mixed line ends where git leaves the blob as it is", () => {
      const mixedBlob = "a\r\nb\nc\n";
      /** What a forger writes: the blob with CR before each lone LF, which only eol=crlf makes git write. */
      const converted = "a\r\nb\r\nc\r\n";
      const setup = async (attributes: string | null): Promise<[string, string]> => {
        const base = attributes === null ? await plain("rev-parse", "HEAD") : await commit({ ".gitattributes": attributes });
        return [base, await commitRaw({ "mixed.txt": await rawBlob(mixedBlob) })];
      };

      it("takes the file git wrote, unchanged, as equal, and names the converted copy, with no attribute", SLOW, async () => {
        const [base, third] = await setup(null);
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        expect(await differ(base, third)).toEqual([]);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under text=auto with eol=crlf, which leaves a mixed blob as it is", SLOW, async () => {
        const [base, third] = await setup("* text=auto eol=crlf\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        expect(await differ(base, third)).toEqual([]);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under core.autocrlf=true", SLOW, async () => {
        await plain("config", "core.autocrlf", "true");
        const [base, third] = await setup(null);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("takes the file git wrote with CRLF under `* text` and core.eol=crlf as equal, and names other content", SLOW, async () => {
        await plain("config", "core.eol", "crlf");
        const [base, third] = await setup("* text\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
        expect(await differ(base, third)).toEqual([]);
        writeFileSync(join(repo, "mixed.txt"), "forged\r\n");
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("takes the file git wrote with CRLF under `* text` and core.autocrlf=true as equal, and names other content", SLOW, async () => {
        await plain("config", "core.autocrlf", "true");
        const [base, third] = await setup("* text\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
        expect(await differ(base, third)).toEqual([]);
        writeFileSync(join(repo, "mixed.txt"), "forged\r\n");
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("takes the file as equal under `* text` and core.eol=crlf with core.autocrlf=false", SLOW, async () => {
        await plain("config", "core.eol", "crlf");
        await plain("config", "core.autocrlf", "false");
        const [base, third] = await setup("* text\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
        expect(await differ(base, third)).toEqual([]);
      });

      it("names the converted copy under `* text` with core.eol=crlf and core.autocrlf=input, where git leaves the blob as it is", SLOW, async () => {
        await plain("config", "core.eol", "crlf");
        await plain("config", "core.autocrlf", "input");
        const [base, third] = await setup("* text\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        expect(await differ(base, third)).toEqual([]);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under core.eol=crlf with no text attribute (the forged heredoc)", SLOW, async () => {
        await plain("config", "core.eol", "crlf");
        const [base, third] = await setup(null);
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under `* text eol=lf` and core.eol=crlf", SLOW, async () => {
        await plain("config", "core.eol", "crlf");
        const [base, third] = await setup("* text eol=lf\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under `* text=auto` and core.autocrlf=true", SLOW, async () => {
        await plain("config", "core.autocrlf", "true");
        const [base, third] = await setup("* text=auto\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy under `* text` when core.eol is the quoted value \"crlf \", which git does not read as crlf", SLOW, async () => {
        writeFileSync(join(home, ".gitconfig"), '[core]\n\teol = "crlf "\n');
        const [base, third] = await setup("* text\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        expect(await git.crlfFromConfig(repo)).toEqual({ ok: true, value: expect.objectContaining({ crlf: false }) });
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy when the config that excuses it was read after the merge, from an included tracked file the merge rewrote", SLOW, async () => {
        await commit({ ".gitconfig": "[user]\n\tname = Test\n" });
        await plain("config", "include.path", "../.gitconfig");
        const base = await commit({ ".gitattributes": "* text\n" });
        const before = await git.crlfFromConfig(repo);
        expect(before).toEqual({ ok: true, value: expect.objectContaining({ crlf: false }) });
        // The move rewrites the included file to turn autocrlf on, and git writes the mixed blob as it is (the old config was read).
        for (const [path, id] of [[".gitconfig", await rawBlob("[core]\n\tautocrlf = true\n")], ["mixed.txt", await rawBlob(mixedBlob)]] as const) {
          await plain("update-index", "--add", "--cacheinfo", `100644,${id},${path}`);
        }
        await plain("commit", "-q", "-m", "raw");
        const third = await plain("rev-parse", "HEAD");
        await plain("reset", "-q", "--hard", base);
        await plain("checkout", "-q", third);
        expect(await git.crlfFromConfig(repo)).toEqual({ ok: true, value: expect.objectContaining({ crlf: true }) });
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third, before.ok ? before.value : null)).toEqual(["mixed.txt"]);
      });

      describe("core.attributesFile", () => {
        /** The base commit tracks `rules` (empty) and config names it; the item then adds the mixed blob, and rewrites `rules` when `change` is set. */
        const attributesSetup = async (named: string, change: boolean): Promise<[string, string]> => {
          const base = await commit({ rules: change ? "" : "* text eol=crlf\n" });
          await plain("config", "core.attributesFile", named);
          const files: Record<string, string> = { "mixed.txt": await rawBlob(mixedBlob) };
          if (change) {
            files["rules"] = await rawBlob("* text eol=crlf\n");
            // The file in the checkout matches the commit, so that git can move between the two commits.
            writeFileSync(join(repo, "rules"), "* text eol=crlf\n");
          }
          return [base, await commitRaw(files)];
        };

        it("gives no excuse for the converted file when the item changes the tracked file the config names", SLOW, async () => {
          const [base, third] = await attributesSetup("rules", true);
          // git wrote the blob with the attributes that held before the move; the forger writes the copy the new attributes would give.
          expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
          writeFileSync(join(repo, "mixed.txt"), converted);
          // Without the named file in the config read, the forged copy is excused, so the rule is what names it.
          expect(await differ(base, third, NO_CONFIG)).toEqual([]);
          expect(await git.crlfFromConfig(repo)).toEqual({ ok: true, value: expect.objectContaining({ crlf: false, attributesFile: join(repo, "rules") }) });
          expect(await differ(base, third)).toEqual(["mixed.txt"]);
        });

        it("gives no excuse when the item changes a link that is a folder on the way to the named file", SLOW, async () => {
          symlinkSync("a1", join(repo, "zl"));
          mkdirSync(join(repo, "a1"));
          mkdirSync(join(repo, "b1"));
          const before = await commit({ "a1/rules": "", "b1/rules": "* text eol=crlf\n" });
          await plain("config", "core.attributesFile", join(repo, "zl", "rules"));
          const read = await git.crlfFromConfig(repo);
          await plain("update-index", "--add", "--cacheinfo", `100644,${await rawBlob(mixedBlob)},mixed.txt`);
          await plain("update-index", "--add", "--cacheinfo", `120000,${await rawBlob("b1")},zl`);
          await plain("commit", "-q", "-m", "raw");
          const third = await plain("rev-parse", "HEAD");
          await plain("reset", "-q", "--hard", before);
          await plain("checkout", "-q", third);
          expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
          writeFileSync(join(repo, "mixed.txt"), converted);
          // The link now leads to the file with the attributes: the forged copy is excused unless the changed link is seen.
          expect(await differ(before, third, NO_CONFIG)).toEqual([]);
          expect(await differ(before, third, read.ok ? read.value : null)).toEqual(["mixed.txt"]);
        });

        it("gives no excuse when the item changes a tracked file that an include names, which sets core.attributesFile", SLOW, async () => {
          const base = await commit({ ".gitconfig": "[user]\n\tname = Test\n", rules: "" });
          await plain("config", "include.path", "../.gitconfig");
          const read = await git.crlfFromConfig(repo);
          expect(read).toEqual({ ok: true, value: expect.objectContaining({ included: expect.arrayContaining([join(repo, ".gitconfig")]) }) });
          for (const [path, id] of [[".gitconfig", await rawBlob(`[core]\n\tattributesFile = ${join(repo, "rules")}\n`)], ["rules", await rawBlob("* text eol=crlf\n")], ["mixed.txt", await rawBlob(mixedBlob)]] as const) {
            await plain("update-index", "--add", "--cacheinfo", `100644,${id},${path}`);
          }
          await plain("commit", "-q", "-m", "raw");
          const third = await plain("rev-parse", "HEAD");
          await plain("reset", "-q", "--hard", base);
          await plain("checkout", "-q", third);
          writeFileSync(join(repo, "mixed.txt"), converted);
          // After the merge the included file names the rules, so the forged copy is excused unless the included file is seen as changed.
          expect(await differ(base, third, NO_CONFIG)).toEqual([]);
          expect(await differ(base, third, read.ok ? read.value : null)).toEqual(["mixed.txt"]);
        });

        it("reads an include of an included file against its own folder, and an includeIf path", SLOW, async () => {
          mkdirSync(join(repo, "cfg"));
          writeFileSync(join(repo, "cfg", "outer"), "[include]\n\tpath = inner\n");
          writeFileSync(join(repo, "cfg", "inner"), "[core]\n\teol = lf\n");
          await plain("config", "include.path", "../cfg/outer");
          await plain("config", "includeIf.gitdir:/nowhere/.path", "../cfg/other");
          const read = await git.crlfFromConfig(repo);
          expect(read).toEqual({
            ok: true,
            value: expect.objectContaining({ included: expect.arrayContaining([join(repo, "cfg", "outer"), join(repo, "cfg", "inner"), join(repo, "cfg", "other")]) }),
          });
        });

        it("gives no excuse when the item changes the file that the default attributes file under HOME links to", SLOW, async () => {
          mkdirSync(join(home, ".config", "git"), { recursive: true });
          symlinkSync(join(repo, "rules"), join(home, ".config", "git", "attributes"));
          const base = await commit({ rules: "" });
          const read = await git.crlfFromConfig(repo);
          expect(read).toEqual({ ok: true, value: expect.objectContaining({ attributesFile: join(home, ".config", "git", "attributes") }) });
          writeFileSync(join(repo, "rules"), "* text eol=crlf\n");
          const third = await commitRaw({ rules: await rawBlob("* text eol=crlf\n"), "mixed.txt": await rawBlob(mixedBlob) });
          writeFileSync(join(repo, "mixed.txt"), converted);
          expect(await differ(base, third, NO_CONFIG)).toEqual([]);
          expect(await differ(base, third, read.ok ? read.value : null)).toEqual(["mixed.txt"]);
        });

        /** The item rewrites `rules`, config names it as `named`, and the forged copy is excused by the new rules unless the change is seen. */
        const namedThrough = async (named: string) => {
          const base = await commit({ rules: "" });
          await plain("config", "core.attributesFile", named);
          writeFileSync(join(repo, "rules"), "* text eol=crlf\n");
          const third = await commitRaw({ rules: await rawBlob("* text eol=crlf\n"), "mixed.txt": await rawBlob(mixedBlob) });
          writeFileSync(join(repo, "mixed.txt"), converted);
          expect(await differ(base, third, NO_CONFIG)).toEqual([]);
          expect(await differ(base, third)).toEqual(["mixed.txt"]);
        };

        it("sees the named file through a link", SLOW, async () => {
          symlinkSync(join(repo, "rules"), join(home, "rules-link"));
          await namedThrough(join(home, "rules-link"));
        });

        // On a case-sensitive disk git reads no file under the other case, so there is nothing to excuse; only a disk that holds one file under both names is tested.
        it.skipIf(!caseInsensitive)("sees the named file under another case", SLOW, async () => {
          await namedThrough(join(repo, "RULES"));
        });

        it("names the converted file when the read failed", SLOW, async () => {
          const [base, third] = await attributesSetup("rules", false);
          expect(await differ(base, third, NO_CONFIG)).toEqual([]);
          expect(await differ(base, third, null)).toEqual(["mixed.txt"]);
        });

        it("still excuses the converted file when the named file is not among the item's changes (control)", SLOW, async () => {
          const [base, third] = await attributesSetup("rules", false);
          expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
          expect(await differ(base, third)).toEqual([]);
        });

        it("reads the path as git does: from the repo root, `~/` as HOME, `:(optional)` dropped, and refuses what it cannot resolve", SLOW, async () => {
          const read = async (value: string) => {
            await plain("config", "core.attributesFile", value);
            return git.crlfFromConfig(repo);
          };
          const file = (attributesFile: string) => ({ ok: true, value: expect.objectContaining({ attributesFile }) });
          expect(await read("sub/rules")).toEqual(file(join(repo, "sub", "rules")));
          expect(await read(":(optional)rules")).toEqual(file(join(repo, "rules")));
          expect(await read("~/rules")).toEqual(file(join(home, "rules")));
          expect((await read("~bob/rules")).ok).toBe(false);
          expect((await read("%(prefix)/rules")).ok).toBe(false);
        });
      });

      it("names the converted copy under `-crlf eol=crlf` (the legacy attribute makes the path binary, and git ignores eol)", SLOW, async () => {
        const [base, third] = await setup("* -crlf eol=crlf\n");
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(mixedBlob);
        writeFileSync(join(repo, "mixed.txt"), converted);
        expect(await differ(base, third)).toEqual(["mixed.txt"]);
      });

      it("names the converted copy when the same move adds the `* text` attribute under core.autocrlf=true", SLOW, async () => {
        await plain("config", "core.autocrlf", "true");
        const before = await plain("rev-parse", "HEAD");
        const third = await commitRaw({ ".gitattributes": await rawBlob("* text\n"), "mixed.txt": await rawBlob(mixedBlob) });
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
        expect(await differ(before, third)).toEqual(["mixed.txt"]);
      });

      it("does not excuse the converted file when the same move changes a .gitattributes, as the attributes in the checkout are then not to be trusted", SLOW, async () => {
        const before = await plain("rev-parse", "HEAD");
        const third = await commitRaw({ ".gitattributes": await rawBlob("* text eol=crlf\n"), "mixed.txt": await rawBlob(mixedBlob) });
        expect(readFileSync(join(repo, "mixed.txt"), "latin1")).toBe(converted);
        expect(await differ(before, third)).toEqual(["mixed.txt"]);
      });
    });

    describe("a file that git wrote unchanged after more than 20 converted files (core.autocrlf=true)", () => {
      beforeEach(async () => {
        await plain("config", "core.autocrlf", "true");
      });
      const lines = async (count: number, text: (at: number) => string, prefix: string): Promise<Record<string, string>> => {
        const entries: Record<string, string> = {};
        for (let at = 0; at < count; at += 1) entries[`${prefix}${String(at).padStart(2, "0")}.txt`] = await rawBlob(text(at));
        return entries;
      };

      it("takes a blob with mixed line ends, which git writes as it is, as equal", SLOW, async () => {
        const third = await commitRaw({ ...(await lines(25, (at) => `line ${at}\n`, "a")), "z-mixed.txt": await rawBlob("a\r\nb\n") });
        expect(readFileSync(join(repo, "a00.txt"), "latin1")).toBe("line 0\r\n");
        expect(readFileSync(join(repo, "z-mixed.txt"), "latin1")).toBe("a\r\nb\n");
        expect(await differ(second, third)).toEqual([]);
        writeFileSync(join(repo, "z-mixed.txt"), "forged\r\n");
        expect(await differ(second, third)).toEqual(["z-mixed.txt"]);
      });

      it("takes more than 20 blobs with CRLF in every line as equal", SLOW, async () => {
        const third = await commitRaw({ ...(await lines(25, (at) => `line ${at}\n`, "a")), ...(await lines(25, (at) => `crlf ${at}\r\n`, "z")) });
        expect(readFileSync(join(repo, "z24.txt"), "latin1")).toBe("crlf 24\r\n");
        expect(await differ(second, third)).toEqual([]);
        writeFileSync(join(repo, "z24.txt"), "forged\r\n");
        expect(await differ(second, third)).toEqual(["z24.txt"]);
      });
    });

    describe("core.autocrlf=true with many files", () => {
      let third: string;
      beforeEach(async () => {
        await plain("config", "core.autocrlf", "true");
        const files: Record<string, string> = { "bulk/z-forged.txt": "z\n", "bulk/z-late.txt": "late\n" };
        for (let at = 0; at < 30; at += 1) files[`bulk/f${String(at).padStart(2, "0")}.txt`] = `line ${at}\n`;
        third = await commit(files);
        await plain("checkout", "-q", first);
        await plain("checkout", "-q", third);
      });

      it("finds nothing when git wrote every file with CRLF, and names a forged one", SLOW, async () => {
        expect(readFileSync(join(repo, "bulk", "f00.txt"), "latin1")).toBe("line 0\r\n");
        expect(await differ(second, third)).toEqual([]);
        writeFileSync(join(repo, "bulk", "z-forged.txt"), "forged\r\n");
        expect(await differ(second, third)).toEqual(["bulk/z-forged.txt"]);
      });

      it("lists a file that cannot be read apart and still checks the others", SLOW, async () => {
        if (process.getuid?.() === 0) return;
        writeFileSync(join(repo, "bulk", "z-forged.txt"), "forged\r\n");
        chmodSync(join(repo, "bulk", "z-late.txt"), 0o000);
        expect(await check(second, third)).toEqual({ differing: ["bulk/z-forged.txt"], unreadable: ["bulk/z-late.txt"] });
        chmodSync(join(repo, "bulk", "z-late.txt"), 0o644);
      });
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
