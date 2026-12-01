// A commit that fails after the engineer approved, on the real engine: git has no author on this
// machine (no name, no email, and no guessing one from the host name). The card says so in plain
// words and how to fix it, keeps the Diff tab, and offers Commit again, not Retry step. Once git
// knows who commits, Commit again commits the approved change and no agent runs again. The Tokama
// home is seeded before the app starts: an item made by the real run loop with a scripted agent,
// waiting at "Commit this change?"; its repo loses its identity after that.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Agent,
  type AgentRuntime,
  createGit,
  createProcessRunner,
  createRunLoop,
  ItemStore,
  loadHostId,
  parseWorkflowRecord,
  posixProcessTable,
  type RepoId,
  systemClock,
} from "@tokama/core";
import { expect } from "vitest";
import { drawer, flow, openRow, row, segment } from "./harness.js";

const TITLE = "Fix the greeting typo";
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Plain git in the fixture repo, without the developer's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

const workflow = parseWorkflowRecord({
  schemaVersion: 3,
  ref: "orders-api/fix-and-approve",
  id: "fix-and-approve",
  source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/fix-and-approve.yaml" },
  name: "Fix and approve",
  uses: { repos: { picked: "edit", named: [] }, connections: [] },
  start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
  steps: [{ id: "fix", name: "Fix", agentId: "builder", instructions: { text: "Edit greeting.txt." }, doneWhen: "you approve", ifFailed: { action: "ask" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [] }],
  finish: ["commit"],
});

/** An agent runtime that fixes the typo and ends. */
const fixing: AgentRuntime = {
  async *launch(request) {
    yield { type: "started", pid: 4242 };
    writeFileSync(join(request.cwd, "greeting.txt"), "hello world\n");
    yield { type: "end", outcome: "completed", usage: NO_TOKENS };
  },
};

async function seedRepo(home: string, tmp: string): Promise<string> {
  const repo = join(realpathSync(tmp), "orders-api");
  mkdirSync(repo);
  writeFileSync(join(repo, "greeting.txt"), "helo world\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "seed");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  const tokamaHome = join(home, ".tokama");
  mkdirSync(tokamaHome, { recursive: true });
  writeFileSync(join(tokamaHome, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${repo}\n    base_branch: main\n`);
  const hostId = loadHostId(tokamaHome);
  if (!hostId.ok) throw new Error(hostId.error);
  const { store } = ItemStore.open({ home: tokamaHome, hostId: hostId.value });
  const runner = createProcessRunner();
  const config = { id: "orders-api" as RepoId, path: repo, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
  const agent: Agent = { id: "builder" as never, name: "Builder", cliId: "claude-code", model: "haiku", limits: { edit: true, shell: true, web: true }, role: "Builder.", owner: { kind: "builtin" } };
  const loop = createRunLoop({
    store,
    git: createGit({ runner }),
    runner,
    clock: systemClock,
    processes: posixProcessTable,
    repo: (id) => (id === config.id ? config : undefined),
    agent: () => agent,
    runtime: () => fixing,
  });
  if (!workflow.ok) throw new Error("the fixture workflow does not parse");
  const started = await loop.startItem({ workflow: workflow.value, repoId: config.id, text: TITLE });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  const seeded = store.get(started.value);
  if (seeded?.decisions[0]?.kind !== "plan_approval") throw new Error(`the seeded item does not wait for its approval: ${JSON.stringify(seeded?.outcome ?? seeded?.decisions)}`);
  await loop.close();
  // The machine has no identity from here on.
  git(repo, "config", "--unset", "user.name");
  git(repo, "config", "--unset", "user.email");
  git(repo, "config", "user.useConfigOnly", "true");
  return repo;
}

let repoPath = "";

flow(
  "a commit that fails because git has no identity says so in plain words, keeps the Diff tab, and Commit again commits once git knows who you are",
  async ({ page, screenshot }) => {
    await segment(page, "Needs you").click();
    await row(page, TITLE).waitFor();
    await openRow(page, TITLE);
    const card = drawer(page).locator(".needs-you");
    await card.getByRole("button", { name: "Approve and commit" }).click();

    // Plain words, not git's text; the way to fix it; no "run failed", no Retry step.
    await expect.poll(() => card.locator(".needs-you-question").innerText().catch(() => ""), { message: "the failed commit" }).toContain("Couldn't commit: git doesn't know who you are.");
    expect(await card.locator(".needs-you-why").innerText()).toBe(`Run git config --global user.name "Your Name" and git config --global user.email "you@example.com", then choose Commit again.`);
    expect(await card.locator(".choices .btn").allInnerTexts()).toEqual(["Commit again", "Stop"]);
    const text = await drawer(page).innerText();
    expect(text).not.toContain("The run failed");
    expect(text).not.toContain("Retry step");
    expect(text).not.toMatch(/Please tell me who you are|\*\*\*|fatal:/);
    // The Diff tab stays, on the change that was approved.
    const diffTab = drawer(page).getByRole("tab", { name: "Diff" });
    await diffTab.waitFor();
    expect(await diffTab.getAttribute("aria-selected")).toBe("true");
    await drawer(page).getByRole("list", { name: "Changed files" }).getByRole("listitem").first().waitFor();
    expect(git(repoPath, "log", "--format=%s", "main")).toBe("seed");
    await screenshot("commit-failure-1-card");

    // The engineer sets who they are, and the same change is committed.
    git(repoPath, "config", "user.name", "Test");
    git(repoPath, "config", "user.email", "test@example.com");
    await card.getByRole("button", { name: "Commit again" }).click();
    const result = drawer(page).locator(".result-card");
    await result.waitFor();
    expect(await drawer(page).locator(".drawer-state").innerText()).toContain("done");
    const branch = git(repoPath, "branch", "--list", "tokama/*", "--format=%(refname:short)");
    expect(git(repoPath, "show", `${branch}:greeting.txt`)).toBe("hello world");
    await screenshot("commit-failure-2-done");
  },
  "real",
  async (home, tmp) => {
    repoPath = await seedRepo(home, tmp);
  },
  // The engine's git must not find a name and email in the developer's own git config (also under XDG_CONFIG_HOME).
  { env: (tmp) => ({ XDG_CONFIG_HOME: join(tmp, "xdg"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }) },
);
