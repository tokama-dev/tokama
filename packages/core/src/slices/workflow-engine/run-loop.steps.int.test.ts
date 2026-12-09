import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MERGE_BASE_GIT_VERSION, SNAPSHOT_LIMITS } from "../../kernel/git/index.js";
import { gitAtLeast } from "../../kernel/git/testing/installed-git.js";
import type { AgentRuntime } from "../../kernel/ports/index.js";
import { parseWorkflowRecord, type ItemId, type WorkflowRecord } from "../../kernel/schemas/index.js";
import { builtinWorkflowVersion } from "../workflows/index.js";
import { type AgentCallFact, type RunLoop, type RunLoopDeps } from "./index.js";
import { itemRisk } from "./item-risk.js";
import { answer, BUILD_CHECKED, engine, FIXED, item, log, openDecision, plain, QUIET_CHECKED, repo, root, setRepo, SLOW, start, store, story, tokamaHome, useRunLoopFixture, workflow, worktreeDir, WRONG, type StepInput } from "./testing/run-loop-fixture.js";
import { type Behavior, crashes, edits, editsThenCrashes, fakeRuntime, hangs, says } from "./testing/fake-runtime.js";

// The run loop's item diff, what the agent says, files a read-only step wrote, ended agent calls, checks before the commit question and Commit by itself.

useRunLoopFixture();

describe("run loop: item diff", () => {
  const shown = (files: readonly { path: string; status: string; added: number | null; removed: number | null }[]) => files.map((f) => [f.path, f.status, f.added, f.removed]);

  it("a done item not merged: its commit against the base commit; files left in the worktree after Done are not in it", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });
    expect(await loop.itemDiff(id)).toMatchObject({ ok: true, value: { kind: "worktree", files: [{ path: "app.txt", status: "modified", hunks: [{ lines: ["-broken", "+fixed"] }] }] } });

    writeFileSync(join(worktreeDir(id), "later.txt"), "left after Done\n");
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "worktree") throw new Error(JSON.stringify(diff));
    expect(shown(diff.value.files)).toEqual([["app.txt", "modified", 1, 1]]);
    const { dir, branch, baseCommit } = item(id).worktrees[0]!;
    expect(diff.value.worktree).toEqual({ repoId: "orders-api", dir, branch, baseCommit });
    expect(await plain(worktreeDir(id), "status", "--porcelain")).toBe("?? later.txt");
    // A query records nothing.
    const events = log(id).length;
    await loop.itemDiff(id);
    expect(log(id)).toHaveLength(events);
  });

  it("a done item whose worktree folder is gone still shows its commit; a repo that does not read is an error, not a gone commit", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    rmSync(worktreeDir(id), { recursive: true, force: true });
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "worktree") throw new Error(JSON.stringify(diff));
    expect(shown(diff.value.files)).toEqual([["app.txt", "modified", 1, 1]]);

    rmSync(join(repo.path, ".git"), { recursive: true, force: true });
    const broken = await loop.itemDiff(id);
    expect(broken).toMatchObject({ ok: false, error: { code: "invalid_state", message: expect.stringContaining("Cannot read repo orders-api") } });
    expect(JSON.stringify(broken)).not.toContain(root);
  });

  it("a merged item: the merged commit against the base branch before it; a merge commit against its first parent", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED), edits({ "notes.txt": "new\n" })]));
    const fastForward = await start(loop, workflow([{ id: "build" }]));
    expect((await loop.finishItem(fastForward, "merge")).ok).toBe(true);
    await loop.settled(fastForward);
    const merged = item(fastForward).finish?.merged;
    expect(merged).toMatchObject({ baseBranch: "main" });
    const diff = await loop.itemDiff(fastForward);
    if (!diff.ok || diff.value.kind !== "merged") throw new Error(JSON.stringify(diff));
    expect(diff.value).toMatchObject({ repoId: "orders-api", baseBranch: "main", commit: merged!.commit, parent: item(fastForward).worktrees[0]!.baseCommit });
    expect(shown(diff.value.files)).toEqual([["app.txt", "modified", 1, 1]]);

    // main moves on before the second item merges: Merge makes a merge commit.
    const second = await start(loop, workflow([{ id: "build" }]));
    writeFileSync(join(repo.path, "other.txt"), "on main\n");
    await plain(repo.path, "add", "other.txt");
    await plain(repo.path, "commit", "-q", "-m", "other work");
    const before = await plain(repo.path, "rev-parse", "main");
    expect((await loop.finishItem(second, "merge")).ok).toBe(true);
    await loop.settled(second);
    // Below git 2.40 Finish refuses a merge of a main that moved on, so the item stays unmerged and its diff is the worktree's.
    if (!gitAtLeast(MERGE_BASE_GIT_VERSION)) {
      expect(item(second).finish?.failed?.detail).toMatch(/^Your git is older than 2\.40, /);
      expect(await plain(repo.path, "rev-parse", "main")).toBe(before);
      expect(await loop.itemDiff(second)).toMatchObject({ ok: true, value: { kind: "worktree" } });
      return;
    }
    const viaMerge = await loop.itemDiff(second);
    if (!viaMerge.ok || viaMerge.value.kind !== "merged") throw new Error(JSON.stringify(viaMerge));
    expect(viaMerge.value.parent).toBe(before);
    expect(shown(viaMerge.value.files)).toEqual([["notes.txt", "added", 1, 0]]);
  });

  it("names the folder of an item's files: its worktree, then the repo's checkout once merged, and nothing for a worktree that is gone", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED), edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    expect(await loop.itemTreePath(id)).toMatchObject({ ok: true, value: { path: worktreeDir(id), where: "worktree" } });
    expect(await loop.itemTreePath("00000000000000000000000000" as ItemId)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect((await loop.finishItem(id, "merge")).ok).toBe(true);
    await loop.settled(id);
    expect(await loop.itemTreePath(id)).toMatchObject({ ok: true, value: { path: repo.path, where: "checkout" } });

    const gone = await start(loop, workflow([{ id: "build" }]));
    rmSync(worktreeDir(gone), { recursive: true, force: true });
    expect(await loop.itemTreePath(gone)).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("an item merged by hand before Merge was clicked shows its own commit, not the tip of the base branch", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    const { branch, baseCommit } = item(id).worktrees[0]!;
    const own = await plain(repo.path, "rev-parse", branch!);
    await plain(repo.path, "merge", "-q", "--ff-only", branch!);
    writeFileSync(join(repo.path, "later.txt"), "unrelated\n");
    await plain(repo.path, "add", "later.txt");
    await plain(repo.path, "commit", "-q", "-m", "unrelated work");
    expect((await loop.finishItem(id, "merge")).ok).toBe(true);
    await loop.settled(id);
    expect(item(id).finish?.merged?.commit).not.toBe(own);
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "merged") throw new Error(JSON.stringify(diff));
    expect(diff.value).toMatchObject({ commit: own, parent: baseCommit });
    expect(shown(diff.value.files)).toEqual([["app.txt", "modified", 1, 1]]);
  });

  it("a merged commit that is no longer in the repo is gone, not an error; a repo that does not read is an error", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    expect((await loop.finishItem(id, "merge")).ok).toBe(true);
    await loop.settled(id);
    const commit = item(id).finish!.merged!.commit;
    await plain(repo.path, "reset", "-q", "--hard", item(id).worktrees[0]!.baseCommit!);
    await plain(repo.path, "reflog", "expire", "--expire=now", "--all");
    await plain(repo.path, "gc", "-q", "--prune=now");
    expect(await loop.itemDiff(id)).toEqual({ ok: true, value: { kind: "gone", repoId: "orders-api", commit } });

    rmSync(join(repo.path, ".git"), { recursive: true, force: true });
    const broken = await loop.itemDiff(id);
    expect(broken).toMatchObject({ ok: false, error: { code: "invalid_state", message: expect.stringContaining("Cannot read repo orders-api") } });
    expect(JSON.stringify(broken)).not.toContain(root);
  });

  it("a discarded item, an item that never ran and one that has not ended", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ id: "build" }]));
    expect((await loop.finishItem(id, "discard")).ok).toBe(true);
    await loop.settled(id);
    expect(await loop.itemDiff(id)).toEqual({ ok: true, value: { kind: "none" } });
    expect(await loop.itemDiff("item_00000000-0000-4000-8000-000000000000" as ItemId)).toMatchObject({ ok: false, error: { code: "not_found" } });

    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const hanging = engine(fakeRuntime([hangs(() => running())]));
    const started = await hanging.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    expect(await hanging.itemDiff(started.value)).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    await hanging.stopItem(started.value);
    await hanging.settled(started.value);
  });

  it("a stopped item with its worktree left: what is in the worktree now; refused once its .git file points elsewhere", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    await underWay;
    await loop.stopItem(id);
    await loop.settled(id);
    expect(item(id).state).toBe("stopped");
    expect(await loop.itemDiff(id)).toMatchObject({ ok: true, value: { kind: "worktree", files: [] } });

    writeFileSync(join(worktreeDir(id), "app.txt"), "half fixed\n");
    writeFileSync(join(worktreeDir(id), "draft.txt"), "draft\n");
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "worktree") throw new Error(JSON.stringify(diff));
    expect(shown(diff.value.files)).toEqual([
      ["app.txt", "modified", 1, 1],
      ["draft.txt", "added", 1, 0],
    ]);
    expect(await plain(worktreeDir(id), "diff", "--cached", "--name-only")).toBe("");

    writeFileSync(join(worktreeDir(id), ".gitattributes"), "*.txt filter=x\n");
    expect((await loop.itemDiff(id)).ok).toBe(true);
    writeFileSync(join(worktreeDir(id), ".git"), `gitdir: ${join(root, "elsewhere")}\n`);
    expect(await loop.itemDiff(id)).toMatchObject({ ok: false, error: { code: "invalid_state", message: expect.stringContaining("so Tokama does not read it") } });

    rmSync(worktreeDir(id), { recursive: true, force: true });
    expect(await loop.itemDiff(id)).toEqual({ ok: true, value: { kind: "none" } });
  });

  it("a stopped item with a file over the size limit: the file is left unread, counted as not listed and named", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    await underWay;
    await loop.stopItem(id);
    await loop.settled(id);
    writeFileSync(join(worktreeDir(id), "draft.txt"), "draft\n");
    // Sparse: no disk used, but a hash would read all of it.
    const big = join(worktreeDir(id), "app.bin");
    writeFileSync(big, "");
    truncateSync(big, SNAPSHOT_LIMITS.fileBytes + 1);
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "worktree") throw new Error(JSON.stringify(diff));
    expect(shown(diff.value.files)).toEqual([["draft.txt", "added", 1, 0]]);
    expect(diff.value).toMatchObject({ moreFiles: 1, cut: true, skipped: [{ path: "app.bin", bytes: SNAPSHOT_LIMITS.fileBytes + 1, why: "big" }] });
  });

  it("a tracked file taken out of the index and left big on disk counts once, as left out, not also as deleted", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const loop = engine(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    await underWay;
    await loop.stopItem(id);
    await loop.settled(id);
    await plain(worktreeDir(id), "rm", "--cached", "-q", "app.txt");
    truncateSync(join(worktreeDir(id), "app.txt"), SNAPSHOT_LIMITS.fileBytes + 1);
    const diff = await loop.itemDiff(id);
    if (!diff.ok || diff.value.kind !== "worktree") throw new Error(JSON.stringify(diff));
    expect(diff.value.files).toEqual([]);
    expect(diff.value).toMatchObject({ moreFiles: 1, skipped: [{ path: "app.txt", why: "big" }] });
  });
});

describe("run loop: what the step's agent says", () => {
  const said = (id: ItemId, step = 0, attempt = 0) => item(id).steps[step]?.attempts[attempt]?.said;
  /** The `said` of every `attempt_ended` event in the log, by step and attempt. */
  const logged = (id: ItemId) => log(id).flatMap((event) => (event.type === "attempt_ended" ? [[`${event.stepId}#${event.attempt}`, event.result, event.said?.headline] as const] : []));
  const bigReply = (block: string) => `${Array.from({ length: 450 }, (_, i) => `w${i}`).join(" ")}\n${block}`;

  it("every agent step's prompt asks for the headline block; a step that changes files records its headline and points", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED, "I fixed it.\n\nHEADLINE: Fixed app.txt.\nPOINT: Not run on Windows.")]);
    const id = await start(engine(runtime), workflow([{ id: "build" }]));
    expect(runtime.calls[0]?.request.prompt).toContain("HEADLINE: <one line, at most 140 characters");
    expect(runtime.calls[0]?.request.prompt).not.toContain("VERDICT");
    expect(said(id)).toEqual({ source: "headline", headline: "Fixed app.txt.", points: ["Not run on Windows."], morePoints: 0, bodyBytes: "I fixed it.".length });
  });

  it("a reply without the block shows its first lines; nothing fails or retries", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED, "Fixed app.txt.\nIt now says fixed.\nMore.")]);
    const id = await start(engine(runtime), workflow([{ id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(runtime.calls).toHaveLength(1);
    expect(said(id)).toMatchObject({ source: "first_lines", headline: "Fixed app.txt.", points: ["It now says fixed.", "More."] });
  });

  it("a reply over 256 KB gets its headline from the block at its end, and body counts for the whole reply", SLOW, async () => {
    const body = "one line of a long reply\n".repeat(12_000);
    const id = await start(engine(fakeRuntime([edits(FIXED, `${body}\nHEADLINE: Fixed app.txt.\nPOINT: Long reply.\nREAD: yes`)])), workflow([{ id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(said(id)).toMatchObject({ source: "headline", headline: "Fixed app.txt.", points: ["Long reply."], readMinutes: expect.any(Number) });
    expect(said(id)?.bodyBytes).toBeGreaterThan(290_000);
  });

  it("a reply over 256 KB without a block records no headline, not a piece of its middle", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits(FIXED, "one line of a long reply\n".repeat(12_000))])), workflow([{ id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(said(id)).toBeUndefined();
  });

  it("an empty reply records no headline", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits(FIXED, "")])), workflow([{ id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(said(id)).toBeUndefined();
  });

  it("a run failure records none", SLOW, async () => {
    const id = await start(engine(fakeRuntime([crashes("quota", "You've hit your limit")])), workflow([{ id: "build" }]));
    expect(logged(id)).toEqual([["build#1", "run_failed", undefined]]);
  });

  it("must-read: a step you approve that changed nothing; not one that changed files", SLOW, async () => {
    const plan = fakeRuntime([says("A plan.\nHEADLINE: Use a lookup table.")]);
    const first = await start(engine(plan), workflow([{ id: "plan", agentId: "reviewer", doneWhen: "you approve" }]));
    expect(said(first)).toMatchObject({ headline: "Use a lookup table.", readMinutes: 1 });

    const changed = fakeRuntime([edits(FIXED, "Done.\nHEADLINE: Fixed app.txt.")]);
    const second = await start(engine(changed), workflow([{ id: "plan", doneWhen: "you approve" }]));
    expect(said(second)).not.toHaveProperty("readMinutes");
  });

  it("must-read: the last step of a workflow that ends with findings or a document", SLOW, async () => {
    const loop = engine(fakeRuntime([says("Looked.\nHEADLINE: The index is missing."), says(`${"word ".repeat(150)}\nHEADLINE: Cause found.`)]));
    const id = await start(loop, workflow([{ id: "scope" }, { id: "report" }], { finish: ["findings"], uses: { repos: { picked: "read", named: [] }, connections: [] } }));
    expect(said(id, 0)).not.toHaveProperty("readMinutes");
    expect(said(id, 1)).toMatchObject({ headline: "Cause found.", readMinutes: 1 });
  });

  it("must-read: the agent's own flag counts only for a reply of 150 words or more", SLOW, async () => {
    const small = await start(engine(fakeRuntime([edits(FIXED, "Done.\nHEADLINE: Fixed it.\nREAD: yes")])), workflow([{ id: "build" }]));
    expect(said(small)).not.toHaveProperty("readMinutes");
    const big = await start(engine(fakeRuntime([edits(FIXED, bigReply("HEADLINE: A design.\nREAD: yes"))])), workflow([{ id: "build" }]));
    expect(said(big)).toMatchObject({ headline: "A design.", readMinutes: 3 });
  });

  it("from a step's second attempt on the prompt asks for the whole change and a SINCE line, and the attempt records both; the first attempt and a reviewer ask as before", SLOW, async () => {
    const builder = fakeRuntime([edits(WRONG, "Tried.\nHEADLINE: First try."), edits(FIXED, "Again.\nHEADLINE: Fixed app.txt.\nSINCE: Made the check pass.")]);
    const id = await start(engine(builder), workflow([BUILD_CHECKED]));
    expect(builder.calls[0]?.request.prompt).toContain("the most important thing you did or found");
    expect(builder.calls[0]?.request.prompt).not.toContain("SINCE:");
    expect(builder.calls[1]?.request.prompt).toContain("what the whole change does now");
    expect(builder.calls[1]?.request.prompt).toContain("SINCE: <one line");
    const attempts = item(id).steps[0]!.attempts;
    expect(attempts.map((attempt) => attempt.why)).toEqual(["first", "checks_failed"]);
    expect(attempts[0]?.said?.since).toBeUndefined();
    expect(attempts[1]?.said).toMatchObject({ headline: "Fixed app.txt.", since: "Made the check pass." });
  });

  it("a SINCE line the first attempt wrote is not recorded, and a later attempt without one has none", SLOW, async () => {
    const builder = fakeRuntime([edits(WRONG, "Tried.\nHEADLINE: First try.\nSINCE: Nothing yet."), edits(FIXED, "Again.\nHEADLINE: Second try.")]);
    const id = await start(engine(builder), workflow([BUILD_CHECKED]));
    const attempts = item(id).steps[0]!.attempts;
    expect(attempts[0]?.said?.since).toBeUndefined();
    expect(attempts[1]?.said?.since).toBeUndefined();
    expect(attempts[1]?.said?.headline).toBe("Second try.");
  });

  it("a review loop: each attempt of the editing step records its tree and what it changed since the attempt before, the first against the base commit; the reviewer records none", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED, "Built.\nHEADLINE: Built it."), edits({ "app.txt": "fixed\nwith a test\n" }, "Built.\nHEADLINE: Built it with a test.\nSINCE: Added a test line.")]);
    const reviewer = fakeRuntime([says("Add a test.\nHEADLINE: A test is missing.\nVERDICT: changes"), says("Looks good.\n\nVERDICT: approve\nHEADLINE: Ready.")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(
      loop,
      workflow([
        { id: "build", maxAttempts: 2 },
        { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2 },
      ]),
    );
    const [build, review] = item(id).steps;
    expect(build!.attempts.map((attempt) => attempt.why)).toEqual(["first", "changes_requested"]);
    expect(build!.attempts[0]?.delta).toEqual({ files: 1, added: 1, removed: 1 });
    // Against the first attempt's tree, not the base commit: one line added and none removed.
    expect(build!.attempts[1]?.delta).toEqual({ files: 1, added: 1, removed: 0 });
    expect(build!.attempts[0]?.endTree).toMatch(/^[0-9a-f]{40}$/);
    expect(build!.attempts[1]?.endTree).not.toBe(build!.attempts[0]?.endTree);
    expect(review!.attempts.map((attempt) => [attempt.endTree, attempt.delta])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
    expect(builder.calls[1]?.request.prompt).toContain("SINCE: <one line");
    expect(reviewer.calls[0]?.request.prompt).not.toContain("SINCE:");
    expect(reviewer.calls[1]?.request.prompt).not.toContain("SINCE:");
    expect(review!.attempts.map((attempt) => attempt.why)).toEqual(["first", undefined]);
  });

  it("checks pass: a passed attempt and a failed one each record what the agent said", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(WRONG, "Tried.\nHEADLINE: First try."), edits(FIXED, "Again.\nHEADLINE: Second try.")]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(logged(id)).toEqual([
      ["build#1", "failed", "First try."],
      ["build#2", "passed", "Second try."],
    ]);
  });

  it("a reviewer's prompt has the headline rule above the verdict rule; its attempts record the headline for both verdicts, written above or below the verdict", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const builder = fakeRuntime([edits(FIXED, "Built.\nHEADLINE: Built it."), edits({ "app.txt": "fixed\nwith a test\n" }, "Built.\nHEADLINE: Added a test.")]);
    const reviewer = fakeRuntime([says("Add a test.\nHEADLINE: One test is missing.\nPOINT: app.txt\nVERDICT: changes"), says("Looks good.\n\nVERDICT: approve\nHEADLINE: Ready to merge.")]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const tpl = workflow([
      { id: "build", maxAttempts: 2 },
      { id: "review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2 },
    ]);
    const id = await start(loop, tpl);
    expect(item(id).state).toBe("done");
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt.indexOf("HEADLINE: <one line")).toBeGreaterThan(-1);
    expect(prompt.indexOf("HEADLINE: <one line")).toBeLessThan(prompt.indexOf("VERDICT: approve"));
    expect(builder.calls[0]?.request.prompt).not.toContain("VERDICT");
    expect(logged(id)).toEqual([
      ["build#1", "passed", "Built it."],
      ["review#1", "failed", "One test is missing."],
      ["build#2", "passed", "Added a test."],
      ["review#2", "passed", "Ready to merge."],
    ]);
  });

  it("a step that changes a protected file still records the headline of its reply", SLOW, async () => {
    const loop = engine(fakeRuntime([edits({ ...FIXED, "package.json": "{}\n" }, "Done.\nHEADLINE: Fixed app.txt.")]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(logged(id)).toEqual([["build#1", "passed", "Fixed app.txt."]]);
  });

});

describe("run loop: what a step that may not edit wrote is put back", () => {
  const attemptFile = (id: ItemId, attempt: string, name: string) => join(tokamaHome, "items", id, "attempts", attempt, name);
  const ended = (id: ItemId, stepId: string) => log(id).find((event) => event.type === "attempt_ended" && event.stepId === stepId);
  /** The state of the working folder a later call starts from, read at the start of that call. */
  const startState = (seen: { cwd?: string; files?: Record<string, string | undefined> }, names: readonly string[], next: Behavior): Behavior =>
    async function* (call) {
      seen.cwd = call.request.cwd;
      seen.files = Object.fromEntries(names.map((name) => [name, existsSync(join(call.request.cwd, name)) ? readFileSync(join(call.request.cwd, name), "utf8") : undefined]));
      yield* next(call);
    };

  it("a read-only step of a reading workflow: the file it wrote is gone, listed, counted on the attempt, and not in any commit", SLOW, async () => {
    const before = await plain(repo.path, "rev-parse", "main");
    const READ = { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] };
    const id = await start(engine(fakeRuntime([edits({ "notes.txt": "wrote\n" }, "Done.\nHEADLINE: Wrote a note.")])), workflow([{ id: "answer" }], READ));
    expect(item(id).state).toBe("done");
    expect(readFileSync(attemptFile(id, "answer-1", "discarded.txt"), "utf8")).toBe("notes.txt\n");
    expect(ended(id, "answer")).toMatchObject({ result: "passed", discarded: 1 });
    expect(item(id).steps[0]?.attempts[0]?.discarded).toBe(1);
    expect(item(id).outcome?.commits).toBeUndefined();
    expect(await plain(repo.path, "rev-parse", "main")).toBe(before);
  });

  it("commits under the builder's headline, not the cut task text; the reviewer's headline does not count", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED, "Done.\nHEADLINE: Round app.txt amounts to cents"), says("Fine.\nHEADLINE: Reads well\nVERDICT: approve")]);
    const id = await start(engine(runtime), workflow([QUIET_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    expect(item(id).state).toBe("done");
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(await plain(repo.path, "log", "-1", "--format=%s", commit!)).toBe("tokama: Round app.txt amounts to cents");
  });

  it("a reviewer's file is gone after the review, and the commit holds the builder's work only", SLOW, async () => {
    const runtime = fakeRuntime([edits(FIXED), edits({ "scratch.txt": "review notes\n" }, "Looks good.\nVERDICT: approve")]);
    const id = await start(engine(runtime), workflow([QUIET_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]));
    expect(item(id).state).toBe("done");
    expect(item(id).steps[1]?.attempts[0]).toMatchObject({ result: "passed", discarded: 1 });
    expect(item(id).steps[0]?.attempts[0]).not.toHaveProperty("discarded");
    expect(readFileSync(attemptFile(id, "review-1", "discarded.txt"), "utf8")).toBe("scratch.txt\n");
    expect(existsSync(attemptFile(id, "build-1", "discarded.txt"))).toBe(false);
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(await plain(repo.path, "show", "--name-only", "--format=", commit!)).toBe("app.txt");
    expect(await plain(repo.path, "ls-tree", "--name-only", commit!)).not.toContain("scratch.txt");
  });

  it("a stopped step that may not edit has its file put back too", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const writesThenHangs: Behavior = async function* (call) {
      writeFileSync(join(call.request.cwd, "scratch.txt"), "half a build\n");
      yield* hangs(() => running())(call);
    };
    const READ = { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] };
    const loop = engine(fakeRuntime([writesThenHangs]));
    const started = await loop.startItem({ workflow: workflow([{ id: "answer" }], READ), repoId: repo.id, text: "Look" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    expect(item(started.value).state).toBe("stopped");
    expect(existsSync(join(worktreeDir(started.value), "scratch.txt"))).toBe(false);
    expect(readFileSync(attemptFile(started.value, "answer-1", "discarded.txt"), "utf8")).toBe("scratch.txt\n");
  });

  it("a plan step's file is gone before the build step starts, and the commit holds the build step's file only", SLOW, async () => {
    const seen: { cwd?: string; files?: Record<string, string | undefined> } = {};
    const runtime = fakeRuntime([edits({ "plan.md": "the plan\n" }, "Plan.\nHEADLINE: A plan."), startState(seen, ["plan.md", "app.txt"], edits(FIXED))]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([{ id: "plan", agentId: "reviewer", doneWhen: "you approve" }, { id: "build" }]));
    expect(openDecision(id)?.kind).toBe("plan_approval");
    expect(existsSync(join(worktreeDir(id), "plan.md"))).toBe(false);
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
    // The build step started from the tree before the plan, not one with the plan's file in it.
    expect(seen.files).toEqual({ "plan.md": undefined, "app.txt": "broken\n" });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ discarded: 1 });
    expect(item(id).steps[1]?.attempts[0]).not.toHaveProperty("discarded");
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(await plain(repo.path, "show", "--name-only", "--format=", commit!)).toBe("app.txt");
  });

  describe("a read-only step that is stopped by the branch guard, then retried", () => {
    const PLAN = [{ id: "plan", agentId: "reviewer", doneWhen: "you approve" }, { id: "build" }] as const;
    /** The plan step's first call: it writes a file that no branch needs and makes a branch, which stops the attempt. */
    const leavesAFileAndABranch: Behavior = async function* (call) {
      writeFileSync(join(call.request.cwd, "leftover.txt"), "test output\n");
      await plain(repo.path, "branch", "side");
      yield* says("Plan.\nHEADLINE: A plan.")(call);
    };

    it("the file is put back before the stop, so the retry and the step after it do not start from it, and the commit does not hold it", SLOW, async () => {
      const seen: { cwd?: string; files?: Record<string, string | undefined> } = {};
      const runtime = fakeRuntime([leavesAFileAndABranch, edits({}, "Plan.\nHEADLINE: A plan."), startState(seen, ["leftover.txt", "app.txt"], edits(FIXED))]);
      const loop = engine(runtime);
      const id = await start(loop, workflow([...PLAN]));
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("Branch side was created") });
      // Already put back, while the decision waits.
      expect(existsSync(join(worktreeDir(id), "leftover.txt"))).toBe(false);
      expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", discarded: 1 });
      expect(readFileSync(attemptFile(id, "plan-1", "discarded.txt"), "utf8")).toBe("leftover.txt\n");
      await plain(repo.path, "branch", "-D", "side");
      await answer(loop, id, "retry_step");
      expect(openDecision(id)?.kind).toBe("plan_approval");
      await answer(loop, id, "approve");
      expect(item(id).state).toBe("done");
      expect(seen.files).toEqual({ "leftover.txt": undefined, "app.txt": "broken\n" });
      const commit = item(id).outcome?.commits?.[0]?.commit;
      expect(await plain(repo.path, "show", "--name-only", "--format=", commit!)).toBe("app.txt");
    });

    it("a file that an attempt left behind when the engine died is put back when the step starts again", SLOW, async () => {
      const seen: { cwd?: string; files?: Record<string, string | undefined> } = {};
      const runtime = fakeRuntime([leavesAFileAndABranch, startState(seen, ["leftover.txt"], edits({}, "Plan.\nHEADLINE: A plan.")), edits(FIXED)]);
      const loop = engine(runtime);
      const id = await start(loop, workflow([...PLAN]));
      expect(openDecision(id)?.kind).toBe("run_failure");
      // As a killed engine leaves it: the attempt never marked its start tree as put back, and the file is in the worktree.
      const marker = attemptFile(id, "plan-1", "before-tree.txt");
      const [tree] = readFileSync(marker, "utf8").split("\n");
      expect(readFileSync(marker, "utf8")).toBe(`${tree}\ndone\n`);
      writeFileSync(marker, `${tree}\n`);
      writeFileSync(join(worktreeDir(id), "leftover.txt"), "left by the killed call\n");
      await plain(repo.path, "branch", "-D", "side");
      await answer(loop, id, "retry_step");
      expect(seen.files).toEqual({ "leftover.txt": undefined });
      expect(existsSync(join(worktreeDir(id), "leftover.txt"))).toBe(false);
      await answer(loop, id, "approve");
      expect(item(id).state).toBe("done");
      const commit = item(id).outcome?.commits?.[0]?.commit;
      expect(await plain(repo.path, "show", "--name-only", "--format=", commit!)).toBe("app.txt");
    });

    it("a file left behind two attempts ago is put back when the attempt between them failed before it could", SLOW, async () => {
      const seen: { cwd?: string; files?: Record<string, string | undefined> } = {};
      const runtime = fakeRuntime([leavesAFileAndABranch, startState(seen, ["leftover.txt"], edits({}, "Plan.\nHEADLINE: A plan.")), edits(FIXED)]);
      let noRuntime = false;
      const loop = engine(runtime, { runtime: () => (noRuntime ? undefined : runtime) });
      const id = await start(loop, workflow([...PLAN]));
      expect(openDecision(id)?.kind).toBe("run_failure");
      const marker = attemptFile(id, "plan-1", "before-tree.txt");
      const [tree] = readFileSync(marker, "utf8").split("\n");
      writeFileSync(marker, `${tree}\n`);
      writeFileSync(join(worktreeDir(id), "leftover.txt"), "left by the killed call\n");
      await plain(repo.path, "branch", "-D", "side");
      // The second attempt fails before it reaches the restore, so it writes no start tree of its own.
      noRuntime = true;
      await answer(loop, id, "retry_step");
      expect(openDecision(id)).toMatchObject({ kind: "run_failure", detail: expect.stringContaining("No runtime") });
      expect(existsSync(attemptFile(id, "plan-2", "before-tree.txt"))).toBe(false);
      noRuntime = false;
      await answer(loop, id, "retry_step");
      expect(seen.files).toEqual({ "leftover.txt": undefined });
      expect(existsSync(join(worktreeDir(id), "leftover.txt"))).toBe(false);
    });
  });

  it("an edited tracked file and a deleted tracked file come back, a new folder goes, and an ignored cache file stays", SLOW, async () => {
    const seen: { cwd?: string; files?: Record<string, string | undefined> } = {};
    const messes: Behavior = async function* (call) {
      const { cwd } = call.request;
      writeFileSync(join(cwd, "app.txt"), "changed by the step\n");
      unlinkSync(join(cwd, "check.sh"));
      mkdirSync(join(cwd, "scratch", "deep"), { recursive: true });
      writeFileSync(join(cwd, "scratch", "deep", "out.txt"), "x\n");
      mkdirSync(join(cwd, "node_modules"), { recursive: true });
      writeFileSync(join(cwd, "node_modules", "cache.bin"), "cache\n");
      yield* says("Looked around.")(call);
    };
    const runtime = fakeRuntime([messes, startState(seen, ["app.txt", "check.sh", "scratch/deep/out.txt", "node_modules/cache.bin"], edits(FIXED))]);
    const id = await start(engine(runtime), workflow([{ id: "look", agentId: "reviewer" }, { id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(seen.files).toEqual({ "app.txt": "broken\n", "check.sh": "pwd\ngrep -q fixed app.txt || exit 3\necho ran > check-output.txt\n", "scratch/deep/out.txt": undefined, "node_modules/cache.bin": "cache\n" });
    // Three paths differ: the edited file, the deleted file and the new one; the folders and the ignored file are not counted.
    expect(readFileSync(attemptFile(id, "look-1", "discarded.txt"), "utf8").split("\n").filter((line) => line !== "").sort()).toEqual(["app.txt", "check.sh", "scratch/deep/out.txt"]);
    expect(ended(id, "look")).toMatchObject({ discarded: 3 });
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect(await plain(repo.path, "show", "--name-only", "--format=", commit!)).toBe("app.txt");
    expect(await plain(repo.path, "show", `${commit}:check.sh`)).toContain("check-output.txt");
  });

  it("a read-only step that wrote nothing leaves no list and no count", SLOW, async () => {
    const id = await start(engine(fakeRuntime([says("Looks fine."), edits(FIXED)])), workflow([{ id: "look", agentId: "reviewer" }, { id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(item(id).steps[0]?.attempts[0]).not.toHaveProperty("discarded");
    expect(ended(id, "look")).not.toHaveProperty("discarded");
    expect(existsSync(attemptFile(id, "look-1", "discarded.txt"))).toBe(false);
  });

  it("an ignored file alone is not a difference: no restore, no list", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits({ "node_modules/cache.bin": "cache\n" }, "Looked."), edits(FIXED)])), workflow([{ id: "look", agentId: "reviewer" }, { id: "build" }]));
    expect(item(id).state).toBe("done");
    expect(item(id).steps[0]?.attempts[0]).not.toHaveProperty("discarded");
    expect(existsSync(attemptFile(id, "look-1", "discarded.txt"))).toBe(false);
  });

  it("puts back what a read-only step wrote even when its call crashed afterwards", SLOW, async () => {
    const id = await start(engine(fakeRuntime([editsThenCrashes({ "half.txt": "x\n" })])), workflow([{ id: "look", agentId: "reviewer" }, { id: "build" }]));
    // The run failure asks the person; the half-written file is already gone from the worktree.
    expect(openDecision(id)?.kind).toBe("run_failure");
    expect(existsSync(join(worktreeDir(id), "half.txt"))).toBe(false);
    expect(readFileSync(attemptFile(id, "look-1", "discarded.txt"), "utf8")).toBe("half.txt\n");
    expect(ended(id, "look")).toMatchObject({ result: "run_failed", discarded: 1 });
  });

  it("a step that may edit keeps what it wrote, with no list and no count", SLOW, async () => {
    const id = await start(engine(fakeRuntime([edits({ ...FIXED, "extra.txt": "kept\n" })])), workflow([{ id: "build" }]));
    expect(item(id).steps[0]?.attempts[0]).not.toHaveProperty("discarded");
    expect(existsSync(attemptFile(id, "build-1", "discarded.txt"))).toBe(false);
    const commit = item(id).outcome?.commits?.[0]?.commit;
    expect((await plain(repo.path, "show", "--name-only", "--format=", commit!)).split("\n").sort()).toEqual(["app.txt", "extra.txt"]);
  });
});

describe("run loop: agent calls that ended", () => {
  const GUARD = { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 };
  const AGENT_ONLY: StepInput = { id: "build", agentId: "builder", doneWhen: "agent finishes", maxAttempts: 1 };

  /** Runs a command again and again (the same one, or a new one each turn) until a guard stops the call. */
  const keepsRunning = (distinct: boolean): Behavior =>
    async function* (call) {
      for (let i = 0; !call.signal.aborted && i < 1000; i++) {
        yield { type: "turn" };
        yield { type: "tool_call", id: `ls-${i}`, name: "Bash", kind: "command", input: { command: distinct ? `ls ${i}` : "ls" } };
        await new Promise((resolve) => setImmediate(resolve));
      }
      yield { type: "end", outcome: "aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    };

  /** A loop that collects what it is told, and how many calls the item's log held at that moment. */
  function watched(runtime: AgentRuntime, overrides: Partial<RunLoopDeps> = {}) {
    const facts: { fact: AgentCallFact; usageRecorded: number }[] = [];
    const loop = engine(runtime, { onAgentCall: (fact) => facts.push({ fact, usageRecorded: item(fact.itemId).calls?.length ?? 0 }), ...overrides });
    return { loop, facts };
  }

  it("tells the call after its usage is recorded, with the first event and the tool calls", SLOW, async () => {
    const { loop, facts } = watched(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(facts).toHaveLength(1);
    const [{ fact, usageRecorded }] = facts as [(typeof facts)[number]];
    expect(usageRecorded).toBe(1);
    expect(fact).toMatchObject({ itemId: id, stepId: "build", attempt: 1, agent: { id: "builder" }, workflow: { id: "quick-fix" }, call: { end: { outcome: "completed" }, toolCalls: 1 } });
    expect(fact.call.firstEventAt).toEqual(expect.any(Number));
    expect(fact).not.toHaveProperty("abortedBy");
  });

  it("records the built-in workflow's shipped version at start and tells it with each call; a workflow that does not ship has none", SLOW, async () => {
    const { loop, facts } = watched(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([BUILD_CHECKED], { id: "quick-change" }));
    expect(item(id).workflowVersion).toBe(builtinWorkflowVersion("quick-change"));
    expect(item(id).workflowVersion).toMatch(/^[0-9a-f]{8}$/);
    expect(facts[0]?.fact.workflowVersion).toBe(item(id).workflowVersion);

    const other = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED], { id: "not-shipped", ref: "orders-api/not-shipped" }));
    expect(item(other).workflowVersion).toBeUndefined();
    const custom = await start(engine(fakeRuntime([edits(FIXED)])), workflow([BUILD_CHECKED], { source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/quick-fix.yaml" } }));
    expect(item(custom).workflowVersion).toBeUndefined();
  });

  it.each(["sandbox_refused", "cli_missing", "output_unreadable"] as const)("a crash the runtime names (%s) is kept on the attempt; one it does not name, and a quota failure, carry none", SLOW, async (problem) => {
    const named = await start(engine(fakeRuntime([crashes("crash", "It did not run", problem)])), workflow([{ id: "build" }]));
    expect(item(named).steps[0]?.attempts[0]).toMatchObject({ result: "run_failed", failure: "crash", problem });
    const plain = await start(engine(fakeRuntime([crashes("crash")])), workflow([{ id: "build" }]));
    expect(item(plain).steps[0]?.attempts[0]).toMatchObject({ failure: "crash" });
    expect(item(plain).steps[0]?.attempts[0]).not.toHaveProperty("problem");
    const quota = await start(engine(fakeRuntime([crashes("quota", "limit", problem)])), workflow([{ id: "build" }]));
    expect(item(quota).steps[0]?.attempts[0]).toMatchObject({ failure: "quota" });
    expect(item(quota).steps[0]?.attempts[0]).not.toHaveProperty("problem");
  });

  it("tells each attempt of a step once", SLOW, async () => {
    const { loop, facts } = watched(fakeRuntime([edits(WRONG), edits(FIXED)]));
    await start(loop, workflow([BUILD_CHECKED]));
    expect(facts.map(({ fact }) => fact.attempt)).toEqual([1, 2]);
  });

  it.each([
    ["a failed call", [crashes("quota")], GUARD, "failed", null],
    ["a silent agent", [hangs()], { ...GUARD, silentMs: 300 }, "aborted", "silent"],
    ["an agent frozen in a tool call", [hangs(undefined, true)], { ...GUARD, toolSilentMs: 300 }, "aborted", "tool_silent"],
    ["a call past the timeout", [hangs()], { ...GUARD, timeoutMs: 300 }, "aborted", "timeout"],
    ["an agent that repeats a command", [keepsRunning(false)], GUARD, "aborted", "repeat_limit"],
    ["an agent past the turn cap", [keepsRunning(true)], { ...GUARD, repeatLimit: 0, turnCap: 5 }, "aborted", "turn_cap"],
  ] as const)("tells %s, with the guard that stopped it and no one to blame", SLOW, async (_name, script, guard, outcome, stop) => {
    const { loop, facts } = watched(fakeRuntime([...script]), { guard });
    await start(loop, workflow([AGENT_ONLY]));
    expect(facts[0]?.fact).toMatchObject({ call: { end: { outcome }, guard: { stop } } });
    expect(facts[0]?.fact).not.toHaveProperty("abortedBy");
  });

  it("tells a call the engineer stopped before the abort returns, as stopped by the user", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const { loop, facts } = watched(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    await loop.stopItem(started.value);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ usageRecorded: 1, fact: { abortedBy: "user", call: { end: { outcome: "aborted" }, guard: { stop: null } } } });
  });

  it("tells a call that the engine's close stopped, as an engine restart", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const { loop, facts } = watched(fakeRuntime([hangs(() => running())]));
    const started = await loop.startItem({ workflow: workflow([BUILD_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    await loop.close();
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ fact: { abortedBy: "engine_restart", call: { end: { outcome: "aborted" } } } });
  });

  it("stopStarting: a running item goes on to its end, a new start and other commands are refused, queries still answer", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held: Behavior = async function* (call) {
      running();
      await gate;
      yield* edits(FIXED)(call);
    };
    const loop = engine(fakeRuntime([held]));
    const started = await loop.startItem({ workflow: workflow([QUIET_CHECKED]), repoId: repo.id, text: "Fix it" });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;

    loop.stopStarting();
    expect(await loop.startItem({ workflow: workflow([QUIET_CHECKED]), repoId: repo.id, text: "Another" })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await loop.stopItem(started.value)).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(store.list()).toHaveLength(1);
    const output = await loop.stepOutput(started.value, 0, 1);
    expect(output.ok || output.error.code !== "invalid_state").toBe(true);

    release();
    await loop.settled(started.value);
    expect(item(started.value).state).toBe("done");
    await loop.close();
  });

  it("tells nothing for a step that failed before its agent started", SLOW, async () => {
    const { loop, facts } = watched(fakeRuntime([edits(FIXED)]), { agent: () => ({ problem: "agents/builder.md line 3: tools must be read-only or edit" }) });
    await start(loop, workflow([BUILD_CHECKED]));
    const noRuntime = watched(fakeRuntime([edits(FIXED)]), { runtime: () => undefined });
    await start(noRuntime.loop, workflow([BUILD_CHECKED]));
    expect(facts).toEqual([]);
    expect(noRuntime.facts).toEqual([]);
  });

  it("goes on when the report throws", SLOW, async () => {
    const logged: string[] = [];
    const loop = engine(fakeRuntime([edits(FIXED)]), {
      onAgentCall: () => {
        throw new Error("boom");
      },
      log: (message) => logged.push(message),
    });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id).state).toBe("done");
    expect(logged.some((line) => line.includes("was not reported"))).toBe(true);
  });
});

describe("run loop: checks before the commit question", () => {
  const CHANGE: StepInput = { id: "change", doneWhen: "you approve", maxAttempts: 3 };
  const withChecks = (...checks: string[]) => {
    setRepo({ ...repo, checks });
  };
  const riskOf = (id: ItemId) => {
    const record = parseWorkflowRecord(item(id).workflow.record);
    return itemRisk(item(id), record.ok ? record.value : undefined).risk;
  };

  it("runs the repo's checks before it asks; the attempt holds the checked tree, and the item is rated checked", SLOW, async () => {
    withChecks("grep -q fixed app.txt");
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([CHANGE]));
    expect(story(id)).toEqual(expect.arrayContaining(["check grep -q fixed app.txt passed", "decision plan_approval change"]));
    expect(story(id).indexOf("check grep -q fixed app.txt passed")).toBeLessThan(story(id).indexOf("decision plan_approval change"));
    const asked = openDecision(id)!;
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed", tree: asked.tree, checks: [{ command: "grep -q fixed app.txt", passed: true }] });
    expect(asked.detail).not.toContain("failed");
    expect(asked.detail).not.toContain("No checks ran");
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked"] });
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked"] });
    expect(await plain(repo.path, "rev-parse", `${item(id).outcome?.commits?.[0]?.commit}^{tree}`)).toBe(asked.tree);
  });

  it("says no checks ran only when no step of the item ran one: an earlier step's own checks keep the question quiet", SLOW, async () => {
    withChecks();
    const loop = engine(fakeRuntime([edits(FIXED), edits(FIXED)]));
    const id = await start(loop, workflow([QUIET_CHECKED, { id: "polish", doneWhen: "you approve", maxAttempts: 3 }]));
    const asked = openDecision(id)!;
    expect(item(id).steps[0]?.attempts[0]?.checks).toMatchObject([{ command: "grep -q fixed app.txt", passed: true }]);
    expect(asked).toMatchObject({ kind: "plan_approval", stepId: "polish" });
    expect(asked.detail).toContain("Nothing is committed until you approve");
    expect(asked.detail).not.toContain("No checks ran");
  });

  it("a failed check does not stop the question: it says so, and Approve commits the tree it covers, rated as no checks passed", SLOW, async () => {
    withChecks("grep -q fixed app.txt", "cat app.txt");
    const loop = engine(fakeRuntime([edits(WRONG)]));
    const id = await start(loop, workflow([CHANGE]));
    const asked = openDecision(id)!;
    expect(asked).toMatchObject({ kind: "plan_approval", detail: expect.stringContaining(" 1 of 2 check commands failed. ") });
    expect(story(id)).toContain("check grep -q fixed app.txt exit 1");
    // Failed checks record no tree: no check passed on it.
    expect(item(id).steps[0]?.attempts[0]?.tree).toBeUndefined();
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["no_checks"] });
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "rev-parse", `${item(id).outcome?.commits?.[0]?.commit}^{tree}`)).toBe(asked.tree);
    expect(riskOf(id)?.reasons).toContain("no_checks");
  });

  it("Request changes after a failed check sends the failed output with the note, and the next attempt's checks count", SLOW, async () => {
    withChecks("grep -q fixed app.txt");
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const loop = engine(runtime);
    const id = await start(loop, workflow([CHANGE]));
    const resolved = await loop.resolveDecision(id, openDecision(id)!.id, "request_changes", "It must say fixed.");
    if (!resolved.ok) throw new Error(resolved.error.message);
    await loop.settled(id);
    const prompt = runtime.calls[1]!.request.prompt;
    expect(prompt).toContain("You asked for changes:\nIt must say fixed.");
    expect(prompt).toContain('name="last check output"');
    expect(prompt).toContain("$ grep -q fixed app.txt (exit 1)");
    expect(runtime.calls[0]!.request.prompt).not.toContain("last check output");
    const asked = openDecision(id)!;
    expect(asked.detail).not.toContain("failed");
    expect(item(id).steps[0]?.attempts[1]).toMatchObject({ tree: asked.tree });
    // The note is a note on the item and this fake agent wrote no NOTE line for it: nobody checked it.
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["note_unchecked"] });
  });

  it("a repo with no checks runs nothing and is rated as no checks ran", SLOW, async () => {
    withChecks();
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([CHANGE]));
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual([]);
    expect(openDecision(id)?.kind).toBe("plan_approval");
    expect(riskOf(id)).toEqual({ level: "high", reasons: ["no_checks"] });
  });

  it("the step's own checks replace the repo's", SLOW, async () => {
    withChecks("exit 1");
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([{ ...CHANGE, checks: { commands: ["grep -q fixed app.txt"] } }]));
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual(["check grep -q fixed app.txt passed"]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked"] });
  });

  it("a check that writes a file changes the tree: the question covers the new tree, and the checks do not count for it", SLOW, async () => {
    // The default check writes check-output.txt, which is not ignored.
    withChecks("sh check.sh");
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([CHANGE]));
    const asked = openDecision(id)!;
    expect(asked.change?.files).toBe(2);
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ checks: [{ passed: true }] });
    expect(item(id).steps[0]?.attempts[0]?.tree).toBeUndefined();
    expect(riskOf(id)?.reasons).toContain("no_checks");
  });

  it("a step that is not the last runs no checks, and a step that changed nothing runs none either", SLOW, async () => {
    withChecks("grep -q fixed app.txt");
    const first = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ ...CHANGE, id: "plan" }, { id: "build" }]));
    expect(story(first).filter((line) => line.startsWith("check "))).toEqual([]);
    const quiet = await start(engine(fakeRuntime([says("Nothing to do.")])), workflow([CHANGE]));
    expect(story(quiet).filter((line) => line.startsWith("check "))).toEqual([]);
  });

  it("a tree that a step already passed the checks on is not checked again", SLOW, async () => {
    withChecks("grep -q fixed app.txt");
    const loop = engine(fakeRuntime([edits(FIXED), says("Nothing more to change.")]));
    const id = await start(loop, workflow([QUIET_CHECKED, CHANGE]));
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual(["check grep -q fixed app.txt passed"]);
    expect(riskOf(id)).toEqual({ level: "low", reasons: ["small_checked"] });
  });

  it("a tree that passed a checks step's own commands is not checked again with the repo's: the step before the commit takes those commands", SLOW, async () => {
    withChecks("grep -q fixed app.txt", "grep -c fixed app.txt");
    const loop = engine(fakeRuntime([edits(FIXED), says("Nothing more to change.")]));
    const id = await start(loop, workflow([QUIET_CHECKED, CHANGE]));
    expect(story(id).filter((line) => line.startsWith("check "))).toEqual(["check grep -q fixed app.txt passed"]);
    expect(item(id).steps[1]?.attempts[0]?.checks).toHaveLength(0);
  });

  it("a check that the command policy refuses is a failed check on the question, not a stop of the item; its log says why", SLOW, async () => {
    // A pipe is refused by the command policy: the check never starts.
    withChecks("grep -q fixed app.txt | cat", "grep -q fixed app.txt");
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const id = await start(loop, workflow([CHANGE]));
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", detail: expect.stringContaining(" 1 of 2 check commands failed. ") });
    expect(item(id).steps[0]?.attempts[0]).toMatchObject({ checks: [{ command: "grep -q fixed app.txt | cat", passed: false }, { command: "grep -q fixed app.txt", passed: true }] });
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "change-1", "check-1.log"), "utf8")).toContain("refused");
    expect(item(id).steps[0]?.attempts[0]?.tree).toBeUndefined();
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
  });

  it("the question says the failed output goes with Request changes", SLOW, async () => {
    withChecks("grep -q fixed app.txt");
    const id = await start(engine(fakeRuntime([edits(WRONG)])), workflow([CHANGE]));
    expect(openDecision(id)?.detail).toContain("Request changes sends your note and the failed check's output to");
  });
});

describe("run loop: the step before the commit runs the repo's checks, whatever it waits for", () => {
  const CHECK = "grep -q fixed app.txt";
  const REVIEW: StepInput = { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" };
  const APPROVED = says("Fine.\nVERDICT: approve");
  const checkLines = (id: ItemId) => story(id).filter((line) => line.startsWith("check "));
  const treeOfCommit = async (id: ItemId) => plain(repo.path, "rev-parse", `${item(id).outcome?.commits?.[0]?.commit}^{tree}`);

  it("a last step that ends on the agent's word passes only when the checks pass on its tree, and commits that tree", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "build" }]));
    expect(checkLines(id)).toEqual([`check ${CHECK} passed`]);
    const attempt = item(id).steps[0]?.attempts[0];
    expect(attempt).toMatchObject({ result: "passed", checks: [{ command: CHECK, passed: true }] });
    expect(item(id).state).toBe("done");
    expect(await treeOfCommit(id)).toBe(attempt?.tree);
  });

  it("finish: [pull-request] commits in finish() all the same, so its last step is checked too", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "build" }], { finish: ["pull-request"] }));
    expect(checkLines(id)).toEqual([`check ${CHECK} passed`]);
    expect(item(id).outcome?.commits).toHaveLength(1);
    expect(await treeOfCommit(id)).toBe(item(id).steps[0]?.attempts[0]?.tree);
  });

  it("a failed check commits nothing and its output goes to the next attempt", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const id = await start(engine(runtime), workflow([{ id: "build", ifFailed: { action: "retry" }, maxAttempts: 3 }]));
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["failed", "passed"]);
    expect(runtime.calls[1]!.request.prompt).toContain('name="last check output"');
    expect(runtime.calls[1]!.request.prompt).toContain(`$ ${CHECK} (exit 1)`);
    expect(item(id).steps[0]?.attempts[0]?.tree).toBeUndefined();
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
  });

  it("a check that keeps failing ends in the failure question with no commit", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const id = await start(engine(fakeRuntime([edits(WRONG)])), workflow([{ id: "build" }]));
    expect(item(id).steps[0]?.attempts[0]?.result).toBe("failed");
    expect(item(id).outcome).toBeUndefined();
    expect(openDecision(id)?.kind).toBe("after_failure");
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item(id).worktrees[0]?.baseCommit);
  });

  it("a build step then a reviewer: the reviewer gets the checks block, and the checked tree is committed", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const reviewer = fakeRuntime([APPROVED]);
    const builder = fakeRuntime([edits(FIXED)]);
    const id = await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), workflow([{ id: "build" }, REVIEW]));
    expect(checkLines(id)).toEqual([`check ${CHECK} passed`]);
    expect(reviewer.calls[0]!.request.prompt).toContain("Checks of step build on the tree you review:");
    expect(item(id).state).toBe("done");
    expect(await treeOfCommit(id)).toBe(item(id).steps[0]?.attempts[0]?.tree);
  });

  it("you approve then a reviewer: the checks run before the question, and the reviewer gets them", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const reviewer = fakeRuntime([APPROVED]);
    const builder = fakeRuntime([edits(FIXED)]);
    const loop = engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
    const id = await start(loop, workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }, REVIEW]));
    expect(story(id).indexOf(`check ${CHECK} passed`)).toBeLessThan(story(id).indexOf("decision plan_approval change"));
    await answer(loop, id, "approve");
    expect(reviewer.calls[0]!.request.prompt).toContain("Checks of step change on the tree you review:");
    expect(item(id).state).toBe("done");
    expect(await treeOfCommit(id)).toBe(item(id).steps[0]?.attempts[0]?.tree);
  });

  it("a repo with no checks still commits and runs nothing", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "build" }]));
    expect(checkLines(id)).toEqual([]);
    expect(item(id).state).toBe("done");
    expect(item(id).outcome?.commits).toHaveLength(1);
  });

  describe("a workflow with edit access that lists no commit and no pull-request", () => {
    const NOTE = { "notes.txt": "a note the agent wrote\n" };
    const baseTip = (id: ItemId) => plain(repo.path, "rev-parse", item(id).worktrees[0]!.branch);
    const FILES_LINE = "1 file changed in the worktree; this workflow commits nothing.";

    for (const [finish, said] of [["findings", "Findings delivered."], ["document", "Finished: the output is the result."], ["outside-changes", "Finished: the output is the result."]] as const) {
      it(`finish: [${finish}] and a last step that ends on the agent's word: no check, no commit, the file stays in the kept worktree`, SLOW, async () => {
        setRepo({ ...repo, checks: [CHECK] });
        const before = await plain(repo.path, "rev-parse", "main");
        // The file would fail the repo's check if one ran.
        const id = await start(engine(fakeRuntime([edits({ ...WRONG, ...NOTE })])), workflow([{ id: "build" }], { finish: [finish] }));
        expect(checkLines(id)).toEqual([]);
        expect(item(id).steps[0]?.attempts[0]).toMatchObject({ result: "passed", checks: [] });
        expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: `${said} ${FILES_LINE.replace("1 file", "2 files")}` } });
        expect(item(id).outcome?.commits).toBeUndefined();
        expect(await plain(repo.path, "rev-parse", "main")).toBe(before);
        expect(await baseTip(id)).toBe(item(id).worktrees[0]?.baseCommit);
        expect(readFileSync(join(worktreeDir(id), "notes.txt"), "utf8")).toBe(NOTE["notes.txt"]);
        expect(item(id).finish?.worktreeRemoved).toBeUndefined();
      });
    }

    it("a last step you approve with findings: Done commits nothing and keeps the file", SLOW, async () => {
      setRepo({ ...repo, checks: [CHECK] });
      const loop = engine(fakeRuntime([edits({ ...WRONG, ...NOTE })]));
      const id = await start(loop, workflow([{ id: "build", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["findings"] }));
      expect(openDecision(id)?.kind).toBe("findings_ready");
      await answer(loop, id, "findings_done");
      expect(checkLines(id)).toEqual([]);
      expect(item(id).outcome).toMatchObject({ kind: "done", detail: expect.stringContaining(FILES_LINE.replace("1 file", "2 files")) });
      expect(item(id).outcome?.commits).toBeUndefined();
      expect(await baseTip(id)).toBe(item(id).worktrees[0]?.baseCommit);
      expect(existsSync(join(worktreeDir(id), "notes.txt"))).toBe(true);
    });

    it("finish: [document] and a last step you approve: the question says the workflow commits nothing, and no check ran", SLOW, async () => {
      setRepo({ ...repo, checks: [CHECK] });
      const loop = engine(fakeRuntime([edits({ ...WRONG, ...NOTE })]));
      const id = await start(loop, workflow([{ id: "write", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["document"] }));
      expect(checkLines(id)).toEqual([]);
      expect(item(id).steps[0]?.attempts[0]?.checks).toEqual([]);
      const asked = openDecision(id);
      expect(asked?.kind).toBe("plan_approval");
      expect(asked?.detail).toContain("This workflow commits nothing: the files stay in the worktree until you discard it.");
      expect(asked?.detail).not.toContain("Approve to go on");
      expect(asked?.detail).not.toContain("No checks ran");
      expect(asked?.choices.map((c) => c.label)).not.toContain("Approve and commit");
      await answer(loop, id, "approve");
      expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: `Finished: the output is the result. 2 files changed in the worktree; this workflow commits nothing.` } });
      expect(item(id).outcome?.commits).toBeUndefined();
      expect(existsSync(join(worktreeDir(id), "notes.txt"))).toBe(true);
    });

    it("the same workflows with no change end as before and remove the unused worktree", SLOW, async () => {
      setRepo({ ...repo, checks: [CHECK] });
      const findings = await start(engine(fakeRuntime([says("Nothing to change.")])), workflow([{ id: "scope" }], { finish: ["findings"] }));
      expect(item(findings)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered." } });
      expect(item(findings).finish?.worktreeRemoved).toBe(true);
      expect(existsSync(worktreeDir(findings))).toBe(false);
      const loop = engine(fakeRuntime([says("Nothing to write.")]));
      const document = await start(loop, workflow([{ id: "write", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["document"] }));
      await answer(loop, document, "approve");
      expect(item(document)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Nothing changed: the output is the result." } });
      expect(item(document).finish?.worktreeRemoved).toBe(true);
    });

    describe("a file that git ignores, written where the staged tree does not show it", () => {
      const REPORT = { "node_modules/report/findings.md": "the report\n" };
      const kept = (id: ItemId) => readFileSync(join(worktreeDir(id), "node_modules/report/findings.md"), "utf8");

      it("finish: [findings], last step on the agent's word: the item says the file stays, and the worktree is kept", SLOW, async () => {
        const id = await start(engine(fakeRuntime([edits(REPORT)])), workflow([{ id: "build" }], { finish: ["findings"] }));
        expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done", detail: "Findings delivered. Files that git ignores stay in the worktree; this workflow commits nothing." } });
        expect(item(id).finish?.worktreeRemoved).toBeUndefined();
        expect(kept(id)).toBe("the report\n");
      });

      it("finish: [document], last step you approve, Approve: the file is still there", SLOW, async () => {
        const loop = engine(fakeRuntime([edits(REPORT)]));
        const id = await start(loop, workflow([{ id: "write", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["document"] }));
        await answer(loop, id, "approve");
        expect(item(id).state).toBe("done");
        expect(item(id).outcome?.detail).toContain("Files that git ignores stay in the worktree");
        expect(kept(id)).toBe("the report\n");
      });

      it("finish: [findings], last step you approve, Done: the file is still there", SLOW, async () => {
        const loop = engine(fakeRuntime([edits(REPORT)]));
        const id = await start(loop, workflow([{ id: "build", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["findings"] }));
        await answer(loop, id, "findings_done");
        expect(item(id).outcome?.detail).toContain("Files that git ignores stay in the worktree");
        expect(kept(id)).toBe("the report\n");
      });

      it("finish: [findings], last step you approve, Stop: the unused worktree is not removed while it holds the file", SLOW, async () => {
        const loop = engine(fakeRuntime([edits(REPORT)]));
        const id = await start(loop, workflow([{ id: "build", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["findings"] }));
        await answer(loop, id, "stop");
        await loop.settled(id);
        expect(item(id).state).toBe("stopped");
        expect(item(id).finish?.worktreeRemoved).not.toBe(true);
        expect(kept(id)).toBe("the report\n");
      });

      it("a read-only workflow still removes its worktree: what its steps wrote was put back", SLOW, async () => {
        const read = workflow([{ id: "answer" }], { uses: { repos: { picked: "read", named: [] }, connections: [] }, finish: ["findings"] });
        const id = await start(engine(fakeRuntime([says("Yes.\nHEADLINE: Yes.")])), read);
        expect(item(id).finish?.worktreeRemoved).toBe(true);
        expect(existsSync(worktreeDir(id))).toBe(false);
      });
    });

    it("Discard works on the done item: it removes the kept worktree and its branch; an editing workflow takes no follow-up", SLOW, async () => {
      const loop = engine(fakeRuntime([edits(NOTE)]));
      const id = await start(loop, workflow([{ id: "build" }], { finish: ["findings"] }));
      expect(item(id).state).toBe("done");
      expect(await loop.askFollowUp(id, "And why?")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
      expect(item(id).state).toBe("done");
      expect(existsSync(join(worktreeDir(id), "notes.txt"))).toBe(true);
      const { branch } = item(id).worktrees[0]!;
      expect((await loop.finishItem(id, "discard")).ok).toBe(true);
      await loop.settled(id);
      expect(item(id).finish?.worktreeRemoved).toBe(true);
      expect(existsSync(worktreeDir(id))).toBe(false);
      expect(await plain(repo.path, "branch", "--list", branch)).toBe("");
    });

    it("a workflow that commits still asks for the checks: finish: [commit] with a failing check commits nothing and fails the step", SLOW, async () => {
      setRepo({ ...repo, checks: [CHECK] });
      const id = await start(engine(fakeRuntime([edits(WRONG)])), workflow([{ id: "build" }], { finish: ["commit"] }));
      expect(checkLines(id)).toEqual([`check ${CHECK} exit 1`]);
      expect(item(id).steps[0]?.attempts[0]?.result).toBe("failed");
      expect(item(id).outcome).toBeUndefined();
    });
  });

  it("a last step that changes nothing runs no check, and one on a tree the commands already passed on runs none again", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const none = await start(engine(fakeRuntime([says("Nothing to change.")])), workflow([{ id: "scope" }], { finish: ["findings"] }));
    expect(checkLines(none)).toEqual([]);
    expect(item(none).steps[0]?.attempts[0]).toMatchObject({ result: "passed" });
    const again = await start(engine(fakeRuntime([edits(FIXED), says("Nothing more.")])), workflow([{ ...BUILD_CHECKED, checks: { from: "repo" } }, { id: "polish" }]));
    expect(checkLines(again)).toEqual([`check ${CHECK} passed`]);
    expect(item(again).steps[1]?.attempts[0]?.tree).toBe(item(again).steps[0]?.attempts[0]?.tree);
    expect(item(again).state).toBe("done");
  });

  it("a last step after a checks step with its own commands runs those commands, not the repo's", SLOW, async () => {
    setRepo({ ...repo, checks: ["true"] });
    const id = await start(engine(fakeRuntime([edits(FIXED), edits({ "app.txt": "polished away\n" })])), workflow([QUIET_CHECKED, { id: "polish" }]));
    expect(checkLines(id)).toEqual([`check ${CHECK} passed`, `check ${CHECK} exit 1`]);
    expect(item(id).steps[1]?.attempts[0]).toMatchObject({ result: "failed" });
    expect(item(id).outcome).toBeUndefined();
  });

  it("two checks steps, own commands and the repo's in either order: the last step runs both sets, so a change that breaks either is not committed", SLOW, async () => {
    setRepo({ ...repo, checks: ["test -f app.txt"] });
    const lint: StepInput = { id: "lint", doneWhen: "checks pass", checks: { from: "repo" }, ifFailed: { action: "retry" }, maxAttempts: 3 };
    for (const order of [[QUIET_CHECKED, lint], [lint, QUIET_CHECKED]]) {
      const id = await start(engine(fakeRuntime([edits(FIXED), says("Fine."), edits({ "app.txt": "polished away\n" })])), workflow([...order, { id: "polish" }]));
      expect(story(id)).toContain(`check ${CHECK} exit 1`);
      expect(item(id).steps[2]?.attempts[0]).toMatchObject({ result: "failed" });
      expect(item(id).outcome).toBeUndefined();
    }
    const kept = await start(engine(fakeRuntime([edits(FIXED), says("Fine."), edits({ "app.txt": "fixed\npolished\n" })])), workflow([QUIET_CHECKED, lint, { id: "polish" }]));
    expect(item(kept).steps[2]?.attempts[0]?.checks.map((c) => c.command)).toEqual([CHECK, "test -f app.txt"]);
    expect(item(kept).state).toBe("done");
  });

  it("finish: [pull-request] with a last step you approve says a commit follows the approval", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const id = await start(engine(fakeRuntime([edits(FIXED)])), workflow([{ id: "change", doneWhen: "you approve", maxAttempts: 3 }], { finish: ["pull-request"] }));
    expect(openDecision(id)?.detail).toContain("Nothing is committed until you approve");
    expect(openDecision(id)?.choices.map((c) => c.label)).toContain("Approve and commit");
  });

  it("a step before the last runs no checks of its own", SLOW, async () => {
    setRepo({ ...repo, checks: [CHECK] });
    const id = await start(engine(fakeRuntime([edits(FIXED), says("Done.")])), workflow([{ id: "first" }, { id: "last" }]));
    expect(item(id).steps[0]?.attempts[0]?.checks).toEqual([]);
    expect(item(id).steps[1]?.attempts[0]?.checks).toHaveLength(1);
  });
});

describe("run loop: Commit by itself when the checks pass", () => {
  const CHANGE: StepInput = { id: "change", doneWhen: "you approve", maxAttempts: 3 };
  /** Starts the item with the switch on or off; the loop's start refusal comes back as it is. */
  const begin = async (loop: RunLoop, flow: WorkflowRecord, commitByItself: boolean) => {
    const started = await loop.startItem({ workflow: flow, repoId: repo.id, text: "Fix the app", ...(commitByItself && { commitByItself }) });
    if (started.ok) await loop.settled(started.value);
    return started;
  };

  it("off: the checks run, then the commit question comes and nothing is committed until Approve", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const started = await begin(loop, workflow([CHANGE]), false);
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    expect(item(id).state).toBe("needs_you");
    expect(item(id).commitByItself).toBeUndefined();
    expect(openDecision(id)).toMatchObject({ kind: "plan_approval", stepId: "change" });
    expect(story(id)).toContain("check sh check.sh passed");
    expect(item(id).outcome).toBeUndefined();
    await answer(loop, id, "approve");
    expect(item(id).state).toBe("done");
  });

  it("on: a pass commits the checked tree with no question, and the item and its snapshot say so", SLOW, async () => {
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const started = await begin(loop, workflow([CHANGE]), true);
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    expect(story(id)).toEqual([
      "item_created",
      "worktree_added",
      "baseline_recorded",
      "step_started change",
      "attempt change#1",
      "process_started",
      "usage_recorded",
      "process_started",
      "check sh check.sh passed",
      "attempt_ended change#1 passed",
      "step_ended change passed",
      "item_ended done",
    ]);
    const done = item(id);
    expect(done).toMatchObject({ state: "done", commitByItself: true });
    expect(log(id)[0]).toMatchObject({ type: "item_created", commitByItself: true });
    const snapshot = parseWorkflowRecord(done.workflow.record);
    expect(snapshot.ok && snapshot.value.steps[0]).toMatchObject({ doneWhen: "checks pass", checks: { from: "repo" }, ifFailed: { action: "retry" }, maxAttempts: 3 });
    const commit = done.outcome?.commits?.[0]?.commit;
    expect(await plain(repo.path, "show", `${commit}:app.txt`)).toBe("fixed");
  });

  it("on: a failed check goes back to the agent with its output; the same failure twice asks", SLOW, async () => {
    const runtime = fakeRuntime([edits(WRONG), edits(FIXED)]);
    const loop = engine(runtime);
    const started = await begin(loop, workflow([CHANGE]), true);
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    expect(story(id).filter((line) => line.startsWith("attempt") || line.startsWith("check"))).toEqual([
      "attempt change#1",
      "check sh check.sh exit 3",
      "attempt_ended change#1 failed",
      "attempt change#2",
      "check sh check.sh passed",
      "attempt_ended change#2 passed",
    ]);
    expect(runtime.calls[1]?.request.prompt).toContain("$ sh check.sh (exit 3)");
    expect(item(id).state).toBe("done");

    // The same failure twice asks before the limit, as for any step that retries.
    const stuck = await begin(engine(fakeRuntime([edits(WRONG), edits({ "app.txt": "still broken 2\n" }), edits({ "app.txt": "still broken 3\n" })])), workflow([CHANGE]), true);
    if (!stuck.ok) throw new Error(stuck.error.message);
    expect(item(stuck.value).state).toBe("needs_you");
    expect(item(stuck.value).steps[0]?.attempts).toHaveLength(2);
    expect(openDecision(stuck.value)).toMatchObject({ kind: "after_failure" });
    expect(item(stuck.value).outcome).toBeUndefined();
  });

  it("on: a repo with no checks commits right after the agent", SLOW, async () => {
    setRepo({ ...repo, checks: [] });
    const loop = engine(fakeRuntime([edits(FIXED)]));
    const started = await begin(loop, workflow([CHANGE]), true);
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    expect(openDecision(id)).toBeUndefined();
    expect(item(id).state).toBe("done");
    expect(story(id).filter((line) => line.startsWith("check"))).toEqual([]);
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
  });

  it("is refused for a workflow whose last step does not wait for you", SLOW, async () => {
    const loop = engine(fakeRuntime([]));
    const refused = await begin(loop, workflow([BUILD_CHECKED]), true);
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(store.list()).toEqual([]);
  });

  it("on: an agent's question still asks, with no check and no commit, and the item commits after the reply passes", SLOW, async () => {
    const loop = engine(fakeRuntime([says("Too vague.\nHEADLINE: Need an answer.\nASK: Which parser? | pick | lib"), edits(FIXED)]));
    const started = await begin(loop, workflow([CHANGE]), true);
    if (!started.ok) throw new Error(started.error.message);
    const id = started.value;
    expect(item(id).state).toBe("needs_you");
    expect(openDecision(id)).toMatchObject({ kind: "agent_question", stepId: "change" });
    expect(story(id).filter((line) => line.startsWith("check"))).toEqual([]);
    expect(item(id).outcome).toBeUndefined();
    const replied = await loop.resolveDecision(id, openDecision(id)!.id, "reply", "Use lib.");
    if (!replied.ok) throw new Error(replied.error.message);
    await loop.settled(id);
    expect(item(id).steps[0]?.attempts.map((a) => a.result)).toEqual(["asked", "passed"]);
    expect(item(id).state).toBe("done");
    expect(await plain(repo.path, "show", `${item(id).outcome?.commits?.[0]?.commit}:app.txt`)).toBe("fixed");
  });
});
