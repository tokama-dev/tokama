// Finishing a done item from the drawer and from its Done row: Open PR and Discard on the sample
// engine, and Merge and Discard on the real engine with a temp repo. The real flow seeds the Tokama home before the app
// starts: a repo, and two done items whose commits sit on their own worktree branches, as the run
// loop leaves them. No remote is touched.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
import type { Locator } from "playwright-core";
import { expect } from "vitest";
import { drawer, flow, openRow, row, segment, sidebarRow } from "./harness.js";

const SAMPLE_DONE = "Fix the null check in cart totals";

flow("opens a pull request for a done item from the row's menu, then removes its worktree after a confirmation", async ({ page, screenshot }) => {
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  const line = row(page, SAMPLE_DONE).locator("xpath=..");
  await line.hover();
  const split = line.locator(".finish-split");
  expect(await split.locator(".finish-split-main").innerText()).toBe("Merge into main");
  await split.getByRole("button", { name: `More ways to finish ${SAMPLE_DONE}` }).click();
  const menu = split.getByRole("menu");
  expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(["Merge into main\nlocal merge, then clean up", "Open PR\nPush tokama/00000011 to github.com/northwind/orders-api and open a PR with gh", "Discard…"]);
  await screenshot("finish-2-row-menu");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });

  await openRow(page, SAMPLE_DONE);
  const finish = drawer(page).locator(".finish");
  await finish.waitFor();
  expect((await finish.locator(".finish-head").innerText()).replace(/\s+/g, " ")).toBe("FINISH tokama/00000011 · 1 commit ahead of main");
  // One filled button; the other two ways are in its menu.
  expect(await finish.locator(".finish-split").count()).toBe(1);
  expect(await finish.locator(".finish-split-main").innerText()).toBe("Merge into main");
  await screenshot("finish-1-offered");
  const openMenu = () => finish.getByRole("button", { name: `More ways to finish ${SAMPLE_DONE}` }).click();
  await openMenu();
  expect(await finish.getByRole("menu").getByRole("menuitem").allInnerTexts()).toEqual(["Merge into main\nlocal merge, then clean up", "Open PR\nPush tokama/00000011 to github.com/northwind/orders-api and open a PR with gh", "Discard…"]);
  // The menu opens inside the drawer, all of it in view.
  const inside = await finish.getByRole("menu").evaluate((menu) => {
    const box = menu.getBoundingClientRect();
    const panel = menu.closest(".drawer")!.getBoundingClientRect();
    return box.left >= panel.left && box.right <= panel.right;
  });
  expect(inside).toBe(true);
  await screenshot("finish-1b-drawer-menu");
  await finish.getByRole("menuitem", { name: "Discard…" }).click();
  await finish.getByRole("group", { name: "Discard this work?" }).waitFor();
  await screenshot("finish-3-discard-question");
  await finish.getByRole("button", { name: "Keep" }).click();

  await openMenu();
  await finish.getByRole("menuitem", { name: /^Open PR/ }).click();
  const ended = drawer(page).locator(".finish-ended");
  await expect.poll(() => ended.innerText().catch(() => ""), { message: "the pull request end" }).toContain("PR #128 open");
  expect(await ended.innerText()).toContain("https://github.com/northwind/orders-api/pull/128");
  expect(await drawer(page).locator(".drawer-state").innerText()).toContain("PR open");
  await expect.poll(() => row(page, SAMPLE_DONE).innerText(), { message: "the list row" }).toContain("PR #128 open");
  // The card now says the branch left the machine too.
  expect((await drawer(page).locator(".result-card .rc-row", { hasText: "Sent out" }).innerText()).replace(/\s+/g, " ")).toContain("The branch to github.com/northwind/orders-api");
  await screenshot("finish-4-pr-open");

  await ended.getByRole("button", { name: "Remove worktree" }).click();
  await ended.getByRole("group", { name: "Discard this work?" }).getByRole("button", { name: "Discard" }).click();
  await expect.poll(() => ended.innerText(), { message: "the worktree removed" }).toContain("Worktree and branch removed");
});

const MERGED_PR = "Add the missing index on order_items";

flow("shows a pull request that was merged on the code host as PR #131 merged, with its mark, in the row and in the drawer", async ({ page, screenshot }) => {
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  expect((await row(page, MERGED_PR).innerText()).replace(/\s+/g, " ")).toContain("PR #131 merged");
  await openRow(page, MERGED_PR);
  const ended = drawer(page).locator(".finish-ended");
  await ended.waitFor();
  expect(await ended.innerText()).toContain("PR #131 merged");
  expect(await ended.locator(".mark").first().innerText()).toBe("✓");
  expect(await drawer(page).locator(".drawer-state").innerText()).toContain("PR merged");
  // The state read that the drawer sends when it opens ends quietly: no notice, and the state stays.
  expect(await drawer(page).locator(".drawer-notice").count()).toBe(0);
  await screenshot("finish-5-pr-merged");
});

flow("shows a pull request that was merged on the code host as PR #131 merged on the board card", async ({ page, screenshot }) => {
  // The board exists only in a workflow's view, and Done at the 30 days range keeps the item in view at any time of day.
  await sidebarRow(page, "Quick change").click();
  await page.getByRole("radiogroup", { name: "Layout" }).getByRole("radio", { name: "Board" }).click();
  await page.locator(".columns").waitFor();
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  const card = page.locator(".card", { has: page.locator(".card-title", { hasText: MERGED_PR }) });
  await card.waitFor();
  expect(await card.locator(".card-line").innerText()).toBe("✓ PR #131 merged");
  await screenshot("finish-6-pr-merged-card");
});

/** The Diff tab's two header lines, spaces folded. */
const diffHead = async (scope: Locator) => (await scope.locator(".dv-head > p").allInnerTexts()).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);

flow("shows the Diff tab of a done item before Merge (branch against base) and after it (the merged commit)", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, SAMPLE_DONE);
  const panel = drawer(page);
  const diffTab = panel.getByRole("tab", { name: "Diff" });
  await diffTab.waitFor();
  await diffTab.click();
  await expect.poll(() => diffHead(panel), { message: "the not-merged header" }).toEqual([
    "○ Not merged yet · branch tokama/00000011 · 2 files, +8 −1",
    "Compared with main at a41c9e2, where the item started.",
  ]);
  expect(await panel.getByRole("list", { name: "Changed files" }).getByRole("listitem").count()).toBe(2);
  // Merge stays in the Finish bar; the Diff tab has no Merge of its own.
  expect(await panel.locator(".finish").getByRole("button", { name: "Merge into main" }).count()).toBe(1);
  expect(await panel.locator(".dv").getByRole("button", { name: /Merge/ }).count()).toBe(0);
  await screenshot("finish-8-diff-not-merged");

  await panel.locator(".finish").getByRole("button", { name: "Merge into main" }).click();
  await expect.poll(() => diffHead(panel).catch(() => []), { message: "the merged header" }).toEqual([
    expect.stringMatching(/^✓ Merged as [0-9a-f]{7} into main · 2 files, \+8 −1$/),
    "The merged commit compared with main before it.",
  ]);
  const commit = /Merged as ([0-9a-f]{7})/.exec((await diffHead(panel))[0]!)![1]!;

  await panel.getByRole("button", { name: "Open diff in full view" }).click();
  const full = page.locator(".expanded");
  const split = full.getByRole("table", { name: "Side-by-side diff of src/cart/totals.ts" });
  await split.waitFor();
  expect(await split.getByRole("columnheader").allInnerTexts()).toEqual(["BEFORE · MAIN A41C9E2", `AFTER · ${commit.toUpperCase()}`]);
  await screenshot("finish-9-diff-merged-side-by-side");
});

/** Plain git in the fixture repo, without the developer's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

const workflow = (file: string) =>
  parseWorkflowRecord({
    schemaVersion: 3,
    ref: "builtin/quick-change",
    id: "quick-change",
    source: { kind: "builtin" },
    name: "Quick change",
    uses: { repos: { picked: "edit", named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    steps: [
      { id: "fix", name: "Fix", agentId: "builder", instructions: { text: `Edit ${file}.` }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [] },
    ],
    finish: ["commit"],
  });

const MERGE_TITLE = "Fix the greeting typo";
const DISCARD_TITLE = "Rename the notes file";
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** An agent runtime that writes one file per call, by the item's title, and ends. */
const scripted = (writes: Record<string, [string, string]>): AgentRuntime => ({
  async *launch(request) {
    yield { type: "started", pid: 4242 };
    const write = Object.entries(writes).find(([title]) => request.prompt.includes(title))?.[1];
    if (write !== undefined) writeFileSync(join(request.cwd, write[0]), write[1]);
    yield { type: "end", outcome: "completed", usage: NO_TOKENS };
  },
});

/**
 * A repo, its repos.yaml entry, and two done items made by the real run loop with a scripted
 * agent: each has its worktree, its commit on the item branch and its steering baseline, as a
 * real run leaves them.
 */
async function seedRepo(home: string, tmp: string): Promise<string> {
  const repo = join(realpathSync(tmp), "orders-api");
  mkdirSync(repo);
  writeFileSync(join(repo, "greeting.txt"), "helo world\n");
  writeFileSync(join(repo, "notes.txt"), "one\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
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
    runtime: () => scripted({ [MERGE_TITLE]: ["greeting.txt", "hello world\n"], [DISCARD_TITLE]: ["notes.txt", "two\n"] }),
  });
  for (const [title, file] of [[MERGE_TITLE, "greeting.txt"], [DISCARD_TITLE, "notes.txt"]] as const) {
    const parsed = workflow(file);
    if (!parsed.ok) throw new Error("the fixture workflow does not parse");
    const started = await loop.startItem({ workflow: parsed.value, repoId: config.id, text: title });
    if (!started.ok) throw new Error(started.error.message);
    await loop.settled(started.value);
    if (store.get(started.value)?.state !== "done") throw new Error(`the seeded item did not end done: ${JSON.stringify(store.get(started.value)?.outcome)}`);
  }
  await loop.close();
  return repo;
}

let repoPath = "";

flow(
  "merges one done item into main from its row and discards another, in a real repo",
  async ({ page, screenshot }) => {
    await segment(page, "Done").click();
    await page.locator(".range").selectOption("30d");

    // A checkout on another branch: Merge is refused in place, and nothing moves.
    git(repoPath, "switch", "-q", "-c", "feature/login");
    await openRow(page, MERGE_TITLE);
    const offer = drawer(page).locator(".finish");
    await offer.getByRole("button", { name: "Merge into main" }).click();
    await expect.poll(() => offer.locator(".finish-notice").innerText().catch(() => ""), { message: "the refusal", timeout: 20_000 }).toContain("Your checkout is on another branch.");
    expect(await offer.locator(".finish-notice").innerText()).toContain("Your checkout is on feature/login, not main.");
    expect(await offer.locator(".finish-split-main").innerText()).toBe("Try again");
    await screenshot("finish-7-refused-other-branch");
    git(repoPath, "switch", "-q", "main");
    await drawer(page).getByRole("button", { name: "Close" }).click();

    // Before Merge, Diff shows the branch against the commit the item started from.
    await openRow(page, MERGE_TITLE);
    await drawer(page).getByRole("tab", { name: "Diff" }).click();
    const base = git(repoPath, "rev-parse", "--short=7", "main");
    await expect.poll(() => diffHead(drawer(page)).catch(() => []), { message: "the not-merged header", timeout: 20_000 }).toEqual([
      expect.stringMatching(/^○ Not merged yet · branch tokama\/[0-9a-f]{8} · 1 file, \+1 −1$/),
      `Compared with main at ${base}, where the item started.`,
    ]);
    await drawer(page).getByRole("button", { name: "Close" }).click();

    // Merge from the Done row's split button.
    const line = row(page, MERGE_TITLE).locator("xpath=..");
    await line.hover();
    await line.locator(".finish-split-main").click();
    await expect.poll(() => row(page, MERGE_TITLE).innerText(), { message: "the merged row", timeout: 20_000 }).toMatch(/Merged into main · [0-9a-f]{7}/);
    expect(git(repoPath, "show", "main:greeting.txt")).toBe("hello world");
    expect(git(repoPath, "status", "--porcelain")).toBe("");
    // Only the other item's worktree and branch are left.
    expect(git(repoPath, "worktree", "list").split("\n").filter((entry) => entry.includes(".tokama/wt"))).toHaveLength(1);
    expect(git(repoPath, "branch", "--list", "tokama/*").split("\n").filter(Boolean)).toHaveLength(1);
    await openRow(page, MERGE_TITLE);
    await expect.poll(() => drawer(page).locator(".finish-ended").innerText(), { message: "the merged end" }).toMatch(/Merged into main · [0-9a-f]{7} · \d\d:\d\d\s+Worktree and branch removed/);
    await screenshot("finish-5-merged");
    // After it, Diff shows the merged commit against main before it.
    await drawer(page).getByRole("tab", { name: "Diff" }).click();
    const merged = git(repoPath, "rev-parse", "--short=7", "main");
    await expect.poll(() => diffHead(drawer(page)).catch(() => []), { message: "the merged header", timeout: 20_000 }).toEqual([
      `✓ Merged as ${merged} into main · 1 file, +1 −1`,
      "The merged commit compared with main before it.",
    ]);
    expect(await drawer(page).locator(".dv-file").innerText()).toContain("greeting.txt");

    await openRow(page, DISCARD_TITLE);
    await drawer(page).getByRole("heading", { name: DISCARD_TITLE }).waitFor();
    const finish = drawer(page).locator(".finish");
    // The merge moved main on; this branch still starts from the old main and is thrown away.
    await finish.getByRole("button", { name: /^More ways to finish/ }).click();
    await finish.getByRole("menuitem", { name: "Discard…" }).click();
    await finish.getByRole("group", { name: "Discard this work?" }).getByRole("button", { name: "Discard" }).click();
    await expect.poll(() => drawer(page).locator(".finish-ended").innerText().catch(() => ""), { message: "the discarded end", timeout: 20_000 }).toContain("Discarded");
    expect(await drawer(page).locator(".drawer-state").innerText()).toContain("discarded");
    await screenshot("finish-6-discarded");
    expect(git(repoPath, "branch", "--list", "tokama/*")).toBe("");
    expect(existsSync(join(repoPath, ".tokama", "wt"))).toBe(true);
    expect(git(repoPath, "show", "main:notes.txt")).toBe("one");
  },
  "real",
  async (home, tmp) => {
    repoPath = await seedRepo(home, tmp);
  },
);

flow("asks which editor to open a sample file in, and says why when it cannot", async ({ page, screenshot }) => {
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, SAMPLE_DONE);
  const panel = drawer(page);
  await panel.getByRole("tab", { name: "Diff" }).click();
  await panel.getByRole("button", { name: "Open in your editor" }).click();
  const picker = page.getByRole("dialog", { name: "Open in…" });
  await picker.waitFor();
  expect(await picker.locator(".dlg-sub").innerText()).toBe("src/cart/totals.ts");
  expect(await picker.getByRole("radio").count()).toBeGreaterThanOrEqual(2);
  await screenshot("editor-1-picker");
  // The sample items have no files on this computer: the picker stays, with the reason as text.
  await picker.getByRole("button", { name: "Open", exact: true }).click();
  await expect.poll(() => picker.getByRole("alert").innerText().catch(() => ""), { message: "the reason" }).toContain("The sample items have no files on this computer to open.");
  await screenshot("editor-3-failed");
  await picker.getByRole("button", { name: "Cancel" }).click();
  await picker.waitFor({ state: "detached" });
  // Escape closes the picker only: the drawer stays open.
  await panel.getByRole("button", { name: "Open in your editor" }).click();
  await picker.waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached" });
  await panel.getByRole("tab", { name: "Diff" }).waitFor();
});

flow(
  "opens a file of a real item in the editor from $VISUAL: its worktree before a merge, the checkout after it",
  async ({ page, tmp }) => {
    const args = join(realpathSync(tmp), "editor-args.txt");
    const opened = () => (existsSync(args) ? readFileSync(args, "utf8").split("\n").filter(Boolean) : []);
    await segment(page, "Done").click();
    await page.locator(".range").selectOption("30d");

    // The first click asks which editor; the one named by $VISUAL is chosen already.
    await openRow(page, MERGE_TITLE);
    const panel = drawer(page);
    await panel.getByRole("tab", { name: "Diff" }).click();
    await panel.getByRole("button", { name: "Open in your editor" }).click();
    const picker = page.getByRole("dialog", { name: "Open in…" });
    await picker.waitFor();
    expect(await picker.getByRole("radio", { checked: true }).locator("xpath=..").innerText()).toContain("Your editor from $VISUAL");
    await picker.getByRole("button", { name: "Open", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    await expect.poll(opened, { message: "the worktree file" }).toHaveLength(1);
    expect(opened()[0]).toContain(join(repoPath, ".tokama", "wt"));
    expect(opened()[0]).toMatch(/\/greeting\.txt$/);
    expect(readFileSync(opened()[0]!, "utf8")).toBe("hello world\n");

    // Now it is remembered: the link names the editor and a click opens at once.
    const link = panel.getByRole("button", { name: "Open in stub-editor" });
    await link.click();
    await expect.poll(opened, { message: "the second open" }).toHaveLength(2);
    expect(await page.getByRole("dialog", { name: "Open in…" }).count()).toBe(0);
    await drawer(page).getByRole("button", { name: "Close" }).click();

    // After the merge the worktree is gone: the card opens the user's checkout, the Diff its file in it.
    const line = row(page, MERGE_TITLE).locator("xpath=..");
    await line.hover();
    await line.locator(".finish-split-main").click();
    await expect.poll(() => row(page, MERGE_TITLE).innerText(), { message: "the merged row", timeout: 20_000 }).toMatch(/Merged into main · [0-9a-f]{7}/);
    await openRow(page, MERGE_TITLE);
    await drawer(page).locator(".finish-ended").getByRole("button", { name: "Open in stub-editor" }).click();
    await expect.poll(opened, { message: "the checkout" }).toHaveLength(3);
    expect(opened()[2]).toBe(repoPath);
    await drawer(page).getByRole("tab", { name: "Diff" }).click();
    await drawer(page).locator(".dv-panel-head").getByRole("button", { name: "Open in stub-editor" }).click();
    await expect.poll(opened, { message: "the file in the checkout" }).toHaveLength(4);
    expect(opened()[3]).toBe(join(repoPath, "greeting.txt"));
  },
  "real",
  async (home, tmp) => {
    repoPath = await seedRepo(home, tmp);
    // A stand-in for the user's editor: it writes the arguments it got, one per line.
    const stub = join(tmp, "stub-editor");
    writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${join(realpathSync(tmp), "editor-args.txt")}"; done\n`);
    chmodSync(stub, 0o755);
  },
  { env: (tmp) => ({ VISUAL: join(tmp, "stub-editor") }) },
);
