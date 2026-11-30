import { describe, expect, it } from "vitest";
import type { DiffEntry, Git } from "../../kernel/git/index.js";
import { DIFF_LIMITS, type DiffFile, type TreeDiff } from "../../kernel/schemas/index.js";
import { filterByFlag, readChange, summarizeChange } from "./change.js";

const entry = (path: string, added: number | null, removed: number | null, status = "M"): DiffEntry => ({ status, path, added, removed });

type Fake = Pick<Git, "diffFiles" | "revParse" | "diffPatch" | "catBlob">;
const failed = { ok: false, error: { reason: "failed", args: [], exitCode: 128, message: "no" } } as const;

/** A git with these root files in the base commit, this diff, this patch and these file contents (keyed "rev:path"). */
function fakeGit(present: readonly string[], diff: readonly DiffEntry[] | "fails", options: { patch?: string; blobs?: Record<string, string> } = {}): Fake {
  return {
    revParse: async (_dir, rev) => (present.some((name) => rev === `base:${name}`) ? { ok: true, value: "abc" } : failed),
    diffFiles: async () => (diff === "fails" ? { ok: false, error: { reason: "failed", args: [], exitCode: 128, message: "bad object" } } : { ok: true, value: [...diff] }),
    diffPatch: async () => ({ ok: true, value: { text: options.patch ?? "", cut: false } }),
    catBlob: async (_dir, rev, path) => {
      const text = options.blobs?.[`${rev}:${path}`];
      return text === undefined ? failed : { ok: true, value: { text, cut: false } };
    },
  } as Fake;
}

describe("summarizeChange", () => {
  it("adds up files and lines, and counts the files of each kind", async () => {
    const git = fakeGit(["package.json"], []);
    const entries = [entry("src/total.ts", 10, 2), entry("src/total.test.ts", 30, 0, "A"), entry("Dockerfile", 3, 1), entry("logo.png", null, null, "A")];
    expect(await summarizeChange(git, "/w", "base", entries, "tree")).toEqual({
      files: 4,
      added: 43,
      removed: 3,
      touches: [{ kind: "infrastructure", files: 1 }, { kind: "tests_added", files: 1 }],
      flags: [{ kind: "infrastructure", count: 1, paths: ["Dockerfile"], more: 0 }],
    });
  });

  it("carries an empty flag list for a change with nothing to flag: measured, not absent", async () => {
    expect(await summarizeChange(fakeGit([], []), "/w", "base", [entry("src/total.ts", 1, 0)], "tree")).toEqual({ files: 1, added: 1, removed: 0, flags: [] });
  });

  it("is unreadable as binary only when no file has line counts, and still reads the flags", async () => {
    const git = fakeGit([], []);
    expect(await summarizeChange(git, "/w", "base", [entry("a.png", null, null, "A"), entry(".github/workflows/ci.yml", null, null)], "tree")).toMatchObject({
      files: 2,
      unreadable: "binary_only",
      flags: [{ kind: "ci" }],
    });
  });

  it("is unreadable as too large past the files Tokama lists, with the file flags and the lines not scanned", async () => {
    const many = [...Array.from({ length: DIFF_LIMITS.files }, (_, i) => entry(`f${i}.ts`, 1, 0, "A")), entry(".github/workflows/ci.yml", 1, 0)];
    expect(await summarizeChange(fakeGit([], []), "/w", "base", many, "tree")).toEqual({
      files: DIFF_LIMITS.files + 1,
      unreadable: "too_large",
      flags: [{ kind: "ci", count: 1, paths: [".github/workflows/ci.yml"], more: 0 }],
      linesScanned: false,
    });
  });

  it("is no files for an empty diff", async () => {
    expect(await summarizeChange(fakeGit([], []), "/w", "base", [], "tree")).toEqual({ files: 0 });
  });

  it("uses the repo's kind from the base commit: a Prisma schema is a migration only in a Node repo", async () => {
    const entries = [entry("prisma/schema.prisma", 1, 1)];
    expect(await summarizeChange(fakeGit(["package.json"], []), "/w", "base", entries, "tree")).toMatchObject({ touches: [{ kind: "migrations", files: 1 }] });
    expect(await summarizeChange(fakeGit(["pyproject.toml"], []), "/w", "base", entries, "tree")).not.toHaveProperty("touches");
  });

  it("flags added lines, new packages and files outside the approved plan", async () => {
    const patch = ["diff --git a/src/total.ts b/src/total.ts", "--- a/src/total.ts", "+++ b/src/total.ts", "@@ -1 +1,2 @@", " x", "+// @ts-ignore", ""].join("\n");
    const blobs = { "tree:package.json": JSON.stringify({ dependencies: { "left-pad": "1.3.0" } }), "base:package.json": "{}" };
    const entries = [entry("src/total.ts", 1, 0), entry("package.json", 1, 0), entry("src/other.ts", 1, 0)];
    const summary = await summarizeChange(fakeGit(["package.json"], [], { patch, blobs }), "/w", "base", entries, "tree", { planFiles: "src/total.ts and package.json" });
    expect(summary.flags?.map((flag) => [flag.kind, flag.count])).toEqual([["checks_off", 1], ["new_packages", 1], ["deps_manifest_only", 1], ["outside_plan", 1]]);
    expect(summary.flags?.find((flag) => flag.kind === "new_packages")?.names).toEqual(["left-pad 1.3.0"]);
    expect(summary.linesScanned).toBeUndefined();
  });

  it("leaves flags out, and still counts the change, when the flags cannot be read", async () => {
    const git = { ...fakeGit([], []), diffPatch: async () => { throw new Error("boom"); } } as Fake;
    const summary = await summarizeChange(git, "/w", "base", [entry("src/total.ts", 1, 0)], "tree");
    expect(summary).toEqual({ files: 1, added: 1, removed: 0 });
  });
});

describe("readChange", () => {
  it("reads the diff of the base commit to a tree", async () => {
    expect(await readChange(fakeGit([], [entry("a.ts", 2, 1)]), "/w", "base", "tree")).toEqual({ files: 1, added: 2, removed: 1, flags: [] });
  });

  it("is unreadable as unknown when the diff cannot be read, not too large", async () => {
    expect(await readChange(fakeGit([], "fails"), "/w", "base", "tree")).toEqual({ files: 0, unreadable: "unknown" });
  });

  it("is unreadable as unknown when the commit differs but no file is listed, not no files", async () => {
    expect(await readChange(fakeGit([], []), "/w", "base", "tree")).toEqual({ files: 0, unreadable: "unknown" });
  });
});

describe("filterByFlag", () => {
  const file = (path: string, cut = false): DiffFile => ({ path, status: "modified", added: 1, removed: 0, binary: false, hunks: [], cut });
  const diff = (...paths: string[]): TreeDiff => ({ files: paths.map((path) => file(path)), moreFiles: 0, cut: false });

  it("keeps the files of the flag, with the flagged line numbers for a line flag", async () => {
    const patch = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -4,2 +4,4 @@", " x", "+// @ts-ignore", " y", "+// eslint-disable-line", ""].join("\n");
    const git = fakeGit([], [entry("src/a.ts", 2, 0), entry("src/b.ts", 1, 0)], { patch });
    const cut = await filterByFlag(git, "/w", "base", "tree", diff("src/a.ts", "src/b.ts"), "checks_off");
    expect(cut).toEqual({ ok: true, value: { files: [{ ...file("src/a.ts"), flagged: [5, 7] }], moreFiles: 0, cut: false } });
  });

  it("keeps the files of a file flag without line numbers, and counts the flag's files that the diff does not list", async () => {
    const entries = [entry("src/a.test.ts", 1, 0), entry("src/b.test.ts", 1, 0), entry("src/c.ts", 1, 0)];
    const cut = await filterByFlag(fakeGit([], entries), "/w", "base", "tree", diff("src/a.test.ts", "src/c.ts"), "tests_edited");
    expect(cut).toEqual({ ok: true, value: { files: [file("src/a.test.ts")], moreFiles: 1, cut: true } });
  });

  it("gives no files for a flag the change does not have, and an error when the files cannot be read", async () => {
    expect(await filterByFlag(fakeGit([], [entry("src/a.ts", 1, 0)]), "/w", "base", "tree", diff("src/a.ts"), "ci")).toEqual({ ok: true, value: { files: [], moreFiles: 0, cut: false } });
    expect(await filterByFlag(fakeGit([], "fails"), "/w", "base", "tree", diff("src/a.ts"), "ci")).toMatchObject({ ok: false, error: { message: "bad object" } });
  });
});
