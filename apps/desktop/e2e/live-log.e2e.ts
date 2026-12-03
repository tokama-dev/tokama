// The live Log tab in the real app. Against the sample engine: a running step's log (the commands it
// runs, the files it reads and changes, its words, text only, Pause and Jump to end) and a finished
// step's lines under the result card's "What ran" line. Against a real engine: a scripted agent
// that runs a command and edits a file, seeded through the real run loop, whose saved lines the
// Log tab shows, with Diff → leading to the changed file. Window sizes match the design's frames.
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
import type { Locator } from "playwright-core";
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

/** The time of every row ends before its kind word starts (the text of the two is not the same as the boxes of the two). */
async function expectTimeClearOfWord(log: Locator): Promise<void> {
  const rows = log.locator(".term-row:has(.term-time:not(:empty)):has(.term-word:not(:empty))");
  expect(await rows.count()).toBeGreaterThan(3);
  const overlaps = await rows.evaluateAll((all) =>
    all.flatMap((row) => {
      const time = row.querySelector(".term-time")!;
      const word = row.querySelector(".term-word")!;
      // The text's own box, not the grid cell: a text wider than its column spills out of the cell.
      const range = document.createRange();
      range.selectNodeContents(time);
      return range.getBoundingClientRect().right > word.getBoundingClientRect().left ? [`${time.textContent} / ${word.textContent}`] : [];
    }),
  );
  expect(overlaps).toEqual([]);
}

const RUNNING = "Paginate the orders list";
const FINISHED = "Keep the write-up button filled";
const REAL = "Fix the greeting typo";

flow("shows a running step's log: its commands, files and words as text, a command that has not ended, and Pause", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await openRow(page, RUNNING);
  const panel = drawer(page);
  await expect.poll(() => panel.getByRole("tab").allInnerTexts(), { message: "the drawer's tabs" }).toEqual(["Steps", "Output", "Checks", "Log · live"]);
  await panel.getByRole("tab", { name: "Log · live" }).click();
  const log = panel.locator(".term-body");
  await expect.poll(() => log.locator(".term-row").count(), { message: "the saved lines" }).toBeGreaterThan(10);

  const words = (await log.locator(".term-word").allInnerTexts()).filter((word) => word !== "");
  expect(words.slice(0, 3)).toEqual(["tokama", "says", "read"]);
  for (const word of ["± edit", "$ run", "✕ error"]) expect(words).toContain(word);
  // The command in flight says how long it has run; a command that ended shows how.
  await expect.poll(() => log.locator(".term-running").innerText(), { message: "the running command" }).toMatch(/^running /);
  expect(await log.locator(".term-note").allInnerTexts()).toContainEqual(expect.stringMatching(/exit 0 · 8\.1 s · 22 more lines ▾/));

  // Agent text is text: the markup in its words shows as characters, and no colour code or link is made.
  const said = await log.locator('.term-row[data-tone="say"] .term-text').allInnerTexts();
  expect(said.at(-1)).toContain("<b>bold</b> and <script>alert(1)</script>");
  expect(said.join("\n")).not.toContain("\u001b");
  expect(said.join("\n")).not.toContain("[31m");
  expect(await panel.locator("script").count()).toBe(0);
  expect(await log.locator("a, b, strong").count()).toBe(0);
  // The running item has no Diff tab yet, so no line leads to one.
  expect(await log.getByRole("button", { name: /^Diff →/ }).count()).toBe(0);
  expect(await panel.locator(".term-foot").innerText()).toMatch(/^Live · last line .+ ago\s+\d+ lines · text only$/);
  await expectTimeClearOfWord(log);
  await screenshot("L1-log-live");

  await panel.getByRole("button", { name: "Pause", exact: false }).click();
  await expect.poll(() => panel.locator(".term-foot").innerText(), { message: "the paused foot" }).toMatch(/^⏸ Paused at \d\d:\d\d:\d\d\s+Jump to end ↓$/);
  await screenshot("L2-log-paused");
  await panel.locator(".term-foot").getByRole("button", { name: "Jump to end ↓" }).click();
  await expect.poll(() => panel.locator(".term-foot").innerText(), { message: "following again" }).toMatch(/^Live/);
});

flow("shows a finished step's lines from the record, and the result card's What ran line opens them", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, FINISHED);
  const panel = drawer(page);
  const ran = panel.getByRole("region", { name: "What ran" });
  await expect.poll(() => ran.locator(".how-line").innerText(), { message: "the What ran line" }).toBe("21 commands · 5 files changed · 1 question · 2 errors · Open the log →");
  expect(await ran.locator(".how-measured").innerText()).toBe("Tokama measured");
  await screenshot("L4-result-card-ran", ran);

  await ran.getByRole("button", { name: "Open the log →" }).click();
  await expect.poll(() => panel.getByRole("tab", { name: "Log", exact: true }).getAttribute("aria-selected")).toBe("true");
  await panel.locator(".lg-step", { hasText: "Build" }).click();
  const log = panel.locator(".term-body");
  await expect.poll(() => log.locator(".term-row").count(), { message: "the saved lines" }).toBeGreaterThan(5);
  expect(await log.locator(".term-text").first().innerText()).toBe("Attempt 3 started · why: the reviewer asked for changes");
  // A step that ended has no Pause; one counted line says how it went.
  expect(await panel.getByRole("button", { name: "Pause" }).count()).toBe(0);
  expect(await panel.locator(".lg-sum-main").innerText()).toMatch(/^✓ Build done · 3 attempts/);
  expect(await panel.locator(".term-foot").innerText()).toMatch(/^Ended \d\d:\d\d · nothing is running\s+\d+ lines · text only$/);
  await expectTimeClearOfWord(log);
  // A piped test run that exited 0 folds to the lines from the one that decided it, not its first lines.
  const decided = log.locator('.term-row[data-tone="error"]').first();
  const decidedText = await decided.locator(".term-text").innerText();
  expect(decidedText).toMatch(/^✖ failing tests:\ntest at test\/result\.test\.mjs:6:1\n✖ keeps the fill without a commit\n/);
  expect(decidedText).not.toContain("ℹ cancelled");
  await screenshot("L3-log-finished");

  // A check line leads to the Checks tab, at its attempt.
  await log.getByRole("button", { name: "Checks →" }).first().click();
  await expect.poll(() => panel.getByRole("tab", { name: "Checks" }).getAttribute("aria-selected")).toBe("true");

  // The full view has wider columns: the time clears the word there too.
  await panel.getByRole("button", { name: "Open full view" }).click();
  const full = page.locator(".expanded");
  await full.getByRole("tab", { name: "Log" }).click();
  await full.locator(".lg-step", { hasText: "Build" }).click();
  await expect.poll(() => full.locator(".lg .term-row").count(), { message: "the full view's lines" }).toBeGreaterThan(5);
  await expectTimeClearOfWord(full.locator(".term-body"));
  await screenshot("L3-log-finished-full");
});

const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const OUTPUT = ["1 failing", "<script>alert(1)</script>", "\u001b[31mred\u001b[0m", "src/greeting.test.ts:4"].join("\n");

/** Plain git in the fixture repo, without the developer's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

const workflow = () =>
  parseWorkflowRecord({
    schemaVersion: 3,
    ref: "builtin/quick-fix",
    id: "quick-fix",
    source: { kind: "builtin" },
    name: "Quick fix",
    uses: { repos: { picked: "edit", named: [] }, connections: [] },
    start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
    steps: [{ id: "fix", name: "Fix", agentId: "builder", instructions: { text: "Edit greeting.txt." }, doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "repo-and-diff", sees: [], connections: [] }],
    finish: ["commit"],
  });

/** An agent runtime that reads a file, edits it, runs a command that fails and one that passes, and speaks. */
const working = (): AgentRuntime => ({
  async *launch(request) {
    yield { type: "started", pid: 4242 };
    yield { type: "turn" };
    yield { type: "text", text: "I will fix the typo in greeting.txt and run the tests." };
    yield { type: "tool_call", id: "r1", name: "Read", kind: "other", input: { file_path: "greeting.txt" } };
    yield { type: "tool_result", id: "r1" };
    writeFileSync(join(request.cwd, "greeting.txt"), "hello world\n");
    yield { type: "tool_call", id: "e1", name: "Edit", kind: "edit", input: { file_path: "greeting.txt" } };
    yield { type: "tool_result", id: "e1" };
    yield { type: "tool_call", id: "c1", name: "Bash", kind: "command", input: { command: "pnpm test" } };
    yield { type: "tool_result", id: "c1", isError: true, exitCode: 1, output: OUTPUT, more: 3 };
    yield { type: "tool_call", id: "c2", name: "Bash", kind: "command", input: { command: "pnpm test" } };
    yield { type: "tool_result", id: "c2", isError: false, exitCode: 0, output: "2 passed" };
    // A piped command exits with the code of its last part: this one failed and still says 0.
    yield { type: "tool_call", id: "c3", name: "Bash", kind: "command", input: { command: "cat missing.txt 2>&1 | tee /dev/null" } };
    yield { type: "tool_result", id: "c3", isError: false, exitCode: 0, output: "cat: missing.txt: No such file or directory" };
    // The same for a test run cut by `tail`: the runner reported a failure and the pipe still says 0.
    yield { type: "tool_call", id: "c4", name: "Bash", kind: "command", input: { command: "node --test 2>&1 | tail -25" } };
    // The summary is past the first 20 lines the row saves: it comes in `tail`, and the row shows it.
    const head = Array.from({ length: 20 }, (_, i) => `ok ${i + 1} - passes ${i}`).join("\n");
    yield { type: "tool_result", id: "c4", isError: false, exitCode: 0, output: head, more: 5, tail: "1..21\n# pass 20\n# fail 1\n# cancelled 0" };
    yield { type: "text", text: "\u001b[32mDone.\u001b[0m The <b>typo</b> is fixed." };
    yield { type: "end", outcome: "completed", usage: NO_TOKENS };
  },
});

/** A repo and one done item made by the real run loop and the scripted agent: its lines are saved as a real run saves them. */
async function seedRepo(home: string, tmp: string): Promise<string> {
  const repo = join(realpathSync(tmp), "orders-api");
  mkdirSync(repo);
  writeFileSync(join(repo, "greeting.txt"), "helo world\n");
  git(repo, "init", "-q", "-b", "main");
  // The run loop commits the item in this repo with the repo's own identity: a runner has no global one.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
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
    runtime: () => working(),
  });
  const parsed = workflow();
  if (!parsed.ok) throw new Error("the fixture workflow does not parse");
  const started = await loop.startItem({ workflow: parsed.value, repoId: config.id, text: REAL });
  if (!started.ok) throw new Error(started.error.message);
  await loop.settled(started.value);
  const seeded = store.get(started.value);
  if (seeded?.state !== "done") throw new Error(`the seeded item did not end done: ${seeded?.state} ${JSON.stringify(seeded?.decisions.map((decision) => decision.detail) ?? seeded?.outcome)}`);
  await loop.close();
  return repo;
}

flow(
  "shows the lines a real run saved: the commands and how they ended, the file it changed with Diff →, and agent text as text",
  async ({ page, resize, screenshot }) => {
    await resize(1440, 900);
    await segment(page, "Done").click();
    await page.locator(".range").selectOption("30d");
    await openRow(page, REAL);
    const panel = drawer(page);
    const ran = panel.getByRole("region", { name: "What ran" });
    await expect.poll(() => ran.locator(".how-line").innerText(), { message: "the What ran line" }).toBe("4 commands · 1 file changed · 3 errors · Open the log →");
    await screenshot("live-log-real-result-card", ran);

    await ran.getByRole("button", { name: "Open the log →" }).click();
    const log = panel.locator(".term-body");
    await expect.poll(() => log.locator(".term-row").count(), { message: "the saved lines" }).toBeGreaterThan(7);
    const words = (await log.locator(".term-word").allInnerTexts()).filter((word) => word !== "");
    expect(words.slice(0, 7)).toEqual(["tokama", "says", "read", "± edit", "$ run", "✕ error", "$ run"]);
    expect(await log.locator('.term-row[data-tone="run"] .term-text').allInnerTexts()).toEqual(["pnpm test", "pnpm test", "cat missing.txt 2>&1 | tee /dev/null", "node --test 2>&1 | tail -25"]);
    // The count on the card is the count of error rows in the log, the piped failures and `/dev/null` as written included.
    expect(await log.locator('.term-row[data-tone="error"]').count()).toBe(3);
    expect(await log.locator('.term-row[data-tone="error"]').nth(1).locator(".term-text").innerText()).toContain("cat: missing.txt: No such file or directory");
    // A piped test run that reported a failure is an error row, not "✓ exit 0".
    // Its summary came past the saved lines, so the row carries the line that decided it, behind the fold.
    const tested = log.locator('.term-row[data-tone="error"]').last();
    expect(await tested.locator(".term-text").innerText()).toMatch(/^# fail 1\n/);
    await tested.locator(".term-fold").click();
    expect(await tested.locator(".term-text").innerText()).toContain("# fail 1");
    // An error row with exit 0 says why; the failed `pnpm test` keeps its own exit code.
    const notes = await log.locator(".term-note").allInnerTexts();
    expect(notes).toContainEqual(expect.stringMatching(/exit 0, but a part of it wrote an error(?: · [\d.]+ m?s)?$/));
    expect(notes).toContainEqual(expect.stringMatching(/exit 1(?: · [\d.]+ m?s)?/));

    // The failed command: its first lines, the markup as characters, the colour code gone, the rest folded.
    const failed = log.locator('.term-row[data-tone="error"]').first();
    const output = await failed.locator(".term-text").innerText();
    expect(output).toContain("1 failing\n<script>alert(1)</script>");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("[31m");
    expect(await failed.locator(".term-note").innerText()).toMatch(/^exit 1 · .+ · \d+ more lines? ▾$/);
    expect(await panel.locator("script").count()).toBe(0);
    expect(await log.locator("a, b, strong").count()).toBe(0);
    const said = await log.locator('.term-row[data-tone="say"] .term-text').allInnerTexts();
    expect(said.at(-1)).toBe("Done. The <b>typo</b> is fixed.");
    await screenshot("live-log-real-log");

    // The edit leads to the Diff tab at its file.
    await log.getByRole("button", { name: "Diff → at greeting.txt" }).click();
    await expect.poll(() => panel.getByRole("tab", { name: "Diff" }).getAttribute("aria-selected")).toBe("true");
    await screenshot("live-log-real-diff");
  },
  "real",
  async (home, tmp) => {
    await seedRepo(home, tmp);
  },
);
