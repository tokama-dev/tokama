import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ATTR_SOURCE_GIT_VERSION, createGit, type DiffEntry, type Git } from "../../kernel/git/index.js";
import { gitAtLeast } from "../../kernel/git/testing/installed-git.js";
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

  // `prisma/schema.prisma` counts as a migration only in a repo of the node kind, which only a root entry named `package.json` gives.
  it.each([
    ["a marker at the root", { "package.json": "{}\n" }, true],
    ["no marker", { "readme.md": "x\n" }, false],
    ["a marker only in a subfolder", { "web/package.json": "{}\n" }, false],
    ["a folder named like a marker, as a question about the name has always answered", { "package.json/inner.txt": "x\n" }, true],
    ["a marker with a name that needs quoting beside it", { "package.json": "{}\n", "Café\nlines.txt": "x\n" }, true],
  ] as const)("reads the kind of repo from the root of the base: %s", SLOW, async (_name, files, node) => {
    const other = join(root, "kinds-api");
    mkdirSync(other);
    await plain(other, "init", "-q", "-b", "main");
    await plain(other, "config", "user.name", "Test");
    await plain(other, "config", "user.email", "test@example.com");
    for (const [path, content] of Object.entries(files)) write(join(other, path), content);
    await plain(other, "add", "-A");
    await plain(other, "commit", "-q", "-m", "seed");
    const from = await plain(other, "rev-parse", "HEAD");
    write(join(other, "prisma/schema.prisma"), "model A {}\n");
    value(await git.addAll(other));
    const tree = value(await git.writeTree(other));
    const summary = await summarizeChange(git, other, from, value(await git.diffFiles(other, from, tree)), tree);
    expect(summary.touches?.some((touch) => touch.kind === "migrations") ?? false).toBe(node);
  });

  it("reads the kind of repo through the view of diffTreeChecked, the way the card does", SLOW, async () => {
    write(join(repo, "prisma/schema.prisma"), "model A {}\n");
    const tree = await stagedTree();
    const checked = value(
      await git.diffTreeChecked(repo, base, tree, async (view) => {
        const entries = value(await view.diffFiles(repo, base, tree));
        return summarizeChange(view, repo, base, entries, tree);
      }),
    );
    expect(checked.forged).toEqual([]);
    expect(checked.read?.touches).toContainEqual({ kind: "migrations", files: 1 });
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
    const lines = value(await filterByFlag(git, repo, base, tree, "checks_off", withoutHunks));
    expect(lines.files.map((file) => [file.path, file.flagged])).toEqual([["src/total.ts", [2]]]);
    const ci = value(await filterByFlag(git, repo, base, tree, "ci", withoutHunks));
    expect(ci.files.map((file) => [file.path, file.flagged])).toEqual([[".github/workflows/ci.yml", undefined]]);
    expect(value(await filterByFlag(git, repo, base, tree, "tests_deleted", withoutHunks))).toEqual({ files: [], moreFiles: 0, cut: false });
  });

  it("a test or CI file renamed to another name is a deleted test and a CI change, and the filter finds the file", SLOW, async () => {
    await plain(repo, "mv", "src/total.test.ts", "src/total.test.ts.disabled");
    await plain(repo, "mv", ".github/workflows/ci.yml", "old-ci.yml.txt");
    const tree = await stagedTree();
    const summary = await summarizeChange(git, repo, base, value(await git.diffFiles(repo, base, tree)), tree);
    expect(summary.flags).toEqual([
      { kind: "tests_deleted", count: 1, paths: ["src/total.test.ts"], more: 0 },
      { kind: "ci", count: 1, paths: [".github/workflows/ci.yml"], more: 0 },
    ]);
    expect(value(await filterByFlag(git, repo, base, tree, "tests_deleted", withoutHunks)).files.map((file) => file.path)).toEqual(["src/total.test.ts.disabled"]);
  });

  it("a new package in the 25th changed package.json is found", SLOW, async () => {
    for (let i = 0; i < 25; i++) write(join(repo, `packages/p${i}/package.json`), JSON.stringify({ version: "1.0.0" }));
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "packages");
    const from = await plain(repo, "rev-parse", "HEAD");
    for (let i = 0; i < 25; i++) write(join(repo, `packages/p${i}/package.json`), JSON.stringify({ version: "1.0.1", ...(i === 24 && { dependencies: { "left-pad": "1.3.0" } }) }));
    const tree = await stagedTree();
    const summary = await summarizeChange(git, repo, from, value(await git.diffFiles(repo, from, tree)), tree);
    expect(summary.flags?.find((flag) => flag.kind === "new_packages")).toMatchObject({ paths: ["packages/p24/package.json"], names: ["left-pad 1.3.0"] });
    expect(summary.packagesScanned).toBeUndefined();
  });

  it("a file with a -diff attribute is not scanned, and the summary says so; the changed .gitattributes is flagged", SLOW, async () => {
    write(join(repo, ".gitattributes"), "src/gen/** -diff\n");
    write(join(repo, "src/gen/x.ts"), "export const x = 1;\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "generated");
    const from = await plain(repo, "rev-parse", "HEAD");
    write(join(repo, "src/gen/x.ts"), "// @ts-ignore\nexport const x = 2;\n");
    const tree = await stagedTree();
    const hidden = await summarizeChange(git, repo, from, value(await git.diffFiles(repo, from, tree)), tree);
    expect(hidden).toMatchObject({ flags: [], linesScanned: false });
    // The attributes of the base commit still rule: emptying the file in the change does not show the lines, but the change is flagged.
    write(join(repo, ".gitattributes"), "");
    const changed = await stagedTree();
    const after = await summarizeChange(git, repo, from, value(await git.diffFiles(repo, from, changed)), changed);
    // Below git 2.41 there is no --attr-source: the emptied file in the worktree rules, so the lines are shown, scanned and flagged. More is flagged, never less.
    if (gitAtLeast(ATTR_SOURCE_GIT_VERSION)) expect(after).toMatchObject({ flags: [{ kind: "git_attributes" }], linesScanned: false });
    else expect(after.flags?.map((flag) => flag.kind)).toEqual(["checks_off", "git_attributes"]);
  });

  it("a .gitattributes the change adds does not hide the lines of the change: they are scanned and the file is flagged", SLOW, async () => {
    const from = await plain(repo, "rev-parse", "HEAD");
    write(join(repo, ".gitattributes"), "* -diff\n* binary\n");
    write(join(repo, "src/total.ts"), "// @ts-ignore\nexport const total = 2;\n");
    const tree = await stagedTree();
    const summary = await summarizeChange(git, repo, from, value(await git.diffFiles(repo, from, tree)), tree);
    // Below git 2.41 there is no --attr-source: the added file hides the lines, and the change is still flagged git_attributes.
    if (!gitAtLeast(ATTR_SOURCE_GIT_VERSION)) {
      expect(summary.flags?.map((flag) => flag.kind)).toEqual(["git_attributes"]);
      expect(summary.linesScanned).toBe(false);
      return;
    }
    expect(summary.flags?.map((flag) => flag.kind)).toEqual(["checks_off", "git_attributes"]);
    expect(summary.linesScanned).toBeUndefined();
    expect([summary.added, summary.removed]).toEqual([4, 1]);
  });

  it("on a git older than 2.41 an added .gitattributes can hide the lines, and the change is still flagged git_attributes", SLOW, async () => {
    const real = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
    const old = createGit({
      runner: {
        run: (request) => {
          if (!("argv" in request.command) || !request.command.argv.includes("--version")) return real.run(request);
          if (request.stdout?.file !== undefined) writeFileSync(request.stdout.file, "git version 2.40.4\n");
          return Promise.resolve({ kind: "finished", pid: 1, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 });
        },
      },
    });
    const from = await plain(repo, "rev-parse", "HEAD");
    write(join(repo, ".gitattributes"), "* -diff\n* binary\n");
    write(join(repo, "src/total.ts"), "// @ts-ignore\nexport const total = 2;\n");
    const tree = await stagedTree();
    const summary = await summarizeChange(old, repo, from, value(await old.diffFiles(repo, from, tree)), tree);
    expect(summary.flags?.map((flag) => flag.kind)).toEqual(["git_attributes"]);
    expect(summary.linesScanned).toBe(false);
  });

  it("numbers the flagged line right when git is set to write an empty context line without its space", SLOW, async () => {
    write(join(repo, "src/total.ts"), "a\n\nb\n\nc\nd\ne\n");
    await plain(repo, "add", "-A");
    await plain(repo, "commit", "-q", "-m", "lines");
    const from = await plain(repo, "rev-parse", "HEAD");
    await plain(repo, "config", "diff.suppressBlankEmpty", "true");
    write(join(repo, "src/total.ts"), "a\n\nb\n\nc // @ts-ignore\nd\ne\n");
    const tree = await stagedTree();
    const lines = value(await filterByFlag(git, repo, from, tree, "checks_off", withoutHunks));
    expect(lines.files.map((file) => [file.path, file.flagged])).toEqual([["src/total.ts", [5]]]);
  });
});

/** The files an `entries` list gives, without hunks: the filter reads the flags from the trees, not from the hunks. */
const withoutHunks = async (entries: readonly DiffEntry[]) => {
  const files = entries.map((found): TreeDiff["files"][number] => ({ path: found.path, status: "modified", added: found.added, removed: found.removed, binary: false, hunks: [], cut: false }));
  return { ok: true, value: { files, moreFiles: 0, cut: false } } as const;
};
