import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../../kernel/clock/index.js";
import { err } from "../../kernel/result/index.js";
import { createGit, type Git, type GitView } from "../../kernel/git/index.js";
import { createProcessRunner, type ProcessRunner } from "../../kernel/process/index.js";
import type { ProcessTable } from "../../kernel/process/leftover.js";
import { HostIdSchema, WorkflowRecordSchema, type AgentId, type ItemId, type ReadRef, type RepoId, type StoredItem, type WorkflowRecord } from "../../kernel/schemas/index.js";
import type { Agent, Repo } from "../config/index.js";
import { protectedSet } from "../integrity/index.js";
import { EVENTS_FILE, ItemStore, openDecisions, readLog } from "../items/index.js";
import { createReadCopy, readCopyPath } from "../worktrees/index.js";
import { createRunLoop, type RunLoop, type RunLoopDeps } from "./index.js";
import { type Behavior, crashes, edits, fakeRuntime, type FakeRuntime, hangs, says } from "./testing/fake-runtime.js";

// The real `protectedSet`, counted: one test asks whether it ran at all.
vi.mock("../integrity/index.js", async (importActual) => {
  const actual = await importActual<typeof import("../integrity/index.js")>();
  return { ...actual, protectedSet: vi.fn(actual.protectedSet) };
});

// An Ask item that reads other repos: three real repos in a temp folder, a scripted agent.

const SLOW = { timeout: 60_000 };
const HOST = HostIdSchema.parse("host_0190a000-0000-7000-8000-000000000001");
const BOOT = Date.UTC(2026, 10, 1);
const table: ProcessTable = { list: async () => [], bootTime: () => BOOT, signalGroup: () => undefined };

let root: string;
let tokamaHome: string;
let store: ItemStore;
let git: Git;
let runner: ProcessRunner;
const repos = new Map<string, Repo>();
let localOnly = new Set<string>();

async function plain(cwd: string, ...args: string[]): Promise<string> {
  const out: string[] = [];
  const result = await runner.run({ command: { argv: ["git", ...args] }, cwd, env: { GIT_CONFIG_NOSYSTEM: "1" }, stdout: { onLine: (line) => out.push(line) } });
  if (result.kind !== "finished" || result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.join("\n");
}

async function makeRepo(id: string, files: Record<string, string>): Promise<Repo> {
  const path = join(root, id);
  mkdirSync(path, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, name)), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  await plain(path, "init", "-q", "-b", "main");
  await plain(path, "config", "user.name", "Test");
  await plain(path, "config", "user.email", "test@example.com");
  await plain(path, "add", "-A");
  await plain(path, "commit", "-q", "-m", "seed");
  const repo: Repo = { id: id as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
  repos.set(id, repo);
  return repo;
}

const agent = (cliId: "ollama" | "claude-code"): Agent => ({
  id: "architect" as AgentId,
  name: "Architect",
  cliId,
  ...(cliId === "ollama" ? { drivenBy: "claude-code" as const } : {}),
  model: "m",
  limits: { edit: false, shell: false, web: false },
  role: "You are Architect.",
  owner: { kind: "builtin" },
}) as Agent;

const ask = (picked: "read" | "edit" = "read", data: "none" | "repo-and-diff" = "none"): WorkflowRecord =>
  WorkflowRecordSchema.parse({
    schemaVersion: 4,
    ref: picked === "read" ? "builtin/ask" : "builtin/quick-fix",
    id: picked === "read" ? "ask" : "quick-fix",
    source: { kind: "builtin" },
    name: picked === "read" ? "Ask" : "Quick fix",
    uses: { repos: { picked, named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    finish: picked === "read" ? ["findings"] : ["commit"],
    steps: [{ id: "answer", name: "Answer", agentId: "architect", instructions: { text: "Answer the question." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data, sees: [], connections: [] }],
  });

function engine(runtime: FakeRuntime, cli: "ollama" | "claude-code" = "ollama", overrides: Partial<RunLoopDeps> = {}): RunLoop {
  return createRunLoop({
    store,
    git,
    runner,
    clock: systemClock,
    processes: table,
    repo: (id) => repos.get(id),
    agent: () => agent(cli),
    runtime: () => runtime,
    guard: { turnCap: 150, repeatLimit: 6, idleMs: 0, silentMs: 0, toolSilentMs: 0, timeoutMs: 60_000 },
    recoveryGraceMs: 0,
    repoLocalOnly: (id) => localOnly.has(id),
    ...overrides,
  });
}

async function readRef(id: string, commit?: string): Promise<ReadRef> {
  const repo = repos.get(id)!;
  return { repoId: id as RepoId, baseBranch: "main", commit: commit ?? (await plain(repo.path, "rev-parse", "main")).trim() };
}

async function start(loop: RunLoop, reads: readonly ReadRef[], workflow = ask()): Promise<ItemId> {
  const started = await loop.startItem({ workflow, repoId: "orders-api" as RepoId, text: "Why is the name cut at 40 characters?", ...(reads.length > 0 && { reads }) });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  return started.value;
}

const item = (id: ItemId): StoredItem => store.get(id)!;
const itemFolder = (id: ItemId) => dirname(join(repos.get("orders-api")!.path, ...item(id).worktrees[0]!.dir.split("/")));
const events = (id: ItemId) => {
  const read = readLog(join(tokamaHome, "items", id, EVENTS_FILE));
  if (!read.ok) throw new Error(read.error.message);
  return read.value.events;
};

/** Reads one file of each repo, then answers. */
const reading =
  (seen: { cwd?: string; folder?: string[] } = {}): Behavior =>
  async function* ({ request }) {
    seen.cwd = request.cwd;
    seen.folder = readdirSync(request.cwd).sort();
    yield { type: "turn" };
    yield { type: "tool_call", id: "r1", name: "Read", kind: "other", input: { file_path: "payments-api/db/schema.sql" } };
    yield { type: "tool_call", id: "r2", name: "Read", kind: "other", input: { file_path: "payments-api/db/schema.sql" } };
    yield { type: "tool_call", id: "r3", name: "Grep", kind: "other", input: { pattern: "name", path: "orders-api/src" } };
    yield { type: "tool_call", id: "r4", name: "Read", kind: "other", input: { file_path: "outside:abc" } };
    yield { type: "text", text: "The column is 40 characters wide." };
    yield { type: "end", outcome: "completed", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  };

/** Writes a file in the copy of payments-api and commits it there: the copy's HEAD leaves the commit, which no restore undoes. */
const commitsInCopy: Behavior = async function* (call) {
  const copy = join(call.request.cwd, "payments-api");
  writeFileSync(join(copy, "db", "schema.sql"), "name varchar(1)\n");
  await plain(copy, "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-am", "moved");
  yield* says("Done.")(call);
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-reads-")));
  tokamaHome = join(root, "tokama");
  const home = join(root, "home");
  mkdirSync(tokamaHome);
  mkdirSync(home);
  runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: home } });
  git = createGit({ runner });
  repos.clear();
  localOnly = new Set();
  await makeRepo("orders-api", { "src/order.ts": "export const name = 1;\n" });
  await makeRepo("payments-api", { "db/schema.sql": "name varchar(40)\n" });
  await makeRepo("inventory-service", { "stock.ts": "export {};\n" });
  store = ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store;
}, SLOW.timeout);

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("an Ask item that reads other repos", () => {
  it("runs in a folder that holds every repo, reads the commits fixed at Start, and cleans up", SLOW, async () => {
    const first = await readRef("payments-api");
    // The repo moves on after Start: the item still reads the commit it started with.
    writeFileSync(join(repos.get("payments-api")!.path, "db", "schema.sql"), "name varchar(255)\n");
    await plain(repos.get("payments-api")!.path, "commit", "-q", "-am", "widen");
    const seen: { cwd?: string; folder?: string[]; schema?: string } = {};
    const runtime = fakeRuntime([
      async function* (call) {
        seen.schema = readFileSync(join(call.request.cwd, "payments-api", "db", "schema.sql"), "utf8");
        yield* reading(seen)(call);
      },
    ]);
    const loop = engine(runtime);
    const id = await start(loop, [first, await readRef("inventory-service")]);

    expect(seen.folder).toEqual(["inventory-service", "orders-api", "payments-api"]);
    expect(seen.schema).toBe("name varchar(40)\n");
    const call = runtime.calls[0]!.request;
    expect(call.cwd).toBe(seen.cwd);
    expect(call).not.toHaveProperty("sandbox");
    expect(call.prompt).toContain("- orders-api/ (the repo this question was asked in; start here)\n- payments-api/\n- inventory-service/\n");
    expect(call.limits?.edit).toBe(false);

    const done = item(id);
    expect(done.outcome?.kind).toBe("done");
    expect(done.reads?.map((read) => read.repoId)).toEqual(["payments-api", "inventory-service"]);
    expect(done.worktrees[0]).toMatchObject({ dir: expect.stringMatching(/^\.tokama\/wt\/[0-9a-f]{8}\/orders-api$/), baseBranch: "main" });
    expect(done.readCopies?.map((copy) => copy.repoId)).toEqual(["payments-api", "inventory-service"]);
    // One file read twice counts once; a search of a folder counts once; a path outside counts nowhere.
    expect(done.steps[0]!.attempts[0]!.opened).toEqual([
      { repoId: "orders-api", files: 1 },
      { repoId: "payments-api", files: 1 },
      { repoId: "inventory-service", files: 0 },
    ]);
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "answer-1", "opened.txt"), "utf8")).toBe("payments-api\tpayments-api/db/schema.sql\npayments-api\tpayments-api/db/schema.sql\norders-api\torders-api/src\n");
    // Nothing is left: no folder, no entry in any repo, no branch.
    await loop.settled(id);
    expect(existsSync(itemFolder(id))).toBe(false);
    for (const name of ["orders-api", "payments-api", "inventory-service"]) {
      expect(await plain(repos.get(name)!.path, "worktree", "list", "--porcelain")).not.toContain(".tokama");
    }
    expect(await plain(repos.get("orders-api")!.path, "branch", "--list", "tokama/*")).toBe("");
    // Events hold no path of this machine.
    expect(events(id).map((event) => JSON.stringify(event)).join("\n")).not.toContain(root);
  });

  it("puts back what a command wrote in a copy (a test run, a build), lists it, and finishes the item", SLOW, async () => {
    const logs: string[] = [];
    const runtime = fakeRuntime([edits({ "payments-api/db/schema.sql": "name varchar(1)\n", "payments-api/build/out.txt": "x\n" })]);
    const loop = engine(runtime, "ollama", { log: (line) => logs.push(line) });
    const id = await start(loop, [await readRef("payments-api")]);
    expect(item(id).outcome?.kind).toBe("done");
    // The screens say it as they say it for the worktree: the attempt counts the files put back.
    expect(item(id).steps[0]!.attempts[0]!.discarded).toBe(2);
    expect(readFileSync(join(tokamaHome, "items", id, "attempts", "answer-1", "copies-restored.txt"), "utf8").split("\n").sort()).toEqual(["", "payments-api/build/out.txt", "payments-api/db/schema.sql"]);
    expect(logs.join("\n")).not.toContain("could not be put back");
    await loop.settled(id);
    expect(existsSync(itemFolder(id))).toBe(false);
  });

  it("puts back what a command wrote in a copy when the call is stopped, so no evidence is kept for a test run", SLOW, async () => {
    let running!: () => void;
    const underWay = new Promise<void>((resolve) => (running = resolve));
    const writesThenHangs: Behavior = async function* (call) {
      writeFileSync(join(call.request.cwd, "payments-api", "junit.xml"), "<x/>\n");
      yield* hangs(() => running())(call);
    };
    const loop = engine(fakeRuntime([writesThenHangs]));
    const started = await loop.startItem({ workflow: ask(), repoId: "orders-api" as RepoId, text: "Why?", reads: [await readRef("payments-api")] });
    if (!started.ok) throw new Error(started.error.message);
    await underWay;
    expect((await loop.stopItem(started.value)).ok).toBe(true);
    await loop.settled(started.value);
    expect(item(started.value).outcome?.kind).toBe("stopped");
    expect(item(started.value).keptReads).toBeUndefined();
    expect(item(started.value).steps[0]!.attempts[0]!.discarded).toBe(1);
    // The copy is as made, so it is removed with the item's end, not kept as evidence.
    await vi.waitFor(() => expect(existsSync(join(itemFolder(started.value), "payments-api"))).toBe(false));
  });

  it("puts back a file written in a copy before the next attempt starts, so Retry step does not stop on it", SLOW, async () => {
    const loop = engine(fakeRuntime([crashes("crash", "Claude Code stopped."), says("fine")]));
    const id = await start(loop, [await readRef("payments-api")]);
    const open = openDecisions(item(id));
    expect(open).toHaveLength(1);
    // What an engine restart leaves: a test file in the copy that no gate has looked at yet.
    writeFileSync(join(itemFolder(id), "payments-api", "junit.xml"), "<x/>\n");
    const resolved = await loop.resolveDecision(id, open[0]!.id, "retry_step");
    if (!resolved.ok) throw new Error(resolved.error.message);
    await loop.settled(id);
    expect(item(id).outcome?.kind).toBe("done");
    expect(item(id).steps[0]!.attempts[1]!.discarded).toBe(1);
  });

  it("stops the item when a copy cannot be put back (its HEAD moved), keeps the copy, and says which", SLOW, async () => {
    const runtime = fakeRuntime([commitsInCopy]);
    const loop = engine(runtime);
    const id = await start(loop, [await readRef("payments-api")]);
    await loop.settled(id);
    expect(item(id).outcome).toMatchObject({ kind: "failed", detail: expect.stringContaining("something changed the read-only copy of payments-api") });
    expect(readFileSync(join(itemFolder(id), "payments-api", "db", "schema.sql"), "utf8")).toBe("name varchar(1)\n");
    // The folder stays with the evidence; the unchanged copies and the repos themselves are untouched.
    expect(readFileSync(join(repos.get("payments-api")!.path, "db", "schema.sql"), "utf8")).toBe("name varchar(40)\n");
  });

  it("stops the item and leaves the engineer's checkout alone when the agent replaces a copy with a link to it", SLOW, async () => {
    const payments = repos.get("payments-api")!.path;
    const read = await readRef("payments-api");
    // The engineer's own checkout is on the commit the copy shows, with uncommitted work.
    writeFileSync(join(payments, "db", "schema.sql"), "name varchar(999)\n");
    writeFileSync(join(payments, "notes.md"), "mine\n");
    const swaps: Behavior = async function* (call) {
      rmSync(join(call.request.cwd, "payments-api"), { recursive: true, force: true });
      symlinkSync(payments, join(call.request.cwd, "payments-api"));
      yield* says("Done.")(call);
    };
    const loop = engine(fakeRuntime([swaps]));
    const id = await start(loop, [read]);
    await loop.settled(id);
    expect(item(id).outcome).toMatchObject({ kind: "failed", detail: expect.stringContaining("something changed the read-only copy of payments-api") });
    expect(readFileSync(join(payments, "db", "schema.sql"), "utf8")).toBe("name varchar(999)\n");
    expect(readFileSync(join(payments, "notes.md"), "utf8")).toBe("mine\n");
  });

  describe("a command in a copy that writes the refs of the other repo", () => {
    /** What an agent shell can do in the copy of payments-api: git writes the repo's shared refs. */
    const inCopy = (...commands: string[][]): Behavior =>
      async function* (call) {
        for (const args of commands) await plain(join(call.request.cwd, "payments-api"), ...args);
        yield* says("fine")(call);
      };
    const refList = async () => await plain(repos.get("payments-api")!.path, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags");

    it.each([
      ["git branch", ["branch", "side"], "Branch side was created", "refs/heads/side"],
      ["git tag", ["tag", "v1"], "Tag v1 was created", "refs/tags/v1"],
      ["git update-ref", ["update-ref", "refs/heads/moved", "HEAD"], "Branch moved was created", "refs/heads/moved"],
      ["git checkout -b", ["checkout", "-q", "-b", "work"], "Branch work was created", "refs/heads/work"],
    ] as const)("%s does not stop the item: the attempt records the change", SLOW, async (_name, command, text, ref) => {
      const runtime = fakeRuntime([inCopy([...command])]);
      const loop = engine(runtime);
      const id = await start(loop, [await readRef("payments-api")]);
      await loop.settled(id);
      expect(item(id).outcome?.kind).toBe("done");
      expect(item(id).steps[0]!.attempts[0]!.readRefs).toEqual([{ repoId: "payments-api", changes: [text.toLowerCase()] }]);
      // Nothing was undone: the repo keeps what the command wrote.
      expect(await refList()).toContain(ref);
      // The record is plain data in the log: it holds the words, no path of this machine.
      expect(events(id).map((event) => JSON.stringify(event)).join("\n")).not.toContain(root);
    });

    it("records every ref the agent wrote in the repo, once, on the attempt", SLOW, async () => {
      const runtime = fakeRuntime([inCopy(["branch", "side"], ["tag", "v1"])]);
      const loop = engine(runtime);
      const id = await start(loop, [await readRef("payments-api")]);
      await loop.settled(id);
      expect(item(id).outcome?.kind).toBe("done");
      expect(item(id).steps[0]!.attempts[0]!.readRefs).toEqual([{ repoId: "payments-api", changes: ["branch side was created", "tag v1 was created"] }]);
    });

    it("keeps 20 changes of a repo and counts the rest in `more`", SLOW, async () => {
      const tags = Array.from({ length: 26 }, (_, index) => ["tag", `t${String(index).padStart(2, "0")}`]);
      const loop = engine(fakeRuntime([inCopy(...tags)]));
      const id = await start(loop, [await readRef("payments-api")]);
      await loop.settled(id);
      expect(item(id).outcome?.kind).toBe("done");
      const [recorded] = item(id).steps[0]!.attempts[0]!.readRefs!;
      expect(recorded).toMatchObject({ repoId: "payments-api", more: 6 });
      expect(recorded!.changes).toHaveLength(20);
      expect(recorded!.changes[0]).toBe("tag t00 was created");
    });

    it("keeps the record after the engine starts again", SLOW, async () => {
      const id = await start(engine(fakeRuntime([inCopy(["branch", "side"])])), [await readRef("payments-api")]);
      store = ItemStore.open({ home: tokamaHome, hostId: HOST, clock: systemClock }).store;
      expect(item(id).steps[0]!.attempts[0]!.readRefs).toEqual([{ repoId: "payments-api", changes: ["branch side was created"] }]);
    });

    it("still stops the item when the agent moves a branch in the item's own repo", SLOW, async () => {
      const own: Behavior = async function* (call) {
        await plain(join(call.request.cwd, "orders-api"), "branch", "side");
        yield* says("fine")(call);
      };
      const id = await start(engine(fakeRuntime([own])), [await readRef("payments-api")]);
      expect(openDecisions(item(id))[0]).toMatchObject({ kind: "run_failure", detail: "Branch side was created during this step. Tokama stopped the item; nothing was undone." });
      expect(item(id).steps[0]!.attempts[0]!.readRefs).toBeUndefined();
    });

    it("records a change in the read repo and still stops for the own repo in the same step", SLOW, async () => {
      const both: Behavior = async function* (call) {
        await plain(join(call.request.cwd, "payments-api"), "branch", "side");
        await plain(join(call.request.cwd, "orders-api"), "tag", "v1");
        yield* says("fine")(call);
      };
      const id = await start(engine(fakeRuntime([both])), [await readRef("payments-api")]);
      expect(openDecisions(item(id))[0]).toMatchObject({ kind: "run_failure", detail: "Tag v1 was created during this step. Tokama stopped the item; nothing was undone." });
      expect(item(id).steps[0]!.attempts[0]!.readRefs).toEqual([{ repoId: "payments-api", changes: ["branch side was created"] }]);
    });

    it("lets a command that only reads in the copy through", SLOW, async () => {
      const runtime = fakeRuntime([inCopy(["status", "--short"], ["log", "--oneline"], ["diff", "--stat"], ["show", "--stat", "HEAD"])]);
      const loop = engine(runtime);
      const id = await start(loop, [await readRef("payments-api")]);
      await loop.settled(id);
      expect(item(id).outcome?.kind).toBe("done");
    });
  });

  it("removes the copies an ended item still has when the engine starts again", SLOW, async () => {
    const read = await readRef("payments-api");
    const runtime = fakeRuntime([says("fine")]);
    const loop = engine(runtime);
    const id = await start(loop, [read]);
    expect(item(id).outcome?.kind).toBe("done");
    // The engine stopped before the copies went: one is back in the item's folder.
    const folder = itemFolder(id);
    mkdirSync(folder, { recursive: true });
    const copy = { repoPath: repos.get("payments-api")!.path, path: readCopyPath(folder, "payments-api"), commit: read.commit };
    const made = await createReadCopy(git, copy, { fresh: true });
    expect(made.ok).toBe(true);
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    expect(existsSync(folder)).toBe(false);
    expect(await plain(repos.get("payments-api")!.path, "worktree", "list", "--porcelain")).not.toContain(".tokama");
  });

  it("keeps a copy the agent changed when the engine starts again: it is the evidence", SLOW, async () => {
    const loop = engine(fakeRuntime([commitsInCopy]));
    const id = await start(loop, [await readRef("payments-api")]);
    const other = repos.get("payments-api")!.path;
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    expect(readFileSync(join(itemFolder(id), "payments-api", "db", "schema.sql"), "utf8")).toBe("name varchar(1)\n");
    expect(await plain(other, "worktree", "list", "--porcelain")).toContain(".tokama");
  });

  // A done item whose own worktree is still there, with a changed copy made again by hand.
  async function changedCopyOfDoneItem(logs: string[], wrapGit: (base: Git) => Git = (base) => base) {
    const read = await readRef("payments-api");
    // What a step that may not edit wrote is put back, and an item with nothing changed has its worktree
    // removed. A file the engineer adds while the item ends keeps the worktree, as it is added here.
    let added = false;
    async function diffFiles(repo: string, from: string, to: string) {
      const found = await git.diffFiles(repo, from, to);
      if (added || !found.ok) return found;
      added = true;
      writeFileSync(join(repo, "engineer-note.txt"), "mine\n");
      return { ...found, value: [...found.value, { status: "A", path: "engineer-note.txt", added: 1, removed: 0 }] };
    }
    // The card reads its file list through the view of `diffTreeChecked`: the same fault is put there.
    const engineerAdds: Git = {
      ...git,
      diffFiles,
      diffTreeChecked: ((repo: string, from: string, to: string, read?: (view: GitView) => Promise<unknown>) => git.diffTreeChecked(repo, from, to, read && ((view) => read({ ...view, diffFiles })))) as Git["diffTreeChecked"],
    };
    const loop = engine(fakeRuntime([says("fine")]), "ollama", { log: (line) => logs.push(line), git: wrapGit(engineerAdds) });
    const id = await start(loop, [read]);
    expect(item(id).outcome).toMatchObject({ kind: "done", detail: expect.stringContaining("1 file changed") });
    const folder = itemFolder(id);
    const copy = { repoPath: repos.get("payments-api")!.path, path: readCopyPath(folder, "payments-api"), commit: read.commit };
    expect((await createReadCopy(git, copy, { fresh: true })).ok).toBe(true);
    writeFileSync(join(copy.path, "db", "schema.sql"), "name varchar(1)\n");
    return { loop, id, folder, copy };
  }

  it("removes a changed copy on Discard, with its entry in the other repo", SLOW, async () => {
    const { loop, id, folder, copy } = await changedCopyOfDoneItem([]);
    expect(await plain(copy.repoPath, "worktree", "list", "--porcelain")).toContain(".tokama");

    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.worktreeRemoved).toBe(true);
    expect(existsSync(folder)).toBe(false);
    for (const name of ["orders-api", "payments-api"]) {
      expect(await plain(repos.get(name)!.path, "worktree", "list", "--porcelain")).not.toContain(".tokama");
    }
  });

  it("Discard counts a copy as removed, and logs nothing, when a removal that raced with its own took the copy and git refused the second", SLOW, async () => {
    const logs: string[] = [];
    // The release of the ended item removes the copies too: whichever comes second finds git saying "not a working tree" for a copy that is gone.
    const secondRemoval = (base: Git): Git => ({
      ...base,
      async worktreeRemove(repo, path, options) {
        const removed = await base.worktreeRemove(repo, path, options);
        return removed.ok && path.endsWith("payments-api") ? err({ reason: "failed", args: ["worktree", "remove"], exitCode: 128, message: `fatal: '${path}' is not a working tree` }) : removed;
      },
    });
    const { loop, id, folder } = await changedCopyOfDoneItem(logs, secondRemoval);
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    expect(item(id).finish?.readCopiesLeft).toBeUndefined();
    expect(logs.filter((line) => line.includes("stays"))).toEqual([]);
    expect(existsSync(folder)).toBe(false);
  });

  it("discards although the repo of a copy is not set up, says so, and removes the copy when the repo is back", SLOW, async () => {
    const logs: string[] = [];
    const { loop, id, folder, copy } = await changedCopyOfDoneItem(logs);
    const payments = repos.get("payments-api")!;
    repos.delete("payments-api");
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.worktreeRemoved).toBe(true);
    expect(await plain(repos.get("orders-api")!.path, "branch", "--list", "tokama/*")).toBe("");
    expect(existsSync(copy.path)).toBe(true);
    expect(existsSync(folder)).toBe(true);
    expect(logs).toContainEqual(expect.stringContaining("the read-only copy of payments-api stays: the repo is not set up"));

    repos.set("payments-api", payments);
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    expect(existsSync(folder)).toBe(false);
    expect(await plain(payments.path, "worktree", "list", "--porcelain")).not.toContain(".tokama");
  });

  it("discards although the folder of a copy's repo is gone, says so, and removes the copy when it is back", SLOW, async () => {
    const logs: string[] = [];
    const { loop, id, folder, copy } = await changedCopyOfDoneItem(logs);
    const moved = `${copy.repoPath}-moved`;
    renameSync(copy.repoPath, moved);
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.worktreeRemoved).toBe(true);
    expect(existsSync(folder)).toBe(true);
    expect(logs).toContainEqual(expect.stringContaining("the read-only copy of payments-api stays"));

    renameSync(moved, copy.repoPath);
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    expect(existsSync(folder)).toBe(false);
    expect(await plain(copy.repoPath, "worktree", "list", "--porcelain")).not.toContain(".tokama");
  });

  // A failed item: the agent changed a read-only copy so that it cannot be put back, so the item stopped and kept the copy.
  async function failedWithChangedCopy() {
    const loop = engine(fakeRuntime([commitsInCopy]));
    const id = await start(loop, [await readRef("payments-api")]);
    expect(item(id).outcome?.kind).toBe("failed");
    await vi.waitFor(() => expect(item(id).keptWorktree).toBeDefined());
    return { loop, id, folder: itemFolder(id) };
  }
  const worktreeLists = async () => {
    const lists: string[] = [];
    for (const name of ["orders-api", "payments-api", "inventory-service"]) lists.push(await plain(repos.get(name)!.path, "worktree", "list", "--porcelain"));
    return lists.join("\n");
  };

  it("records a changed copy once, with what the worktree holds, and removes nothing by itself", SLOW, async () => {
    const { id, folder } = await failedWithChangedCopy();
    expect(item(id).keptReads).toEqual([{ repoId: "payments-api", reason: "changed", files: 1 }]);
    expect(item(id).keptWorktree).toEqual({ commits: 0, files: 0 });
    expect(existsSync(join(folder, "payments-api"))).toBe(true);
    // The next engine start finds the same copy and says nothing more.
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events(id).filter((event) => event.type === "read_copy_kept" || event.type === "worktree_kept")).toHaveLength(2);
    expect(existsSync(join(folder, "payments-api"))).toBe(true);
  });

  it("Discard on a failed item refuses Merge and Open PR, then removes the worktree, the branch, the folder and every copy, the changed one too", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    expect(await worktreeLists()).toContain(".tokama");
    expect(await loop.finishItem(id, "merge")).toMatchObject({ ok: false, error: { code: "invalid_state", message: "Only a done item can be merged or opened as a pull request." } });
    expect(await loop.finishItem(id, "pull_request")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    expect(item(id).finish?.readCopiesLeft).toBeUndefined();
    expect(item(id).keptReads).toBeUndefined();
    expect(item(id).keptWorktree).toBeUndefined();
    expect(existsSync(folder)).toBe(false);
    expect(await worktreeLists()).not.toContain(".tokama");
    expect(await plain(repos.get("orders-api")!.path, "branch", "--list", "tokama/*")).toBe("");
    // The item stays, its log too; a second Discard is refused.
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("Discard names the repo whose copy is still there, and removes it with the folder once the repo is back", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    const payments = repos.get("payments-api")!;
    repos.delete("payments-api");
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 0, readCopiesLeft: ["payments-api"] });
    expect(item(id).keptReads).toEqual([{ repoId: "payments-api", reason: "changed", files: 1 }]);
    expect(existsSync(join(folder, "payments-api"))).toBe(true);
    // Discard is offered again while the copy is there: it is allowed, and says the same.
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 0, readCopiesLeft: ["payments-api"] });
    repos.set("payments-api", payments);
    const again = engine(fakeRuntime([says("x")]));
    await again.ready;
    await again.settled(id);
    expect(existsSync(folder)).toBe(false);
    // The copy is gone: the log says so once, and the Discarded line stops saying it is still there.
    await vi.waitFor(() => expect(events(id).filter((event) => event.type === "read_copy_removed")).toEqual([expect.objectContaining({ repoId: "payments-api" })]));
    expect(item(id).finish?.readCopiesLeft).toBeUndefined();
    expect(item(id).keptReads).toBeUndefined();
    // Nothing is left to discard.
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("a second Discard removes the copy the first one left and adds to its count", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    const payments = repos.get("payments-api")!;
    repos.delete("payments-api");
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.readCopiesLeft).toEqual(["payments-api"]);
    repos.set("payments-api", payments);
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    expect(item(id).finish?.readCopiesLeft).toBeUndefined();
    expect(item(id).keptReads).toBeUndefined();
    expect(existsSync(folder)).toBe(false);
  });

  it("Discard removes a copy the agent put on a branch, and its entry in the repo", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    await plain(join(folder, "payments-api"), "checkout", "-q", "-b", "x");
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    expect(item(id).finish?.readCopiesLeft).toBeUndefined();
    expect(existsSync(join(folder, "payments-api"))).toBe(false);
    expect(existsSync(folder)).toBe(false);
    expect(await plain(repos.get("payments-api")!.path, "worktree", "list", "--porcelain")).not.toContain(".tokama");
  });

  it("names a copy that is still on disk after the removal, and does not count it as removed", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    const copy = join(folder, "payments-api");
    // Git forgets the copy, and a folder is left at its path.
    await plain(repos.get("payments-api")!.path, "worktree", "remove", "--force", copy);
    mkdirSync(copy);
    writeFileSync(join(copy, "notes.txt"), "kept\n");
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 0, readCopiesLeft: ["payments-api"] });
    expect(readFileSync(join(copy, "notes.txt"), "utf8")).toBe("kept\n");
  });

  it("reads no git in a worktree whose .git file was redirected", SLOW, async () => {
    const decoy = join(root, "decoy.git");
    await plain(root, "init", "-q", "--bare", decoy);
    const revListCount = vi.fn();
    const loop = engine(
      fakeRuntime([
        async function* (call) {
          // The redirect comes last, the way an agent could leave it. What the engine ran before
          // does not count: only what it runs once the item has ended.
          writeFileSync(join(call.request.cwd, "orders-api", ".git"), `gitdir: ${decoy}\n`);
          vi.mocked(protectedSet).mockClear();
          yield* edits({ "payments-api/db/schema.sql": "name varchar(1)\n" })(call);
        },
      ]),
      "ollama",
      { git: { ...git, revListCount: (...args) => (revListCount(...args), git.revListCount(...args)) } },
    );
    const id = await start(loop, [await readRef("payments-api")]);
    expect(item(id).outcome?.kind).toMatch(/failed|stopped/);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(protectedSet).not.toHaveBeenCalled();
    expect(revListCount).not.toHaveBeenCalled();
    expect(item(id).keptWorktree).toBeUndefined();
  });

  it("Discard works when the item's own worktree is gone already but a copy is left", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    rmSync(join(folder, "orders-api"), { recursive: true, force: true });
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish).toMatchObject({ worktreeRemoved: true, readCopiesRemoved: 1 });
    expect(existsSync(folder)).toBe(false);
    expect(await worktreeLists()).not.toContain(".tokama");
  });

  it("a worktree that cannot be removed fails Discard and leaves everything else, the copies and the folder included", SLOW, async () => {
    const { loop, id, folder } = await failedWithChangedCopy();
    await plain(repos.get("orders-api")!.path, "worktree", "lock", join(folder, "orders-api"));
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.worktreeRemoved).toBe(false);
    expect(item(id).finish?.failed?.detail).toMatch(/^Cannot remove the worktree and branch: .*Nothing else was removed\.$/);
    expect(existsSync(join(folder, "payments-api"))).toBe(true);
    expect(item(id).keptReads).toHaveLength(1);
    // The button stays: Discard can run again once the worktree is free.
    await plain(repos.get("orders-api")!.path, "worktree", "unlock", join(folder, "orders-api"));
    expect(await loop.finishItem(id, "discard")).toMatchObject({ ok: true });
    await loop.settled(id);
    expect(item(id).finish?.worktreeRemoved).toBe(true);
  });

  it("names the copy of a path only for a copy Tokama kept", SLOW, async () => {
    const { loop, id } = await failedWithChangedCopy();
    expect(await loop.readCopyPath(id, "payments-api" as RepoId)).toMatchObject({ ok: true, value: { path: join(itemFolder(id), "payments-api") } });
    expect(await loop.readCopyPath(id, "inventory-service" as RepoId)).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("refuses a cloud agent when a repo it would read stays on this machine, and calls nothing", SLOW, async () => {
    localOnly = new Set(["payments-api"]);
    const runtime = fakeRuntime([says("never")]);
    const loop = engine(runtime, "claude-code");
    const id = await start(loop, [await readRef("payments-api")], ask("read", "repo-and-diff"));
    expect(runtime.calls).toHaveLength(0);
    const open = openDecisions(item(id))[0];
    expect(open?.kind).toBe("run_failure");
    expect(open?.detail).toContain("payments-api");
  });

  it("does not call the agent with no read-only roots when a repo leaves the setup after the checks", SLOW, async () => {
    // The copy is made, then the refs are listed, then the copies are named again: drop the repo in between.
    let made = false;
    const dropping: Git = {
      ...git,
      worktreeAddDetached: async (...args) => {
        const result = await git.worktreeAddDetached(...args);
        made = made || result.ok;
        return result;
      },
      refs: async (repo) => {
        if (made) repos.delete("payments-api");
        return git.refs(repo);
      },
    };
    const runtime = fakeRuntime([says("never")]);
    const loop = engine(runtime, "ollama", { git: dropping });
    const id = await start(loop, [await readRef("payments-api")]);
    expect(runtime.calls).toHaveLength(0);
    const open = openDecisions(item(id))[0];
    expect(open?.kind).toBe("run_failure");
    expect(open?.detail).toContain("payments-api is not set up");
  });

  it("leaves an item of one repo as it was: its folder is the worktree and the prompt names no folders", SLOW, async () => {
    const runtime = fakeRuntime([says("fine")]);
    const loop = engine(runtime);
    const id = await start(loop, []);
    const call = runtime.calls[0]!.request;
    expect(call.cwd).toBe(join(repos.get("orders-api")!.path, ...item(id).worktrees[0]!.dir.split("/")));
    expect(call).not.toHaveProperty("sandbox");
    expect(call.prompt).not.toContain("working folder");
    expect(item(id)).not.toHaveProperty("reads");
    expect(item(id).worktrees[0]).not.toHaveProperty("baseBranch");
    expect(item(id).steps[0]!.attempts[0]).not.toHaveProperty("opened");
  });

  it("refuses reads on a workflow that edits, and a repo that is not set up", SLOW, async () => {
    const loop = engine(fakeRuntime([says("x")]));
    const edit = await loop.startItem({ workflow: ask("edit"), repoId: "orders-api" as RepoId, text: "x", reads: [await readRef("payments-api")] });
    expect(edit).toMatchObject({ ok: false, error: { code: "reads_not_allowed" } });
    const unknown = await loop.startItem({ workflow: ask(), repoId: "orders-api" as RepoId, text: "x", reads: [{ repoId: "billing" as RepoId, baseBranch: "main", commit: "a".repeat(40) }] });
    expect(unknown).toMatchObject({ ok: false, error: { code: "read_repo_unknown" } });
    const own = await loop.startItem({ workflow: ask(), repoId: "orders-api" as RepoId, text: "x", reads: [await readRef("orders-api")] });
    expect(own).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    await loop.close();
  });
});
