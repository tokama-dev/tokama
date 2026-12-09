import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { engine, FIXED, item, openDecision, plain, repo, SLOW, start, useRunLoopFixture, workflow, BUILD_CHECKED, worktreeDir } from "./testing/run-loop-fixture.js";
import { edits, fakeRuntime } from "./testing/fake-runtime.js";

// Run loop: a change inside a submodule folder can never be committed, so the step fails and asks.
useRunLoopFixture();

const FILL = "git -c protocol.file.allow=always submodule update --init -q";
const NOT_COMMITTED = "files changed inside submodule sm";

/** The repo gets a submodule `sm`, committed on main: the item's worktree has the folder empty until a setup command fills it. */
async function withSubmodule(): Promise<void> {
  const sub = join(mkdtempSync(join(tmpdir(), "tokama-sub-")), "inventory");
  mkdirSync(sub);
  await plain(sub, "init", "-q", "-b", "main");
  await plain(sub, "config", "user.name", "Test");
  await plain(sub, "config", "user.email", "test@example.com");
  writeFileSync(join(sub, "f.txt"), "one\n");
  await plain(sub, "add", "-A");
  await plain(sub, "commit", "-q", "-m", "sub seed");
  await plain(repo.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sm");
  await plain(repo.path, "commit", "-q", "-m", "add sm");
}

describe("run loop: changes inside a submodule folder", () => {
  beforeEach(withSubmodule, SLOW.timeout);

  it("an edited submodule gets the failure question, with no checks and no commit", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "sm/f.txt": "edited\n" })]));
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "build", detail: expect.stringContaining(`Cannot stage the changes: ${NOT_COMMITTED}`) });
    expect(item(id).steps[0]?.attempts[0]?.checks).toEqual([]);
    expect(await plain(repo.path, "log", "--format=%s", "--all")).not.toContain("tokama:");
  });

  it("an untouched submodule commits", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
    expect(await plain(repo.path, "log", "--format=%s", "--all")).toContain("tokama:");
    expect(await plain(worktreeDir(id), "ls-files", "-s", "sm")).toContain("160000");
  });

  it("a folder that setup did not fill and the agent fills fails with the setup advice", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "sm/agent.txt": "x\n" })]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("submodule sm was filled in after Start") });
    expect(await plain(repo.path, "log", "--format=%s", "--all")).not.toContain("tokama:");
  });

  it("a step that only reads and writes in a submodule gets the same message", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ "sm/f.txt": "edited\n" }, "Plan.\nHEADLINE: plan")]));
    const id = await start(loop, workflow([{ id: "plan", doneWhen: "you approve", maxAttempts: 3 }, { id: "build" }], { setup: FILL }));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining(NOT_COMMITTED) });
  });
});
