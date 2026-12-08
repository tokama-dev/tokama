import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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

const differ = async () => {
  const result = await differingFiles(git, repo, first, second);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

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
  writeFileSync(join(repo, "a.txt"), "two\n");
  writeFileSync(join(repo, "src", "b.txt"), "b\n");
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

describe("differingFiles", () => {
  it("finds nothing when the checkout holds what the move wrote", SLOW, async () => {
    expect(await differ()).toEqual([]);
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

  it("takes a text file written with CRLF as equal, and a path with a filter as not comparable", SLOW, async () => {
    await plain("config", "core.autocrlf", "true");
    writeFileSync(join(repo, "a.txt"), "two\r\n");
    expect(await differ()).toEqual([]);
    writeFileSync(join(repo, ".gitattributes"), "src/b.txt filter=smudge\n");
    writeFileSync(join(repo, "src", "b.txt"), "other bytes from a filter\n");
    expect(await differ()).toEqual([]);
    writeFileSync(join(repo, "run.sh"), "forged\r\n");
    expect(await differ()).toEqual(["run.sh"]);
  });
});
