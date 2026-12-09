import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Git } from "../../kernel/git/index.js";
import { edits, fakeRuntime } from "./testing/fake-runtime.js";
import { BUILD_CHECKED, engine, FIXED, git, item, openDecision, plain, repo, root, SLOW, start, useRunLoopFixture, workflow } from "./testing/run-loop-fixture.js";

useRunLoopFixture();

describe("starting an item's worktree", () => {
  it("makes again a worktree that an earlier start left without a checkout", SLOW, async () => {
    await plain(repo.path, "remote", "add", "origin", "https://example.com/northwind/orders-api.git");
    const calls: string[] = [];
    let made = false;
    let pushUrlAtStage = "";
    const wrapped: Git = {
      ...git,
      // The earlier start stopped right after `worktree add --no-checkout`: it is made when the new start first looks for the branch.
      revParse: async (path, rev) => {
        if (!made && rev.startsWith("refs/heads/tokama/")) {
          made = true;
          const short = rev.slice("refs/heads/tokama/".length);
          await plain(repo.path, "worktree", "add", "-q", "--no-checkout", "-b", `tokama/${short}`, join(repo.path, ".tokama", "wt", short), "main");
        }
        return git.revParse(path, rev);
      },
      hasIndex: (...args) => (calls.push("hasIndex"), git.hasIndex(...args)),
      worktreeAdd: (...args) => (calls.push("worktreeAdd"), git.worktreeAdd(...args)),
      blockPush: (...args) => (calls.push("blockPush"), git.blockPush(...args)),
      stageTree: async (worktree, ...rest) => {
        if (pushUrlAtStage === "") pushUrlAtStage = await plain(worktree, "config", "--get-all", "remote.origin.pushurl").catch(() => "NONE");
        return git.stageTree(worktree, ...rest);
      },
    };
    const id = await start(engine(fakeRuntime([edits(FIXED)]), { git: wrapped }), workflow([BUILD_CHECKED]));
    expect(made).toBe(true);
    expect(item(id).state).toBe("done");
    expect(calls).toEqual(["hasIndex", "worktreeAdd", "blockPush"]);
    expect(pushUrlAtStage).toContain("blocked");
  });

  it("stops with the reason when the half-made worktree cannot be removed safely", SLOW, async () => {
    let made = false;
    const wrapped: Git = {
      ...git,
      revParse: async (path, rev) => {
        if (!made && rev.startsWith("refs/heads/tokama/")) {
          made = true;
          const short = rev.slice("refs/heads/tokama/".length);
          const folder = join(repo.path, ".tokama", "wt", short);
          await plain(repo.path, "worktree", "add", "-q", "-b", `tokama/${short}`, folder, "main");
          writeFileSync(join(folder, "mine.txt"), "work\n");
          await plain(folder, "add", "-A");
          await plain(folder, "commit", "-q", "-m", "own work");
          // The index is gone, as after a stop before the checkout, but the branch has a commit of its own.
          rmSync((await plain(folder, "rev-parse", "--path-format=absolute", "--git-path", "index")).trim());
        }
        return git.revParse(path, rev);
      },
    };
    const id = await start(engine(fakeRuntime([edits(FIXED)]), { git: wrapped }), workflow([BUILD_CHECKED]));
    expect(openDecision(id)?.detail).toContain("has commits of its own");
  });

  it("ends a read-only step that wrote a file in a repo with an active submodule and submodule.recurse=true", SLOW, async () => {
    const sub = join(root, "sub");
    mkdirSync(sub);
    await plain(sub, "init", "-q", "-b", "main");
    await plain(sub, "config", "user.name", "Test");
    await plain(sub, "config", "user.email", "test@example.com");
    writeFileSync(join(sub, "s.txt"), "s\n");
    await plain(sub, "add", "-A");
    await plain(sub, "commit", "-q", "-m", "sub seed");
    await plain(repo.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    await plain(repo.path, "commit", "-q", "-m", "add sub");
    await plain(repo.path, "config", "submodule.recurse", "true");
    const id = await start(engine(fakeRuntime([edits({ "half.txt": "x\n" }, "Looked."), edits(FIXED)])), workflow([{ id: "look", agentId: "reviewer" }, BUILD_CHECKED]));
    expect(item(id).state).toBe("done");
    expect(existsSync(join(repo.path, "half.txt"))).toBe(false);
  });
});
