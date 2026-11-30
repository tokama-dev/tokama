import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGit, type Git } from "../../kernel/git/index.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import type { TreeDiff } from "../../kernel/schemas/index.js";
import { filterByFlag, readChange, summarizeChange } from "./index.js";

// The flags of a change, read from real git: the paths and statuses of the diff, the added lines of
// its patch (renames followed) and the package.json of both sides.

const SLOW = { timeout: 30_000 };

let root: string;
let home: string;
let repo: string;
let git: Git;
let base: string;

async function plain(cwd: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const errors: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  const result = await runner.run({ command: { argv: ["git", ...args] }, cwd, env: { GIT_CONFIG_NOSYSTEM: "1" }, stdout: { onLine: (line) => out.push(line) }, stderr: { onLine: (line) => errors.push(line) } });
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
  "package.json": JSON.stringify({ dependencies: { express: "4.19.2" } }),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  ".github/workflows/ci.yml": "on: push\n",
  "src/total.ts": "export const total = 1;\n",
  "src/total.test.ts": "test('total', () => {});\n",
  "src/legacy.test.ts": "test('legacy', () => {});\n",
  "packages/web/package.json": JSON.stringify({ dependencies: {} }),
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-flags-test-")));
  home = join(root, "home");
  repo = join(root, "orders-api");
  mkdirSync(home);
  mkdirSync(repo);
  await plain(repo, "init", "-q", "-b", "main");
  await plain(repo, "config", "user.name", "Test");
  await plain(repo, "config", "user.email", "test@example.com");
  for (const [path, content] of Object.entries(SEED)) write(join(repo, path), content);
  await plain(repo, "add", "-A");
  await plain(repo, "commit", "-q", "-m", "seed");
  base = await plain(repo, "rev-parse", "HEAD");
  git = createGit({ runner: createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } }) });
}, SLOW.timeout);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The tree the working files make, staged the way the engine stages an item. */
async function stagedTree(): Promise<string> {
  value(await git.addAll(repo));
  return value(await git.writeTree(repo));
}

describe("flags of a real change", () => {
  it("measures each flag kind the change has, and nothing else", SLOW, async () => {
    write(join(repo, "src/total.ts"), "// @ts-ignore\nexport const total = 2;\n");
    write(join(repo, "src/total.test.ts"), "test.skip('total', () => {});\n");
    unlinkSync(join(repo, "src/legacy.test.ts"));
    write(join(repo, "package.json"), JSON.stringify({ dependencies: { express: "4.20.0", "left-pad": "1.3.0" } }));
    write(join(repo, ".github/workflows/ci.yml"), "on: [push, pull_request]\n");
    write(join(repo, "src/docs.md"), "Write // @ts-ignore only with a reason.\n");
    const tree = await stagedTree();
    const entries = value(await git.diffFiles(repo, base, tree));
    const summary = await summarizeChange(git, repo, base, entries, tree);
    expect(summary.linesScanned).toBeUndefined();
    expect(summary.flags).toEqual([
      { kind: "checks_off", count: 1, paths: ["src/total.ts"], more: 0 },
      { kind: "tests_deleted", count: 1, paths: ["src/legacy.test.ts"], more: 0 },
      { kind: "new_packages", count: 1, paths: ["package.json"], more: 0, names: ["left-pad 1.3.0"] },
      { kind: "ci", count: 1, paths: [".github/workflows/ci.yml"], more: 0 },
      { kind: "tests_skipped", count: 1, paths: ["src/total.test.ts"], more: 0 },
      { kind: "deps_manifest_only", count: 1, paths: ["package.json"], more: 0 },
      { kind: "tests_edited", count: 1, paths: ["src/total.test.ts"], more: 0 },
    ]);
  });

  it("the same change read as a commit gives the same flags, and a renamed test is edited, not deleted", SLOW, async () => {
    value(await git.addAll(repo));
    await plain(repo, "mv", "src/total.test.ts", "src/sum.test.ts");
    value(await git.addAll(repo));
    await plain(repo, "commit", "-q", "-m", "rename");
    const commit = await plain(repo, "rev-parse", "HEAD");
    const change = await readChange(git, repo, base, commit);
    expect(change.flags).toEqual([{ kind: "tests_edited", count: 1, paths: ["src/sum.test.ts"], more: 0 }]);
  });

  it("is an empty list for a change with nothing to flag", SLOW, async () => {
    write(join(repo, "src/total.ts"), "export const total = 3;\n");
    const tree = await stagedTree();
    expect((await summarizeChange(git, repo, base, value(await git.diffFiles(repo, base, tree)), tree)).flags).toEqual([]);
  });

  it("filters the diff to the files of one flag, with the flagged lines", SLOW, async () => {
    write(join(repo, "src/total.ts"), "export const a = 1;\nexport const b = 2; // eslint-disable-line\n");
    write(join(repo, "src/other.ts"), "export const other = 1;\n");
    write(join(repo, ".github/workflows/ci.yml"), "on: pull_request\n");
    const tree = await stagedTree();
    // The files a diff lists, without hunks: the filter reads the flags from the trees, not from the hunks.
    const listed = value(await git.diffFiles(repo, base, tree));
    const diff: TreeDiff = { files: listed.map((found) => ({ path: found.path, status: "modified", added: found.added, removed: found.removed, binary: false, hunks: [], cut: false })), moreFiles: 0, cut: false };
    expect(diff.files.map((file) => file.path)).toEqual([".github/workflows/ci.yml", "src/other.ts", "src/total.ts"]);
    const lines = value(await filterByFlag(git, repo, base, tree, diff, "checks_off"));
    expect(lines.files.map((file) => [file.path, file.flagged])).toEqual([["src/total.ts", [2]]]);
    const ci = value(await filterByFlag(git, repo, base, tree, diff, "ci"));
    expect(ci.files.map((file) => [file.path, file.flagged])).toEqual([[".github/workflows/ci.yml", undefined]]);
    expect(value(await filterByFlag(git, repo, base, tree, diff, "tests_deleted"))).toEqual({ files: [], moreFiles: 0, cut: false });
  });
});
