// The Get started checklist in the real app, on a real engine with an empty home and a fake
// `claude` on the PATH (e2e/fake-tools.ts) that the flow changes between checks: from no AI CLI at
// all, through logged out, to ready; then a repo, the first Quick change, the "Setup done" line, and
// Help > Get started. git is the machine's own. Screenshots go to `<outDir>/screenshots`.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { fakeToolsEnv, setClaude, setCodex } from "./fake-tools.js";
import { flow } from "./harness.js";

const SAMPLE_TASK = "Fix typos and unclear sentences in README.md";
/** The engine caches its checks for 5 s, and the list asks again every 5 s: a change shows within about 10 s. */
const CHECK_TIMEOUT_MS = 25_000;
/** Less than the list's 10 s poll, so only a fresh answer to Check again can make it. */
const FRESH_TIMEOUT_MS = 5_000;

const list = (page: Page) => page.getByRole("region", { name: "Get started" });
const row = (page: Page, id: "ai-cli" | "git" | "repo" | "quick-change") => list(page).locator(`[data-row="${id}"]`);
const words = (page: Page) => list(page).locator(".gs-word").allInnerTexts();
const count = (page: Page) => list(page).locator(".gs-count").innerText();

/** A git repo with a README, and (with `checks`) a test script that Add repo finds. */
function makeRepo(tmp: string, name: string, checks: boolean): string {
  const folder = join(realpathSync(tmp), name);
  mkdirSync(folder);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder });
  git("init", "-q", "-b", "main");
  writeFileSync(join(folder, "README.md"), "Teh quick start\n");
  if (checks) {
    writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(join(folder, "pnpm-lock.yaml"), "");
  }
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  // The engine's git reads the repo's own config: a bare machine (CI) has no global identity, and Start refuses to commit without one.
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  return folder;
}

flow(
  "goes from no AI CLI to a first Quick change by following the list, and comes back from Help",
  async ({ app, page, tmp, screenshot }) => {
    await list(page).waitFor();
    // 1. Nothing is set up: no AI CLI, git is fine, no repo. The next step is the install link, and New work is off.
    await expect.poll(() => words(page), { message: "the rows of a first launch", timeout: CHECK_TIMEOUT_MS }).toEqual(["Not installed", "Ready", "To do", "To do"]);
    expect(await count(page)).toBe("1 of 4 done");
    expect(await page.locator("main h1").innerText()).toBe("Tokama");
    const install = row(page, "ai-cli").getByRole("link", { name: /Install Claude Code/ });
    expect(await install.getAttribute("href")).toBe("https://tokama.dev/docs/install-claude-code");
    expect(await list(page).locator(".btn-primary").count()).toBe(1);
    expect(await page.locator(".new-work").isDisabled()).toBe(true);
    expect(await page.locator(".np-text").count()).toBe(0);
    await screenshot("20-gs-1-new");

    // 2. Claude Code is installed but logged out: the row names the login command, with Copy.
    setClaude(tmp, "logged-out");
    await list(page).getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => words(page).then((all) => all[0]), { message: "logged out", timeout: CHECK_TIMEOUT_MS }).toBe("Logged out");
    expect(await row(page, "ai-cli").locator(".command-copy-text").innerText()).toBe("claude auth login");
    expect(await row(page, "ai-cli").innerText()).toContain("Claude Code 2.1.332 is installed but not logged in.");
    // The real renderer code copies; the page's clipboard is replaced so the result does not depend on window focus.
    await page.evaluate(() => {
      const seen: string[] = [];
      (globalThis as unknown as { copied: string[] }).copied = seen;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void seen.push(text) } });
    });
    await row(page, "ai-cli").getByRole("button", { name: "Copy claude auth login" }).click();
    // The ✓ is decoration for screen readers, so the button's name is Copied.
    await row(page, "ai-cli").getByRole("button", { name: "Copied" }).waitFor();
    expect(await row(page, "ai-cli").locator(".command-copy-button").textContent()).toBe("✓ Copied");
    expect(await page.evaluate(() => (globalThis as unknown as { copied: string[] }).copied)).toEqual(["claude auth login"]);
    await screenshot("20-gs-6-copied", row(page, "ai-cli"));

    // 3. Logged in: step 1 turns ✓ by itself, with no click: this is the one wait on the list's own 10 s poll (about 5 s on average), so it stays.
    setClaude(tmp, "ready");
    await expect.poll(() => words(page).then((all) => all[0]), { message: "ready, without a click", timeout: CHECK_TIMEOUT_MS }).toBe("Ready");
    expect(await count(page)).toBe("2 of 4 done");
    expect(await list(page).locator(".btn-primary").allInnerTexts()).toEqual(["Add repo"]);
    await screenshot("20-gs-2-partly");
    await screenshot("20-gs-6-ready", row(page, "ai-cli"));

    // 4. Add the first repo through the list; Start a Quick change unlocks.
    const folder = makeRepo(tmp, "orders-api", true);
    await app.evaluate(({ dialog }, path) => {
      (dialog as { showOpenDialog: unknown }).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, folder);
    expect(await row(page, "quick-change").getByRole("button", { name: "Start a Quick change" }).isDisabled()).toBe(true);
    await row(page, "repo").getByRole("button", { name: "Add repo" }).click();
    const add = page.getByRole("dialog", { name: "Add repo" });
    // The engine reads the folder (git, build files) before the dialog fills in; that is a query on a busy runner, so wait for it to end, not for a fixed time.
    await add.waitFor();
    await add.getByText("Reading the folder…").waitFor({ state: "detached" });
    await expect.poll(() => add.getByLabel("Id", { exact: true }).inputValue(), { message: "the suggested id" }).toBe("orders-api");
    await add.getByRole("button", { name: "Add repo" }).click();
    await add.waitFor({ state: "detached" });
    await expect.poll(() => words(page), { message: "the repo is added" }).toEqual(["Ready", "Ready", "Added", "To do"]);
    expect(await row(page, "repo").innerText()).toContain("pnpm test");
    expect(await list(page).locator(".btn-primary").allInnerTexts()).toEqual(["Start a Quick change"]);

    // 5. Start a Quick change fills in New work and starts nothing.
    await row(page, "quick-change").getByRole("button", { name: "Start a Quick change" }).click();
    const box = page.locator("textarea.np-text");
    await expect.poll(() => box.inputValue(), { message: "the sample task" }).toBe(SAMPLE_TASK);
    expect(await box.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, document.activeElement === el])).toEqual([0, SAMPLE_TASK.length, true]);
    expect(await page.locator(".np-trigger", { hasText: "Workflow" }).innerText()).toContain("Quick change");
    expect(await page.locator(".np-trigger", { hasText: "Repos" }).innerText()).toContain("orders-api");
    await page.locator(".np-start:not([disabled])").waitFor();
    await screenshot("20-gs-3-newwork");

    // 6. Start: the list folds into the "Setup done" line, and the item is running below it.
    await page.locator(".np-start").click();
    await page.locator(".gs-line-done").waitFor();
    expect(await page.locator(".gs-line-title").innerText()).toBe("Setup done");
    expect(await list(page).count()).toBe(0);
    expect(await page.locator("main h1").innerText()).toBe("All work");
    await screenshot("20-gs-4-done-line");

    // 7. Help > Get started opens the list again over the work, checked again, with Close.
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("help-get-started")?.click());
    await list(page).waitFor();
    // Opening it checks every row again; the AI CLI row says Checking… for a moment first.
    await expect.poll(() => count(page), { message: "everything is done", timeout: CHECK_TIMEOUT_MS }).toBe("4 of 4 done");
    expect(await row(page, "quick-change").innerText()).toContain(SAMPLE_TASK);
    expect(await page.locator(".gs-line-done").count()).toBe(0);
    await screenshot("20-gs-5-help");
    await list(page).getByRole("button", { name: "Close" }).click();
    await list(page).waitFor({ state: "detached" });
  },
  "real",
  undefined,
  { env: fakeToolsEnv },
);

flow(
  "starts the first Quick change on a repo without checks, and shows an older AI CLI as ready",
  async ({ page, tmp, screenshot }) => {
    await list(page).waitFor();
    await expect.poll(() => words(page), { message: "everything but the first run is done", timeout: CHECK_TIMEOUT_MS }).toEqual(["Ready", "Ready", "Added", "To do"]);
    const quick = row(page, "quick-change");
    expect(await quick.innerText()).toContain("Opens New work with a sample task you can change");
    expect(await list(page).locator(".btn-primary").allInnerTexts()).toEqual(["Start a Quick change"]);
    await screenshot("20-gs-6-no-checks", quick);

    // A Quick change opens New work with its own workflow.
    await quick.getByRole("button", { name: "Start a Quick change" }).click();
    await expect.poll(() => page.locator(".np-trigger", { hasText: "Workflow" }).innerText()).toContain("Quick change");
    await page.keyboard.press("Escape");

    // An older Claude Code is still ready: Tokama sets no minimum version for it.
    setClaude(tmp, "old");
    await list(page).getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => words(page).then((all) => all[0]), { message: "an older Claude Code is ready", timeout: CHECK_TIMEOUT_MS }).toBe("Ready");
    expect(await page.locator(".new-work").getAttribute("aria-disabled")).toBeNull();
    await screenshot("20-gs-6-older-claude", row(page, "ai-cli"));

    // Logged out stops all work, and the sidebar says why.
    setClaude(tmp, "logged-out");
    await list(page).getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => words(page).then((all) => all[0]), { message: "logged out", timeout: CHECK_TIMEOUT_MS }).toBe("Logged out");
    expect(await page.locator(".new-work").getAttribute("aria-disabled")).toBe("true");
    await page.locator(".new-work").focus();
    await page.getByRole("tooltip").waitFor();
    expect(await page.getByRole("tooltip").innerText()).toBe("Set up an AI CLI first: logged out");
  },
  "real",
  (home, tmp) => {
    const folder = makeRepo(tmp, "orders-api", false);
    const tokamaHome = join(home, ".tokama");
    mkdirSync(tokamaHome, { recursive: true });
    writeFileSync(join(tokamaHome, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${folder}\n    base_branch: main\n`);
    setClaude(tmp, "ready");
  },
  { env: fakeToolsEnv },
);

flow(
  "Check again right after the list's own check shows a login at once, with the engine's 5 s cache on",
  async ({ page, tmp }) => {
    await list(page).waitFor();
    await expect.poll(() => words(page).then((all) => all[0]), { message: "logged out at first", timeout: CHECK_TIMEOUT_MS }).toBe("Logged out");
    // The user logs in and clicks Check again within the cache's 5 s: the answer must not come from the old check, and the 10 s poll is too far off to be the reason.
    setClaude(tmp, "ready");
    await list(page).getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => words(page).then((all) => all[0]), { message: "ready after Check again", timeout: FRESH_TIMEOUT_MS }).toBe("Ready");
  },
  "real",
  (home, tmp) => {
    const folder = makeRepo(tmp, "orders-api", false);
    const tokamaHome = join(home, ".tokama");
    mkdirSync(tokamaHome, { recursive: true });
    writeFileSync(join(tokamaHome, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${folder}\n    base_branch: main\n`);
    setClaude(tmp, "logged-out");
  },
  // The harness turns the cache off for every flow; this one puts the engine's default of 5 s back.
  { env: (tmp) => ({ ...fakeToolsEnv(tmp), TOKAMA_ENGINE_CHECKS_MAX_AGE_MS: "5000" }) },
);

flow(
  "with only Codex CLI: step 1 ticks, New work opens, the missing Claude Code is said before Start, and moving Builder to Codex CLI unblocks it",
  async ({ page, screenshot }) => {
    await list(page).waitFor();
    // Codex CLI alone is enough for step 1 and for opening New work.
    await expect.poll(() => words(page), { message: "everything but the first run is done", timeout: CHECK_TIMEOUT_MS }).toEqual(["Ready", "Ready", "Added", "To do"]);
    expect(await row(page, "ai-cli").innerText()).toContain("Codex CLI");
    expect(await page.locator(".new-work").getAttribute("aria-disabled")).toBeNull();

    // Nothing switches by itself: the built-in Builder still runs on Claude Code, and step 4 says so.
    const quick = row(page, "quick-change");
    const sentence = "Builder runs on Claude Code, which is not installed. Quick change can’t start yet.";
    await expect.poll(() => quick.locator(".gs-tool-problem").innerText().then((text) => text.replace(/\s+/g, " ")), { message: "step 4 names the missing tool" }).toContain(sentence);
    expect(await quick.getByRole("link", { name: /How to install Claude Code/ }).getAttribute("href")).toBe("https://tokama.dev/docs/install-claude-code");
    expect(await quick.getByRole("button", { name: "Start a Quick change" }).isDisabled()).toBe(true);
    await screenshot("20-gs-7-tool-missing", quick);

    // New work says it once more, before Start, and Start is off.
    const start = page.locator(".np-start");
    await page.locator("textarea.np-text").fill(SAMPLE_TASK);
    await page.locator(".np-trigger", { hasText: "Workflow" }).click();
    await page.getByRole("option", { name: /^Quick change/ }).click();
    await page.locator(".np-trigger", { hasText: "Repos" }).click();
    await page.getByRole("option", { name: /orders-api/ }).click();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.locator(".np-tool-problem").innerText().then((text) => text.replace(/\s+/g, " ")), { message: "the missing tool before Start" }).toContain("Builder runs on Claude Code, which is not installed.");
    expect(await page.locator(".np-steps").innerText()).toContain("Claude Code");
    expect(await page.locator(".np-reason").innerText()).toBe("1 AI tool is missing");
    expect(await start.isDisabled()).toBe(true);
    await screenshot("20-gs-8-newwork-tool-missing");

    // The link opens Builder in Settings > Agents; its tool list offers the tool that works.
    await page.locator(".np-tool-problem").getByRole("button", { name: "Change in Settings › Agents" }).click();
    const detail = page.locator(".agent-detail");
    await detail.getByRole("heading", { name: "Builder", level: 2 }).waitFor();
    await detail.locator(".agent-field").first().locator("button.combobox-trigger").click();
    const options = page.getByRole("option");
    expect(await options.filter({ hasText: "Claude Code" }).innerText()).toContain("not installed");
    const codex = options.filter({ hasText: "Codex CLI" });
    await expect.poll(() => codex.getAttribute("aria-disabled"), { message: "Codex CLI can be picked", timeout: CHECK_TIMEOUT_MS }).not.toBe("true");
    await codex.click();
    await detail.locator(".agent-saved").waitFor();
    await page.getByRole("button", { name: "← Back" }).click();
    await page.locator(".settings").waitFor({ state: "detached" });

    // Back in New work: the form holds what it held before Settings (text, workflow, repo), no tool is missing,
    // Start is on, and the step shows Codex CLI with the "!".
    expect(await page.locator("textarea.np-text").inputValue()).toBe(SAMPLE_TASK);
    expect(await page.locator(".np-trigger", { hasText: "Repos" }).innerText()).toContain("orders-api");
    await page.locator(".np-start:not([disabled])").waitFor();
    expect(await page.locator(".np-tool-problem").count()).toBe(0);
    expect(await page.locator(".np-steps .np-tool .tool-mark").getAttribute("aria-label")).toBe("Codex CLI");
    expect(await page.locator(".np-steps .cx-bang").count()).toBe(0);
    expect(await page.locator(".np-steps").innerText()).toContain("edits · runs commands");
    await screenshot("20-gs-9-newwork-codex");

    // The workflow page marks the same step: the "!" in its box and in its Steps row, the tool as icon and name.
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Workflows" }).click();
    await page.getByRole("list", { name: "Workflow files" }).getByRole("button", { name: /Quick change.*valid.*built-in/ }).click();
    const flowBox = page.locator(".tp-node[data-kind=step]", { hasText: "Builder" });
    await flowBox.waitFor();
    expect(await flowBox.locator(".cx-bang").count()).toBe(0);
    expect(await flowBox.locator(".tp-tool img.backend-mark").count()).toBe(1);
    expect(await flowBox.locator(".tp-tool img.backend-mark").getAttribute("alt")).toBe("Codex CLI");
    expect(await flowBox.innerText()).not.toContain("Codex CLI");
    expect(await page.locator(".tp-steps-row", { hasText: "Builder" }).locator(".cx-bang").count()).toBe(0);
    await screenshot("20-gs-10-workflow-codex");
  },
  "real",
  (home, tmp) => {
    const folder = makeRepo(tmp, "orders-api", true);
    const tokamaHome = join(home, ".tokama");
    mkdirSync(tokamaHome, { recursive: true });
    writeFileSync(join(tokamaHome, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${folder}\n    base_branch: main\n    checks:\n      - pnpm test\n`);
    setCodex(tmp, "ready");
  },
  { env: fakeToolsEnv },
);
