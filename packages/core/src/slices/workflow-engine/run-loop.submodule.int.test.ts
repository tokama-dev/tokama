import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ItemStore } from "../items/index.js";
import { answer, BUILD_CHECKED, clock, engine, FIXED, HOST, item, openDecision, plain, repo, setRepo, setStore, SLOW, start, tokamaHome, useRunLoopFixture, WRONG, workflow, worktreeDir } from "./testing/run-loop-fixture.js";
import { edits, editsThenCrashes, fakeRuntime, says } from "./testing/fake-runtime.js";

// Run loop: a change inside a submodule folder can never be committed, so the step fails and asks.
useRunLoopFixture();

const FILL = "git -c protocol.file.allow=always submodule update --init -q";
/** The text of the question: the submodule folder in full (the item's worktree folder, then `sm`), and a way out. */
const CHANGED = /files changed inside submodule \S+\/sm: Tokama does not commit inside a submodule\. Undo the changes in \S+\/sm, or Stop/;
/** What the agent is told: the folder relative to its worktree, and no Stop. */
const TOLD = "Cannot stage the changes: files changed inside submodule sm: Tokama does not commit inside a submodule. Undo the changes in sm.";
/** The setup that fills the submodule and writes a different file each run, as a setup that stamps its output does. */
const STAMPING_SETUP = "sh setup-sm.sh";
/** A check that writes a file in the submodule, as a coverage tool does, and then judges app.txt. */
const WRITING_CHECK = { ...BUILD_CHECKED, checks: { commands: ["sh check-sm.sh"] } };

/** Adds a submodule at `path` to the repo (not committed yet). */
async function addSubmodule(path: string): Promise<void> {
  const sub = join(mkdtempSync(join(tmpdir(), "tokama-sub-")), "inventory");
  mkdirSync(sub);
  await plain(sub, "init", "-q", "-b", "main");
  await plain(sub, "config", "user.name", "Test");
  await plain(sub, "config", "user.email", "test@example.com");
  writeFileSync(join(sub, "f.txt"), "one\n");
  await plain(sub, "add", "-A");
  await plain(sub, "commit", "-q", "-m", "sub seed");
  await plain(repo.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, path);
}

/** The repo gets a submodule `sm`, committed on main: the item's worktree has the folder empty until a setup command fills it. */
async function withSubmodule(): Promise<void> {
  await addSubmodule("sm");
  writeFileSync(join(repo.path, "hold-sm.sh"), "[ -f sm/coverage.out ] && exit 0\necho covered > sm/coverage.out\nsleep 60\n");
  writeFileSync(join(repo.path, "check-sm.sh"), "echo covered > sm/coverage.out\ngrep -q fixed app.txt || exit 3\n");
  writeFileSync(join(repo.path, "setup-sm.sh"), `${FILL}\necho $$ > sm/stamp\n`);
  await plain(repo.path, "add", "check-sm.sh", "setup-sm.sh", "hold-sm.sh");
  await plain(repo.path, "commit", "-q", "-m", "add sm");
}

const tokamaCommits = (): Promise<string> => plain(repo.path, "log", "--format=%s", "--all");

describe("run loop: changes inside a submodule folder", () => {
  beforeEach(withSubmodule, SLOW.timeout);

  it("an edited submodule gets the failure question, with no checks and no commit", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "sm/f.txt": "edited\n" })]));
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "build", detail: expect.stringMatching(CHANGED) });
    // The folder is the item's own worktree folder, in full.
    const folder = `${item(id).worktrees[0]!.dir}/sm`;
    expect(openDecision(id)?.detail).toBe(`Cannot stage the changes: files changed inside submodule ${folder}: Tokama does not commit inside a submodule. Undo the changes in ${folder}, or Stop`);
    expect(item(id).steps[0]?.attempts[0]?.checks).toEqual([]);
    expect(await tokamaCommits()).not.toContain("tokama:");
  });

  it("an untouched submodule commits", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
    expect(await tokamaCommits()).toContain("tokama:");
    expect(await plain(worktreeDir(id), "ls-files", "-s", "sm")).toContain("160000");
  });

  it("a folder that setup did not fill and the agent fills fails with the setup advice", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "sm/agent.txt": "x\n" })]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(/submodule \S+\/sm was filled in after Start/) });
    expect(await tokamaCommits()).not.toContain("tokama:");
  });

  it("a step that may not edit and writes in a submodule fails the discard, naming the folder and the way out", SLOW, async () => {
    // The step before the reviewer runs the repo's checks, and the default check writes a file after the tree is fixed (a question before the reviewer): this test is about the reviewer, so the repo lists none.
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([edits({ "sm/f.txt": "edited\n" }, "Fine.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "ask" } }], { setup: FILL }));
    expect(reviewer.calls).toHaveLength(1);
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(/^Cannot discard what the step wrote: files changed inside submodule \S+\/sm: .*Undo the changes in \S+\/sm, or Stop/) });
  });

  it("a check that writes in the submodule does not stop the item: it fails once, then passes", SLOW, async () => {
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const id = await start(engine(runtime), workflow([WRITING_CHECK], { setup: FILL }));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "passed"]);
  });

  it("a check that writes in the submodule does not stop a you-approve step after it", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED), says("Looks right.\nHEADLINE: ok")]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([WRITING_CHECK, { id: "confirm", doneWhen: "you approve" }], { setup: FILL }));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "confirm" });
    await answer(loop, id, "approve");
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
  });

  it("an agent edit is still caught after a check wrote in the submodule", SLOW, async () => {
    const runtime = fakeRuntime([edits(WRONG), edits({ ...FIXED, "sm/f.txt": "edited\n" })]);
    const id = await start(engine(runtime), workflow([WRITING_CHECK], { setup: FILL }));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(CHANGED) });
  });

  it("the next attempt is told why the step could not be staged", SLOW, async () => {
    const runtime = fakeRuntime([edits({ ...FIXED, "sm/f.txt": "edited\n" }), edits({ ...FIXED, "sm/f.txt": "one\n" })]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    await answer(loop, id, "retry_step");
    expect(runtime.calls).toHaveLength(2);
    const prompt = runtime.calls[1]!.request.prompt;
    expect(prompt).toContain(TOLD);
    expect(prompt).not.toContain(item(id).worktrees[0]!.dir);
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
  });

  it("a later judged attempt replaces the stage failure text in the next prompt", SLOW, async () => {
    // Attempt 1 edits sm, attempt 2 undoes it and fails the check, attempt 3 is told about the check.
    const runtime = fakeRuntime([edits({ ...WRONG, "sm/f.txt": "edited\n" }), edits({ ...WRONG, "sm/f.txt": "one\n" }), edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    await answer(loop, id, "retry_step");
    expect(runtime.calls[1]?.request.prompt).toContain(TOLD);
    expect(runtime.calls[2]?.request.prompt).toContain("$ sh check.sh (exit 3)");
    expect(runtime.calls[2]?.request.prompt).not.toContain("Cannot stage the changes");
  });

  it("an attempt that undid the edit and crashed does not leave the stage failure text for the next one", SLOW, async () => {
    const runtime = fakeRuntime([edits({ ...FIXED, "sm/f.txt": "edited\n" }), editsThenCrashes({ "sm/f.txt": "one\n" }), edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([BUILD_CHECKED], { setup: FILL }));
    await answer(loop, id, "retry_step");
    expect(runtime.calls[1]?.request.prompt).toContain(TOLD);
    expect(item(id).steps[0]?.attempts[1]?.result).toBe("run_failed");
    await answer(loop, id, "retry_step");
    expect(runtime.calls).toHaveLength(3);
    expect(runtime.calls[2]?.request.prompt).not.toContain("Cannot stage the changes");
  });

  it("a reviewer that is retried after a manual undo does not get the stage failure as feedback from its own step", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED)]);
    const reviewer = fakeRuntime([edits({ "sm/f.txt": "edited\n" }, "Fine.\nVERDICT: approve"), says("Fine.\nVERDICT: approve")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([{ id: "build" }, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "ask" } }], { setup: FILL }));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", stepId: "review" });
    writeFileSync(join(worktreeDir(id), "sm", "f.txt"), "one\n");
    await answer(loop, id, "retry_step");
    expect(reviewer.calls).toHaveLength(2);
    expect(reviewer.calls[1]?.request.prompt).not.toContain("Cannot stage the changes");
  });

  it("a setup that writes different content in a submodule on each attempt does not stop the item", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED], { setup: STAMPING_SETUP }));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
  });

  it("an agent edit is still caught when the setup also writes in the submodule", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits({ ...FIXED, "sm/f.txt": "edited\n" })])), workflow([BUILD_CHECKED], { setup: STAMPING_SETUP }));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringMatching(CHANGED) });
  });

  it("a check that wrote in the submodule before a later check was refused does not stop the retry at the stage", SLOW, async () => {
    // Check 2 is refused by the command policy: the check loop ends early, and check 1's file must not count as the agent's.
    const runtime = fakeRuntime([edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([{ ...BUILD_CHECKED, checks: { commands: ["sh check-sm.sh", "ls > out"] } }], { setup: FILL }));
    expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("The check could not run") });
    await answer(loop, id, "retry_step");
    expect(openDecision(id)?.detail).toContain("The check could not run");
    expect(openDecision(id)?.detail).not.toMatch(CHANGED);
  });

  it("an engine stop while a check runs keeps the check's file out of the agent's changes", SLOW, async () => {
    const first = engine(fakeRuntime([edits(FIXED)]));
    const started = await first.startItem({ workflow: workflow([{ ...BUILD_CHECKED, checks: { commands: ["sh hold-sm.sh"] } }], { setup: FILL }), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    // The check has written its file in the submodule and now waits.
    for (let i = 0; i < 600 && !existsSync(join(repo.path, ...(item(id).worktrees[0]?.dir ?? "x").split("/"), "sm", "coverage.out")); i++) await new Promise((r) => setTimeout(r, 50));
    await first.close();
    setStore(ItemStore.open({ home: tokamaHome, hostId: HOST, clock }).store);
    const second = engine(fakeRuntime([edits(FIXED)]));
    await second.ready;
    await answer(second, id, "retry_step");
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
  });

  it("with two submodules, an edit in one still fails by name after setup took the record of the other again", SLOW, async () => {
    await addSubmodule("sm2");
    await plain(repo.path, "commit", "-q", "-m", "add sm2");
    const id = await start(engine(fakeRuntime([edits({ ...FIXED, "sm2/f.txt": "edited\n" })])), workflow([BUILD_CHECKED], { setup: FILL }));
    expect(openDecision(id)?.detail).toContain(`files changed inside submodule ${item(id).worktrees[0]!.dir}/sm2:`);
  });
});
