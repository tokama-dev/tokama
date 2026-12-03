import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoCodexConfigExists } from "./repo-config.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tokama-repo-config-"));
});
afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

const writeConfig = (folder: string) => {
  mkdirSync(join(folder, ".codex"), { recursive: true });
  writeFileSync(join(folder, ".codex", "config.toml"), "");
};

describe("repoCodexConfigExists", () => {
  it("finds the file in the folder itself, in a folder above it up to the one that holds .git, and in a worktree whose .git is a file", async () => {
    const repo = join(root, "orders-api");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "services", "api"), { recursive: true });
    expect(await repoCodexConfigExists(join(repo, "services", "api"))).toBe(false);
    writeConfig(repo);
    expect(await repoCodexConfigExists(repo)).toBe(true);
    expect(await repoCodexConfigExists(join(repo, "services", "api"))).toBe(true);
    // The item folder of an item with several repos sits below the repo's root.
    mkdirSync(join(repo, ".tokama", "wt"), { recursive: true });
    expect(await repoCodexConfigExists(join(repo, ".tokama", "wt"))).toBe(true);
    const worktree = join(root, "wt");
    mkdirSync(worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere");
    expect(await repoCodexConfigExists(worktree)).toBe(false);
    writeConfig(worktree);
    expect(await repoCodexConfigExists(worktree)).toBe(true);
  });

  it("does not look above the folder that holds .git", async () => {
    const outer = join(root, "outer");
    const repo = join(outer, "orders-api");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeConfig(outer);
    expect(await repoCodexConfigExists(repo)).toBe(false);
  });

  it("looks only at the folder itself when no folder above it holds .git, so a person's own config higher up is no repo's", async () => {
    const folder = join(root, "scratch", "run");
    mkdirSync(folder, { recursive: true });
    writeConfig(root);
    expect(await repoCodexConfigExists(folder)).toBe(false);
    writeConfig(folder);
    expect(await repoCodexConfigExists(folder)).toBe(true);
  });

  it("counts a link, and an error other than not-found, as there", async () => {
    const repo = join(root, "linked");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".codex"));
    symlinkSync(join(root, "nowhere.toml"), join(repo, ".codex", "config.toml"));
    expect(await repoCodexConfigExists(repo)).toBe(true);
    const locked = join(root, "locked");
    mkdirSync(join(locked, ".codex"), { recursive: true });
    mkdirSync(join(locked, ".git"));
    chmodSync(join(locked, ".codex"), 0o000);
    try {
      // Skipped where the process can read through a closed folder (root).
      expect(await repoCodexConfigExists(locked)).toBe(process.getuid?.() !== 0);
    } finally {
      chmodSync(join(locked, ".codex"), 0o700);
    }
  });
});
