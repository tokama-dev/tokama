// The Workflows page in Settings, on the sample engine: the list with each file's state, a valid
// workflow in plain words with its flow, and a broken one whose problem lines open the file there.
// Driven by keyboard where a user would, so the page stays reachable without a mouse. Then a real
// repo's workflow on the real engine, opened in the editor ($VISUAL is a stand-in that records what it was given).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { flow } from "./harness.js";

flow("shows workflows with their flow, steps and problems in Settings", async ({ page, resize, screenshot }) => {
  await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Workflows" }).click();
  const list = page.getByRole("list", { name: "Workflow files" });
  await list.getByRole("button", { name: /Plan and build.*orders-api/ }).waitFor();
  expect(await page.getByRole("navigation", { name: "Settings" }).locator('[aria-current="page"]').textContent()).toBe("Workflows");
  expect(await list.locator(".tp-status").allTextContents()).toEqual(expect.arrayContaining(["✓ valid", "✕ 2 problems"]));

  const detail = page.locator("main.tp-detail");
  await detail.getByRole("heading", { name: "Plan and build" }).waitFor();
  const flowGroup = detail.getByRole("group", { name: /Start → Plan → Build → Review → Finish/ });
  await flowGroup.waitFor();
  expect(await detail.locator(".tp-steps-row").count()).toBe(3);
  expect(await detail.locator(".tp-steps-row").nth(1).textContent()).toContain("retry, up to 3");
  expect(await flowGroup.locator(".tp-node[data-kind=step]").allTextContents()).toEqual(["PlanArchitect", "BuildLocal builder", "ReviewReviewer"]);
  // The tool is its icon alone, named for assistive tech; no flow box and no Steps row writes the tool's name.
  expect(await flowGroup.locator(".tp-node[data-kind=step] .tp-tool img").evaluateAll((imgs) => imgs.map((img) => img.getAttribute("alt")))).toEqual(["Claude Code", "Claude Code", "Codex CLI"]);
  expect((await detail.locator(".tp-steps-sub").allInnerTexts()).map((text) => text.trim())).toEqual(["·", "·", "·"]);
  await screenshot("6-workflows");

  // The agent's tooltip on keyboard focus, and a step lit from its box.
  await flowGroup.getByRole("button", { name: /Local builder/ }).focus();
  const tip = page.getByRole("tooltip");
  await tip.waitFor();
  expect(await tip.textContent()).toContain("edits");
  expect(await tip.textContent()).toContain("runs commands");
  expect(await tip.textContent()).toContain("no web");
  expect(await tip.textContent()).toContain("Open in Settings →");
  await screenshot("6a-workflows-tooltip");
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "detached" });
  await flowGroup.getByRole("button", { name: "Review", exact: true }).click();
  expect(await detail.locator(".tp-steps-row[data-on] .tp-steps-pick").allTextContents()).toEqual(["Review"]);
  await screenshot("6b-workflows-step-picked");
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
    await screenshot(`6c-workflows-${width}`);
    if (width === 1400) {
      // Wide boxes: each agent name shows whole, with the tool's icon on the same line right after it.
      expect(await flowGroup.locator(".tp-node[data-kind=step]").evaluateAll((boxes) => boxes.some((box) => box.hasAttribute("data-compact")))).toBe(false);
      expect(await flowGroup.locator(".tp-agt > .agent-name").evaluateAll((names) => names.map((name) => name.scrollWidth <= name.clientWidth))).toEqual([true, true, true]);
      expect(
        await flowGroup.locator(".tp-agt").evaluateAll((agents) =>
          agents.map((agent) => {
            const name = agent.querySelector(".agent-name")!.getBoundingClientRect();
            const tool = agent.querySelector(".tp-tool img")!.getBoundingClientRect();
            return tool.left >= name.right && tool.top < name.bottom;
          }),
        ),
      ).toEqual([true, true, true]);
    }
  }
  await resize(1000, 800);
  // Narrow boxes: the tool goes under the name, and nothing of the agent reaches past its box's right edge.
  const stepBoxes = flowGroup.locator(".tp-node[data-kind=step]");
  expect(await stepBoxes.evaluateAll((boxes) => boxes.every((box) => box.hasAttribute("data-compact")))).toBe(true);
  expect(
    await stepBoxes.evaluateAll((boxes) =>
      boxes.every((box) => [...box.querySelectorAll(".tp-agt > *")].every((part) => part.getBoundingClientRect().right <= box.getBoundingClientRect().right)),
    ),
  ).toBe(true);
  await screenshot("6d-workflows-narrow");
  await flowGroup.getByRole("button", { name: "Review", exact: true }).click();

  // The broken sample workflow, picked by keyboard.
  await list.getByRole("button", { name: /flaky-test-fix\.yaml/ }).focus();
  await page.keyboard.press("Enter");
  await detail.getByRole("heading", { name: "✕ 2 problems" }).waitFor();
  await detail.getByRole("button", { name: "line 20" }).press("Enter");
  const marked = detail.locator(".tp-file-line[data-mark]");
  await marked.waitFor();
  expect(await marked.textContent()).toBe("20✕    agent: reviewr");
  await screenshot("7-workflows-problems");

  await page.getByRole("button", { name: "← Back" }).click();
  await page.locator("nav.rail").waitFor();
});

flow("opens an agent from the flow and from the steps table in Settings › Agents", async ({ page }) => {
  const settingsNav = page.getByRole("navigation", { name: "Settings" });
  const openWorkflows = async () => {
    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await settingsNav.getByRole("button", { name: "Workflows" }).click();
    await page.getByRole("list", { name: "Workflow files" }).getByRole("button", { name: /Plan and build.*orders-api/ }).click();
  };
  await openWorkflows();
  const detail = page.locator("main.tp-detail");
  await detail.getByRole("group", { name: /Start → Plan/ }).getByRole("button", { name: /Architect/ }).click();
  expect(await settingsNav.locator('[aria-current="page"]').textContent()).toBe("Agents");
  await page.getByRole("button", { name: /Architect/, pressed: true }).waitFor();
  await settingsNav.getByRole("button", { name: "Workflows" }).click();
  await detail.getByRole("table", { name: "Steps" }).getByRole("button", { name: "Reviewer" }).click();
  expect(await settingsNav.locator('[aria-current="page"]').textContent()).toBe("Agents");
});

flow(
  "shows a real repo's workflow and opens it in the editor",
  async ({ app, page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "workflows"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const file = join(repo, ".tokama", "workflows", "docs-fix.yaml");
    writeFileSync(file, "format: 1\nname: Docs fix\nsteps:\n  - id: fix\n    name: Fix\n    agent: buildr\n    instructions: Fix the docs.\nfinish: [commit]\n");
    // The engine reads repos.yaml and the workflows again on every query.
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);
    const args = join(realpathSync(tmp), "editor-args.txt");
    const opened = () => (existsSync(args) ? readFileSync(args, "utf8").split("\n").filter(Boolean) : []);
    await app.evaluate(({ shell }) => {
      const shown: string[] = [];
      (globalThis as { shown?: string[] }).shown = shown;
      (shell as { showItemInFolder: unknown }).showItemInFolder = (path: string) => void shown.push(path);
    });

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Workflows" }).click();
    const list = page.getByRole("list", { name: "Workflow files" });
    await list.getByRole("button", { name: /docs-fix\.yaml.*\d+ problems?/ }).click();
    const detail = page.locator("main.tp-detail");
    await detail.getByRole("heading", { name: /^✕ \d+ problems?$/ }).waitFor();
    expect(await detail.locator(".tp-problems").textContent()).toContain('"buildr"');
    for (const name of [/Quick change.*valid.*built-in/, /Plan and build.*valid.*built-in/, /Ask.*valid.*built-in/, /Review code.*valid.*built-in/, /Investigate incident.*valid.*built-in/]) await list.getByRole("button", { name }).waitFor();

    await detail.getByRole("button", { name: "Open in editor" }).click();
    await expect.poll(opened).toEqual([realpathSync(file)]);
    await detail.getByRole("button", { name: "Show in folder" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as { shown?: string[] }).shown ?? [])).toEqual([realpathSync(file)]);
  },
  "real",
  (_home, tmp) => {
    // A stand-in for the user's editor ($VISUAL): it writes the arguments it got, one per line.
    const stub = join(tmp, "stub-editor");
    writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${join(realpathSync(tmp), "editor-args.txt")}"; done\n`);
    chmodSync(stub, 0o755);
  },
  { env: (tmp) => ({ VISUAL: join(tmp, "stub-editor") }) },
);

flow(
  "cuts a long agent name to one line inside its step box, and says what the agents may do",
  async ({ page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "workflows"), { recursive: true });
    mkdirSync(join(home, ".tokama", "agents"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const name = "Security reviewer bot for the orders service and its billing";
    writeFileSync(join(home, ".tokama", "agents", "long-bot.md"), `---\nformat: 1\nname: ${name}\nruns_on: claude-code\nmodel: sonnet\ntools: read-only\nshell: true\n---\nReview the change.\n`);
    writeFileSync(join(repo, ".tokama", "workflows", "long-name.yaml"), "format: 1\nname: Long name\nuses:\n  repos: read\nstart:\n  needs: [text, repo]\nsteps:\n  - id: review\n    name: Review\n    agent: long-bot\n    instructions: Review the change.\n    data: repo-and-diff\n  - id: sum\n    name: Summarise\n    agent: long-bot\n    instructions: Summarise the review.\n    data: repo-and-diff\nfinish: [findings]\n");
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Workflows" }).click();
    await page.getByRole("list", { name: "Workflow files" }).getByRole("button", { name: /long-name\.yaml|Long name/ }).click();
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
    // The full name and the tool are in the tooltip.
    await box.locator(".tp-ag").focus();
    const tip = page.getByRole("tooltip");
    await tip.waitFor();
    expect(await tip.textContent()).toContain(name);
    expect(await tip.textContent()).toContain("sonnet");
    expect(await detail.getByRole("group", { name: /Start → Review → Summarise → Finish/ }).count()).toBe(1);
    // The tooltip says in three words what the agent may do; Can use lists no commands any more.
    expect(await tip.textContent()).toContain("reads");
    expect(await tip.textContent()).toContain("runs commands");
    expect(await detail.locator('section[aria-label="Can use"]').textContent()).not.toContain("Commands");
  },
  "real",
);

flow(
  "shows the reserved step id, unknown reference root and newer format messages on a real repo's workflow",
  async ({ page, tmp, home }) => {
    const repo = join(tmp, "billing-api");
    mkdirSync(join(repo, ".tokama", "workflows"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const dir = join(repo, ".tokama", "workflows");
    writeFileSync(join(dir, "reserved.yaml"), "format: 1\nname: Reserved\nsteps:\n  - id: inputs\n    name: Fix\n    agent: builder\n    instructions: Fix {{ item.title }}.\nfinish: [findings]\n");
    writeFileSync(join(dir, "newer.yaml"), "format: 2\nname: Newer\n");
    writeFileSync(join(home, ".tokama", "repos.yaml"), `format: 1\nrepos:\n  - id: billing-api\n    path: ${realpathSync(repo)}\n    base_branch: main\n    checks: []\n`);

    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Workflows" }).click();
    const list = page.getByRole("list", { name: "Workflow files" });
    const detail = page.locator("main.tp-detail");
    await list.getByRole("button", { name: /reserved\.yaml/ }).click();
    await detail.getByRole("heading", { name: /^✕ \d+ problems?$/ }).waitFor();
    const problems = await detail.locator(".tp-problems").textContent();
    expect(problems).toContain('"inputs" is a reserved name; pick another step id.');
    expect(problems).toContain('Step "inputs" uses {{ item... }} in its instructions, but "item" is not a step in this workflow.');
    await list.getByRole("button", { name: /newer\.yaml/ }).click();
    await detail.getByRole("heading", { name: "✕ 1 problem" }).waitFor();
    expect(await detail.locator(".tp-problems").textContent()).toContain("This workflow needs a newer Tokama (format 2). Update Tokama to use it.");
  },
  "real",
);
