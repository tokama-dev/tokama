// The Templates page in Settings, on the sample engine: the list with each file's state, a valid
// template in plain words with its flow, and a broken one whose problem lines open the file there.
// Driven by keyboard where a user would, so the page stays reachable without a mouse. Then a real
// repo's template on the real engine, opened in the editor (the system's opener is replaced).
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { flow } from "./harness.js";

flow("shows templates with their flow, steps and problems in Settings", async ({ page, resize, screenshot }) => {
  await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Templates" }).click();
  const list = page.getByRole("list", { name: "Template files" });
  await list.getByRole("button", { name: /Plan and build.*orders-api/ }).waitFor();
  expect(await page.getByRole("navigation", { name: "Settings" }).locator('[aria-current="page"]').textContent()).toBe("Templates");
  expect(await list.locator(".tp-status").allTextContents()).toEqual(expect.arrayContaining(["✓ valid", "✕ 2 problems"]));

  const detail = page.locator("main.tp-detail");
  await detail.getByRole("heading", { name: "Plan and build" }).waitFor();
  const flowGroup = detail.getByRole("group", { name: /Start → Plan → Build → Review → Finish/ });
  await flowGroup.waitFor();
  expect(await detail.locator(".tp-steps-row").count()).toBe(3);
  expect(await detail.locator(".tp-steps-row").nth(1).textContent()).toContain("retry, up to 3");
  expect(await flowGroup.locator(".tp-node[data-kind=step]").allTextContents()).toEqual(["PlanArchitectClaude Code", "BuildLocal builderClaude Code", "ReviewReviewerCodex CLI"]);
  await screenshot("6-templates");

  // The agent's tooltip on keyboard focus, and a step lit from its box.
  await flowGroup.getByRole("button", { name: /Local builder/ }).focus();
  const tip = page.getByRole("tooltip");
  await tip.waitFor();
  expect(await tip.textContent()).toContain("edits files");
  expect(await tip.textContent()).toContain("runs: pnpm test");
  expect(await tip.textContent()).toContain("Open in Settings →");
  await screenshot("6a-templates-tooltip");
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "detached" });
  await flowGroup.getByRole("button", { name: "Review", exact: true }).click();
  expect(await detail.locator(".tp-steps-row[data-on] .tp-steps-pick").allTextContents()).toEqual(["Review"]);
  await screenshot("6b-templates-step-picked");
  // The pane is the window less the Settings nav and the list (about 500 px): 1400 px gives a wide pane,
  // 1260 px one of about 760 px (a table), 1040 px one of about 540 px (stacked rows, like the board's T3).
  const table = detail.getByRole("table", { name: "Steps" });
  for (const width of [1400, 1260, 1040]) {
    await resize(width, 1000);
    await table.scrollIntoViewIfNeeded();
    const stacked = width === 1040;
    expect(await detail.locator(".tp-steps-head").isVisible()).toBe(!stacked);
    expect(await detail.locator(".tp-steps-k").first().isVisible()).toBe(stacked);
    // No row runs past the table, wide or stacked.
    expect(await detail.locator(".tp-steps-row").evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth))).toBe(true);
    await screenshot(`6c-templates-${width}`);
  }
  await resize(1000, 800);
  await flowGroup.getByRole("button", { name: "Review", exact: true }).click();

  // The broken sample template, picked by keyboard.
  await list.getByRole("button", { name: /flaky-test-fix\.yaml/ }).focus();
  await page.keyboard.press("Enter");
  await detail.getByRole("heading", { name: "✕ 2 problems" }).waitFor();
  await detail.getByRole("button", { name: "line 20" }).press("Enter");
  const marked = detail.locator(".tp-file-line[data-mark]");
  await marked.waitFor();
  expect(await marked.textContent()).toBe("20✕    agent: reviewr");
  await screenshot("7-templates-problems");

  await page.getByRole("button", { name: "← Back" }).click();
  await page.locator("nav.rail").waitFor();
});

flow("opens an agent from the flow and from the steps table in Settings › Agents", async ({ page }) => {
  const settingsNav = page.getByRole("navigation", { name: "Settings" });
  const openTemplates = async () => {
    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await settingsNav.getByRole("button", { name: "Templates" }).click();
    await page.getByRole("list", { name: "Template files" }).getByRole("button", { name: /Plan and build.*orders-api/ }).click();
  };
  await openTemplates();
  const detail = page.locator("main.tp-detail");
  await detail.getByRole("group", { name: /Start → Plan/ }).getByRole("button", { name: /Architect/ }).click();
  expect(await settingsNav.locator('[aria-current="page"]').textContent()).toBe("Agents");
  await page.getByRole("button", { name: /Architect/, pressed: true }).waitFor();
  await settingsNav.getByRole("button", { name: "Templates" }).click();
  await detail.getByRole("table", { name: "Steps" }).getByRole("button", { name: "Reviewer" }).click();
  expect(await settingsNav.locator('[aria-current="page"]').textContent()).toBe("Agents");
});

flow(
  "shows a real repo's template and opens it in the editor",
  async ({ app, page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "templates"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const file = join(repo, ".tokama", "templates", "docs-fix.yaml");
    writeFileSync(file, "format: 1\nname: Docs fix\nsteps:\n  - id: fix\n    name: Fix\n    agent: buildr\n    instructions: Fix the docs.\nfinish: [commit]\n");
    // The engine reads repos.yaml and the templates again on every query.
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { opened?: string[] }).opened = opened;
      (shell as { openPath: unknown }).openPath = async (path: string) => (opened.push(path), "");
      const shown: string[] = [];
      (globalThis as { shown?: string[] }).shown = shown;
      (shell as { showItemInFolder: unknown }).showItemInFolder = (path: string) => void shown.push(path);
    });

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Templates" }).click();
    const list = page.getByRole("list", { name: "Template files" });
    await list.getByRole("button", { name: /docs-fix\.yaml.*\d+ problems?/ }).click();
    const detail = page.locator("main.tp-detail");
    await detail.getByRole("heading", { name: /^✕ \d+ problems?$/ }).waitFor();
    expect(await detail.locator(".tp-problems").textContent()).toContain('"buildr"');
    for (const name of [/Quick fix.*valid.*built-in/, /Plan and build.*valid.*built-in/, /Ask.*valid.*built-in/, /Review code.*valid.*built-in/]) await list.getByRole("button", { name }).waitFor();

    await detail.getByRole("button", { name: "Open in editor" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])).toEqual([realpathSync(file)]);
    await detail.getByRole("button", { name: "Show in folder" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as { shown?: string[] }).shown ?? [])).toEqual([realpathSync(file)]);
  },
  "real",
);

flow(
  "cuts a long agent name to one line inside its step box, and says what the agents may run",
  async ({ page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "templates"), { recursive: true });
    mkdirSync(join(home, ".tokama", "agents"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const name = "Security reviewer bot for the orders service and its billing";
    writeFileSync(join(home, ".tokama", "agents", "long-bot.md"), `---\nformat: 1\nname: ${name}\nruns_on: claude-code\nmodel: sonnet\ntools: read-only\ncommands: [node]\n---\nReview the change.\n`);
    writeFileSync(join(repo, ".tokama", "templates", "long-name.yaml"), "format: 1\nname: Long name\nuses:\n  repos: read\nstart:\n  needs: [text, repo]\nsteps:\n  - id: review\n    name: Review\n    agent: long-bot\n    instructions: Review the change.\n    data: repo-and-diff\n  - id: sum\n    name: Summarise\n    agent: long-bot\n    instructions: Summarise the review.\n    data: repo-and-diff\nfinish: [findings]\n");
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Templates" }).click();
    await page.getByRole("list", { name: "Template files" }).getByRole("button", { name: /long-name\.yaml|Long name/ }).click();
    const detail = page.locator("main.tp-detail");
    const box = detail.locator(".tp-node[data-kind=step]").first();
    await box.waitFor();
    const agentName = box.locator(".tp-agt > .agent-name");
    expect(await agentName.textContent()).toBe(name);
    // Cut with an ellipsis (the text is wider than its line), and the agent stays inside the box.
    expect(await agentName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const outer = (await box.boundingBox())!;
    const inner = (await box.locator(".tp-ag").boundingBox())!;
    expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
    expect(await detail.getByRole("group", { name: /Start → Review → Summarise → Finish/ }).count()).toBe(1);
    // What the agent may run is listed under Can use.
    expect(await detail.locator('section[aria-label="Can use"]').textContent()).toContain("Commandsnode");
  },
  "real",
);

flow(
  "shows the reserved step id, unknown reference root and newer format messages on a real repo's template",
  async ({ page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "templates"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const dir = join(repo, ".tokama", "templates");
    writeFileSync(join(dir, "reserved.yaml"), "format: 1\nname: Reserved\nsteps:\n  - id: inputs\n    name: Fix\n    agent: builder\n    instructions: Fix {{ item.title }}.\nfinish: [findings]\n");
    writeFileSync(join(dir, "newer.yaml"), "format: 2\nname: Newer\n");
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Templates" }).click();
    const list = page.getByRole("list", { name: "Template files" });
    const detail = page.locator("main.tp-detail");
    await list.getByRole("button", { name: /reserved\.yaml/ }).click();
    await detail.getByRole("heading", { name: /^✕ \d+ problems?$/ }).waitFor();
    const problems = await detail.locator(".tp-problems").textContent();
    expect(problems).toContain('"inputs" is a reserved name; pick another step id.');
    expect(problems).toContain('Step "inputs" uses {{ item... }} in its instructions, but "item" is not a step in this template.');
    await list.getByRole("button", { name: /newer\.yaml/ }).click();
    await detail.getByRole("heading", { name: "✕ 1 problem" }).waitFor();
    expect(await detail.locator(".tp-problems").textContent()).toContain("This template needs a newer Tokama (format 2). Update Tokama to use it.");
  },
  "real",
);
