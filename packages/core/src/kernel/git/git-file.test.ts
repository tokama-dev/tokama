import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GITDIR_PREFIX, gitFileTarget, realGitPath } from "./git-file.js";

describe("gitFileTarget", () => {
  it("reads the folder of a pointer and removes only a trailing run of CR and LF", () => {
    expect(gitFileTarget("gitdir: /a/b c/d\n", GITDIR_PREFIX)).toBe("/a/b c/d");
    expect(gitFileTarget("gitdir: ../x\r\n", GITDIR_PREFIX)).toBe("../x");
    expect(gitFileTarget("gitdir: x", GITDIR_PREFIX)).toBe("x");
    expect(gitFileTarget("../..\n", "")).toBe("../..");
  });

  it("refuses what git could read as another folder", () => {
    for (const text of ["gitdir: x \n", "gitdir: x\t\n", "gitdir:  x\n", "gitdir:x\n", "GITDIR: x\n", "gitdir: \n", "gitdir: x\ny\n", "gitdir: gdé\n", "gitdir: a\0b\n", "gitdir: a\u007fb\n", ""]) {
      expect(gitFileTarget(text, GITDIR_PREFIX), JSON.stringify(text)).toBeUndefined();
    }
    expect(gitFileTarget("../.. \n", "")).toBeUndefined();
    expect(gitFileTarget(" ../..\n", "")).toBeUndefined();
  });
});

describe("realGitPath", () => {
  it("resolves a .. after a symlink on disk, as git does", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-file-")));
    try {
      mkdirSync(join(root, "fake", "deep"), { recursive: true });
      mkdirSync(join(root, "fake", "q"));
      mkdirSync(join(root, "q"));
      symlinkSync(join(root, "fake", "deep"), join(root, "s"));
      expect(await realGitPath(root, "s/../q")).toBe(join(root, "fake", "q"));
      expect(await realGitPath(root, join(root, "q"))).toBe(join(root, "q"));
      expect(await realGitPath(root, "missing")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
