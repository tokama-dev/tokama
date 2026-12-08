import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GITDIR_PREFIX, decodeUtf8, gitFileTarget, realGitPath } from "./git-file.js";

describe("gitFileTarget", () => {
  it("reads the folder of a pointer and removes only a trailing run of CR and LF", () => {
    expect(gitFileTarget("gitdir: /a/b c/d\n", GITDIR_PREFIX)).toBe("/a/b c/d");
    expect(gitFileTarget("gitdir: ../x\r\n", GITDIR_PREFIX)).toBe("../x");
    expect(gitFileTarget("gitdir: x", GITDIR_PREFIX)).toBe("x");
    expect(gitFileTarget("../..\n", "")).toBe("../..");
  });

  it("refuses what git could read as another folder", () => {
    for (const text of ["gitdir: x \n", "gitdir: x\t\n", "gitdir:  x\n", "gitdir:x\n", "GITDIR: x\n", "gitdir: \n", "gitdir: x\ny\n", "gitdir: a\0b\n", "gitdir: a\u007fb\n", "gitdir: a\tb\n", ""]) {
      expect(gitFileTarget(text, GITDIR_PREFIX), JSON.stringify(text)).toBeUndefined();
    }
    expect(gitFileTarget("../.. \n", "")).toBeUndefined();
    expect(gitFileTarget(" ../..\n", "")).toBeUndefined();
  });
});

describe("gitFileTarget with non-ASCII text", () => {
  it("keeps a valid non-ASCII folder name", () => {
    expect(gitFileTarget("gitdir: /Users/josé/Café/.git/worktrees/a\n", GITDIR_PREFIX)).toBe("/Users/josé/Café/.git/worktrees/a");
    expect(gitFileTarget("gitdir: /home/项目/x y/.git\n", GITDIR_PREFIX)).toBe("/home/项目/x y/.git");
    expect(gitFileTarget("gitdir: é\n", GITDIR_PREFIX)).toBe("é");
  });
});

describe("decodeUtf8", () => {
  it("decodes UTF-8 exactly and refuses anything else", () => {
    expect(decodeUtf8(Buffer.from("gitdir: Café\n"))).toBe("gitdir: Café\n");
    expect(decodeUtf8(Buffer.from([0x67, 0xe9]))).toBeUndefined();
    // A byte order mark stays in the text, so a pointer that starts with one does not start with its prefix.
    const withBom = decodeUtf8(Buffer.from("﻿gitdir: x\n"));
    expect(withBom?.startsWith("﻿")).toBe(true);
    expect(gitFileTarget(withBom ?? "", GITDIR_PREFIX)).toBeUndefined();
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

  it("keeps a real path with valid non-ASCII text", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-file-")));
    try {
      mkdirSync(join(root, "Café 项目"));
      expect(await realGitPath(root, "Café 项目")).toBe(join(root, "Café 项目"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // APFS refuses a file name that is not UTF-8, so the folder cannot be made on macOS.
  it.skipIf(process.platform === "darwin")("is undefined when the real path is not valid UTF-8", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-git-file-")));
    try {
      const raw = Buffer.concat([Buffer.from(join(root, "q")), Buffer.from([0xe9])]);
      mkdirSync(raw);
      symlinkSync(raw, join(root, "link"));
      expect(await realGitPath(root, "link")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
