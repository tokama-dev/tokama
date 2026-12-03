// Suggest with AI and Try checks in the Add repo dialog. On the sample engine the helper's answer
// and the check results are canned, picked by the folder's name (`fail`, `empty`, `slow` in it);
// the folder itself is a real git repo, so the dialog's own suggestions and add_repo are real. On
// the real engine Try checks runs the commands in a throwaway worktree of a temp repo.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ElectronApplication, Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { fakeToolsEnv, setClaude } from "./fake-tools.js";
import { flow } from "./harness.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

/** A git repo with one commit and a package.json that has a test script. */
function makeRepo(tmp: string, name: string, files: Record<string, string> = {}): string {
  const folder = join(tmp, name);
  mkdirSync(folder);
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  writeFileSync(join(folder, "pnpm-lock.yaml"), "");
  for (const [file, text] of Object.entries(files)) writeFileSync(join(folder, file), text);
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "first");
  return folder;
}

async function openAdd(app: ElectronApplication, page: Page, folder: string): Promise<Locator> {
  await app.evaluate(({ dialog }, path) => {
    (dialog as { showOpenDialog: unknown }).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);
  await page.getByRole("button", { name: "+ Add repo" }).click();
  const add = page.getByRole("dialog", { name: "Add repo" });
  await add.getByRole("textbox", { name: /^Checks/ }).waitFor();
  return add;
}

const checksOf = (dialog: Locator) => dialog.getByRole("textbox", { name: /^Checks/ });
const setupOf = (dialog: Locator) => dialog.getByRole("textbox", { name: /^Setup command/ });

flow(
  "suggests checks with AI, adds one and edits one by hand, tries them, and adds the repo",
  async ({ app, page, tmp, home, screenshot, resize }) => {
    // Tall enough that the dialog shows whole in its screenshots.
    await resize(1200, 1700);
    const folder = makeRepo(tmp, "orders-api");
    const add = await openAdd(app, page, folder);
    expect(await checksOf(add).inputValue()).toBe("pnpm test");
    await screenshot("repo-helpers-a-buttons", add);

    // The first send to a cloud AI tool asks once, and nothing is sent before the answer.
    await add.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await add.getByText("Send this folder's file names and build files to Claude Code?").waitFor();
    await screenshot("repo-helpers-g-consent", add);
    await add.getByRole("button", { name: "Not now" }).click();
    await add.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await add.getByRole("button", { name: "Send and suggest" }).click();
    await add.locator(".ch-status").waitFor();
    await screenshot("repo-helpers-h-running", add);

    // The answer: three rows, one already in the field; nothing was added or run.
    const card = add.getByRole("region", { name: "Suggested checks" });
    await card.waitFor();
    expect(await checksOf(add).inputValue()).toBe("pnpm test");
    expect(await card.textContent()).toContain("1 setup · 3 checks · 2 new");
    // The folder's pnpm-lock.yaml filled the field, and the answer's setup row is the same command.
    expect(await setupOf(add).inputValue()).toBe("pnpm install --frozen-lockfile");
    await screenshot("repo-helpers-i-answer", add);

    await card.getByRole("button", { name: "Add pnpm lint" }).click();
    expect(await checksOf(add).inputValue()).toBe("pnpm test\npnpm lint");

    // Edit a row: the one-command rule holds, and Enter does not save the repo.
    await card.getByRole("button", { name: "Edit pnpm typecheck" }).click();
    const edit = card.getByRole("textbox", { name: /^Edit the command/ });
    await edit.fill("pnpm typecheck && pnpm lint");
    await card.getByText("One command only: no &&, | or redirects.").waitFor();
    await screenshot("repo-helpers-i2-edit", add);
    await edit.press("Enter");
    expect(await checksOf(add).inputValue()).toBe("pnpm test\npnpm lint");
    expect(await add.isVisible()).toBe(true);
    await edit.fill("pnpm typecheck");
    await edit.press("Enter");
    expect(await checksOf(add).inputValue()).toBe("pnpm test\npnpm lint\npnpm typecheck");

    // Try checks: every check runs, the lint one fails, its output is plain text.
    await add.getByRole("button", { name: "Try checks" }).click();
    await add.getByText("Trying setup, then 3 checks").waitFor();
    await screenshot("repo-helpers-k-trying", add);
    const results = add.getByRole("region", { name: "Try checks results" });
    await results.waitFor();
    expect(await results.locator(".ch-card-title").textContent()).toContain("1 of 3 check commands failed");
    expect(await results.locator(".ch-trial-word").allInnerTexts()).toEqual(["Done", "Passed", "Failed, exit 1", "Passed"]);
    await results.getByRole("button", { name: "Output" }).click();
    expect(await results.locator(".ch-output-text").textContent()).toContain("prefer-const");
    await screenshot("repo-helpers-l-results", add);

    // The repo is added with the three lines, even though one check failed.
    await add.getByRole("button", { name: "Add repo", exact: true }).click();
    await add.waitFor({ state: "detached" });
    const yaml = readFileSync(join(home, ".tokama", "repos.yaml"), "utf8");
    expect(yaml).toContain("- pnpm test");
    expect(yaml).toContain("- pnpm lint");
    expect(yaml).toContain("- pnpm typecheck");
    expect(yaml).toContain("setup: pnpm install --frozen-lockfile");

    // The agreement is remembered: the next folder sends at once, and the app wrote it down.
    await expect.poll(() => (JSON.parse(readFileSync(join(home, ".tokama", "desktop.json"), "utf8")) as { helperConsent?: string[] }).helperConsent).toEqual(["claude-code"]);
    const second = await openAdd(app, page, makeRepo(tmp, "checkout-web"));
    await second.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await second.locator(".ch-status").waitFor();
    expect(await second.getByText("Send this folder's file names").count()).toBe(0);
    await second.getByRole("button", { name: "Stop" }).click();
    await second.getByText("Stopped.").waitFor();
    expect(await second.textContent()).toContain("Nothing was added to Checks.");
    await screenshot("repo-helpers-j-stopped", second);
  },
);

flow(
  "shows a failed answer, an empty answer and a retry on the sample engine",
  async ({ app, page, tmp, screenshot, resize }) => {
    await resize(1200, 1700);
    const consent =(dialog: Locator) => dialog.getByRole("button", { name: "Send and suggest" });
    const failing = await openAdd(app, page, makeRepo(tmp, "fail-api"));
    await failing.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await consent(failing).click();
    await failing.getByText("No usable answer.").waitFor();
    await screenshot("repo-helpers-j-failed", failing);
    await page.keyboard.press("Escape");
    await failing.waitFor({ state: "detached" });

    const retrying = await openAdd(app, page, makeRepo(tmp, "retry-api"));
    await retrying.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await retrying.getByText("Asking again, the first answer could not be read").waitFor();
    await page.keyboard.press("Escape");

    // No commands in the field: the button is in the "No checks found" box, and the answer is a note.
    const emptyFolder = join(tmp, "empty-docs");
    mkdirSync(emptyFolder);
    git(emptyFolder, "init", "-q", "-b", "main");
    writeFileSync(join(emptyFolder, "README.md"), "docs\n");
    git(emptyFolder, "add", "-A");
    git(emptyFolder, "commit", "-q", "-m", "first");
    const empty = await openAdd(app, page, emptyFolder);
    await empty.getByText("No checks found in this folder.").waitFor();
    await screenshot("repo-helpers-b-no-checks", empty);
    await empty.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await empty.getByText("Claude Code · haiku suggested no checks").waitFor();
    expect(await empty.locator(".ch-note").textContent()).toContain("No build files found.");
    await screenshot("repo-helpers-i3-empty", empty);
  },
);

const SUGGEST_ABOUT = "Proposes up to four check commands from the folder's file names and build files. Sends those names and files to your AI tool; asks you before the first send.";

flow(
  "turns AI suggestions off in Settings: the box, the greyed Suggest with AI with its reason and its ?, and the link back to the switch",
  async ({ app, page, tmp, screenshot, resize }) => {
    await resize(1200, 1700);
    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    // General is the first entry of the Settings list, above every group.
    const entries = page.locator("nav[aria-label='Settings'] .settings-entry");
    expect(await entries.first().innerText()).toBe("General");
    expect(await entries.first().evaluate((el) => el.closest("[role='group']") === null)).toBe(true);
    await page.getByRole("button", { name: "General", exact: true }).click();
    expect(await page.getByRole("heading", { name: "General", level: 1 }).count()).toBe(1);
    // The box: its line, the switch On, what it runs on, and the list with its tooltip.
    const box = page.getByRole("region", { name: "AI suggestions" });
    await box.waitFor();
    expect(await box.innerText()).toContain("Small AI jobs Tokama does for you when you click a button marked “with AI”. They use a small model on your AI tool, read only what the button says, and never change files.");
    const flip = box.getByRole("switch", { name: "AI suggestions" });
    expect(await flip.getAttribute("aria-checked")).toBe("true");
    expect(await flip.innerText()).toContain("On");
    expect(await box.locator(".ai-sug-runs").innerText()).toBe("Runs on\nClaude Code · haiku");
    const row = box.getByRole("listitem");
    expect((await row.innerText()).replace(/\s+/g, " ")).toBe("Suggest checks · in Add repo");
    // A key press first, so the focus counts as the keyboard's (:focus-visible).
    await page.keyboard.press("Shift");
    await row.focus();
    expect(await page.getByRole("tooltip").innerText()).toBe(SUGGEST_ABOUT);
    await screenshot("ai-suggestions-a-on", box);
    await screenshot("general-page", page.locator(".general"));
    // A keyboard user sees which row has the focus: the raised background and the 2 px ring.
    const ring = await row.evaluate((el) => ({ outline: getComputedStyle(el).outlineStyle, width: getComputedStyle(el).outlineWidth }));
    expect(ring).toEqual({ outline: "solid", width: "2px" });

    // At the default window, with the page scrolled to its end, the row's tooltip opens under the row and covers neither the switch nor the "Runs on" line.
    await row.blur();
    await resize(1200, 768);
    await expect.poll(() => page.evaluate(() => innerHeight)).toBeLessThanOrEqual(768);
    await page.locator(".general").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await row.focus();
    await page.getByRole("tooltip").waitFor();
    const tip = (await page.getByRole("tooltip").boundingBox())!;
    for (const covered of [flip, box.locator(".ai-sug-runs")]) {
      const at = (await covered.boundingBox())!;
      const apart = tip.y >= at.y + at.height || tip.y + tip.height <= at.y || tip.x >= at.x + at.width || tip.x + tip.width <= at.x;
      expect(apart, "the tooltip covers the switch or the Runs on line").toBe(true);
    }
    expect(tip.y).toBeGreaterThanOrEqual((await row.boundingBox())!.y + (await row.boundingBox())!.height);
    await row.blur();
    await resize(1200, 1700);

    // Off: only the word and the switch change; the engine keeps it.
    await flip.click();
    await box.getByRole("switch", { name: "AI suggestions", checked: false }).waitFor();
    expect(await flip.innerText()).toContain("Off");
    expect(await box.locator(".ai-sug-runs").innerText()).toBe("Runs on\nClaude Code · haiku");
    await screenshot("ai-suggestions-b-off", box);

    // Add repo: the button is greyed with its reason and a link, and the ? beside it still explains the button.
    await page.getByRole("button", { name: "← Back" }).click();
    const add = await openAdd(app, page, makeRepo(tmp, "orders-api"));
    const suggest = add.getByRole("button", { name: "Suggest with AI", exact: true });
    await suggest.waitFor();
    expect(await suggest.isDisabled()).toBe(true);
    const off = add.getByText("AI suggestions are off");
    await off.waitFor();
    // The off line reads on one line, "AI suggestions are off · Settings › General", at the dialog's normal width.
    const notice = add.getByRole("status").filter({ hasText: "AI suggestions are off" });
    expect((await notice.innerText()).replace(/\s+/g, " ").trim()).toBe("– AI suggestions are off · Settings › General");
    const offBox = await off.boundingBox();
    const linkBox = await add.getByRole("button", { name: "Settings › General" }).boundingBox();
    expect(Math.abs((offBox?.y ?? 0) + (offBox?.height ?? 0) / 2 - ((linkBox?.y ?? 100) + (linkBox?.height ?? 0) / 2))).toBeLessThan(4);
    const help = add.getByRole("button", { name: "About Suggest with AI" });
    await help.focus();
    expect(await page.getByRole("tooltip").innerText()).toBe(SUGGEST_ABOUT);
    await screenshot("ai-suggestions-c-greyed", add);

    // The link closes the dialog and opens General with the switch focused.
    await add.getByRole("button", { name: "Settings › General" }).click();
    await add.waitFor({ state: "detached" });
    expect(await page.locator("nav[aria-label='Settings'] [aria-current='page']").innerText()).toBe("General");
    const again = page.getByRole("region", { name: "AI suggestions" }).getByRole("switch", { name: "AI suggestions" });
    await again.waitFor();
    expect(await again.evaluate((element) => element === document.activeElement)).toBe(true);
    await again.click();
    await page.getByRole("region", { name: "AI suggestions" }).getByRole("switch", { name: "AI suggestions", checked: true }).waitFor();

    // On again: Add repo has a working button.
    await page.getByRole("button", { name: "← Back" }).click();
    const back =await openAdd(app, page, makeRepo(tmp, "ledger-api"));
    await back.getByRole("button", { name: "Suggest with AI", exact: true }).waitFor();
    expect(await back.getByRole("button", { name: "Suggest with AI", exact: true }).isDisabled()).toBe(false);
  },
);

flow(
  "tries checks on the real engine in a throwaway worktree: one passes, one fails, the folder is untouched",
  async ({ app, page, tmp, screenshot, resize }) => {
    await resize(1200, 1700);
    const folder = makeRepo(tmp, "billing-api", { "ok.js": "console.log(1);\n", "broken.js": "const = ;\n" });
    const add = await openAdd(app, page, folder);
    // This test is about the checks: the lockfile's setup command would need a real pnpm and registry.
    await setupOf(add).fill("");
    await checksOf(add).fill("node --check ok.js\nnode --check broken.js");
    await add.getByRole("button", { name: "Try checks" }).click();
    const results = add.getByRole("region", { name: "Try checks results" });
    await results.waitFor({ timeout: 60_000 });
    expect(await results.locator(".ch-trial-word").allInnerTexts()).toEqual(["Passed", expect.stringMatching(/^Failed, exit \d+$/)]);
    expect(await results.locator(".ch-card-title").textContent()).toContain("1 of 2 check commands failed");
    await results.getByRole("button", { name: "Output" }).click();
    expect(await results.locator(".ch-output-text").textContent()).toMatch(/SyntaxError/);
    await screenshot("repo-helpers-l-real", add);
    await add.getByRole("button", { name: "Add repo", exact: true }).click();
    await add.waitFor({ state: "detached" });

    // Edit repo has Try checks too. The fake PATH has no AI CLI, so Suggest with AI is listed but off, with the note that says why (the sample-engine flows above cover a ready one).
    await page.getByRole("button", { name: "Actions for billing-api" }).click();
    await page.getByRole("menuitem", { name: /^Edit…/ }).click();
    const edit = page.getByRole("dialog", { name: "Edit repo" });
    await edit.getByRole("button", { name: "Try checks" }).waitFor();
    // The helper list arrives after the dialog opens, so wait for it instead of counting at once.
    // The note and the button appear together, once the helper list has answered.
    await edit.getByText("No AI CLI is ready on this computer.").waitFor();
    expect(await edit.getByRole("button", { name: "Suggest with AI", exact: true }).isDisabled()).toBe(true);
    await screenshot("repo-helpers-e-edit", edit);
    await edit.getByRole("button", { name: "Try checks" }).click();
    await edit.getByRole("region", { name: "Try checks results" }).waitFor({ timeout: 60_000 });
    await page.keyboard.press("Escape");
    // The trial's worktree is gone and the folder has no new file but the local exclude line.
    expect(git(folder, "status", "--porcelain").trim()).toBe("");
    expect(git(folder, "worktree", "list").trim().split("\n")).toHaveLength(1);
    const wt = join(folder, ".tokama", "wt");
    expect(!existsSync(wt) || readdirSync(wt).length === 0).toBe(true);
  },
  "real",
  undefined,
  { env: fakeToolsEnv },
);

flow(
  "suggests checks with AI from Edit repo for a repo in the home folder: the engine reads the folder, so the run gets past gathering",
  async ({ app, page, tmp, home }) => {
    setClaude(tmp, "ready");
    // In the home folder, the setup shows the repo's path as ~/code/orders-api.
    mkdirSync(join(home, "code"), { recursive: true });
    const add = await openAdd(app, page, makeRepo(join(home, "code"), "orders-api"));
    await add.getByRole("button", { name: "Add repo", exact: true }).click();
    await add.waitFor({ state: "detached" });

    await page.getByRole("button", { name: "Actions for orders-api" }).click();
    await page.getByRole("menuitem", { name: /^Edit…/ }).click();
    const edit = page.getByRole("dialog", { name: "Edit repo" });
    await edit.getByRole("button", { name: "Suggest with AI", exact: true }).click();
    await edit.getByRole("button", { name: "Send and suggest" }).click();
    // The fake claude holds its call open, so a run that read the folder waits in "Asking"; one that could not ends as a failure.
    await edit.getByText(/^Asking Claude Code/).waitFor({ timeout: 30_000 });
    expect(await edit.getByText("The folder does not exist or cannot be read.").count()).toBe(0);
    await edit.getByRole("button", { name: "Stop" }).click();
    await edit.getByText("Stopped.").waitFor();
  },
  "real",
  undefined,
  { env: fakeToolsEnv },
);
