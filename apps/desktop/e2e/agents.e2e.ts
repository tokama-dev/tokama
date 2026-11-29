// Settings > Agents in the real app: the built-in agents, a personal agent and one that does not
// load, read from files in the test's `~/.tokama/agents`. The page is read-only. Screenshots go to
// `<outDir>/screenshots`.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { fakeToolsEnv, setClaude, setCodex } from "./fake-tools.js";
import { flow } from "./harness.js";

const agentFile = (name: string, runsOn: string) => `---\nformat: 1\nname: ${name}\nruns_on: ${runsOn}\nmodel: sonnet\ntools: read-only\nicon: eye\n---\nYou are ${name}. Read the diff and say what is risky.\n`;

flow("lists the built-in and personal agents, and a file that does not load with its problem", async ({ page, home, resize, screenshot }) => {
  const agents = join(home, ".tokama", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "scribe.md"), agentFile("Scribe", "claude-code"));
  writeFileSync(join(agents, "triager.md"), agentFile("Triager", "claud-code"));

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Agents" }).click();
  const rows = page.locator(".agents-list .agent-row");
  await rows.first().waitFor();
  expect(await rows.locator(".agent-row-name").allInnerTexts()).toEqual(["Architect", "Builder", "Helper", "Reviewer", "Scribe", "✕ brokentriager"]);
  expect((await rows.locator(".agent-row-line").allInnerTexts()).map((text) => text.trim())).toEqual(["· opus", "· sonnet", "· haiku", "· opus", "· sonnet", "agents/triager.md"]);
  expect(await rows.locator(".agent-row-line img").evaluateAll((imgs) => imgs.map((img) => img.getAttribute("alt")))).toEqual(Array(5).fill("Claude Code"));

  const detail = page.locator(".agent-detail");
  expect(await detail.getByRole("heading", { name: "Architect", level: 2 }).count()).toBe(1);
  expect(await detail.innerText()).toContain("builtin/architect.md");
  await screenshot("10-agents");

  await rows.filter({ hasText: "Scribe" }).click();
  expect(await detail.innerText()).toContain("agents/scribe.md");
  expect(await detail.innerText()).toContain("Read the diff and say what is risky.");

  await rows.filter({ hasText: "triager" }).click();
  await detail.getByText("This file does not load").waitFor();
  expect(await detail.locator(".agent-problems").innerText()).toContain("runs_on 'claud-code' isn't known. Did you mean claude-code?");
  await screenshot("10-agents-problem");
  // The macOS CI screen: narrower, and the three panes still fit.
  await resize(1024, 642);
  await screenshot("10-agents-problem-1024");
  await resize(1200, 800);

  expect(await page.locator(".agents input:not([aria-label='Filter agents']), .agents textarea, .agents select").count()).toBe(0);
  await page.getByRole("button", { name: "← Back" }).click();
  await page.locator(".settings").waitFor({ state: "detached" });
  await page.locator("nav.rail").waitFor();
});

flow(
  "changes the AI tool of a built-in agent to Codex CLI in its own file, shows the !, and Reset removes the file",
  async ({ page, home, screenshot }) => {
    const file = join(home, ".tokama", "agents", "builder.md");
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Agents" }).click();
    const rows = page.locator(".agents-list .agent-row");
    await rows.first().waitFor();
    const builder = rows.filter({ hasText: "Builder" });
    await builder.click();
    const detail = page.locator(".agent-detail");
    const toolField = detail.locator(".agent-field").first().locator("button.combobox-trigger");
    // The list of tools is read from the engine, which checks both CLIs first.
    await toolField.waitFor({ timeout: 30_000 });
    expect(await toolField.innerText()).toContain("Claude Code");
    expect(await detail.locator(".cx-bang").count()).toBe(0);
    expect(existsSync(file)).toBe(false);

    // Codex CLI is in the list with its state; Claude Code and Codex CLI both run a Builder.
    await toolField.click();
    const codex = page.getByRole("option", { name: /Codex CLI/ });
    await expect.poll(() => codex.getAttribute("aria-disabled"), { message: "Codex CLI can be picked", timeout: 25_000 }).not.toBe("true");
    expect(await codex.innerText()).toContain("0.172.0");
    await codex.click();

    // Saved at once, as the person's own copy; the built-in is unchanged.
    await detail.locator(".agent-saved").waitFor();
    expect(await detail.locator(".agent-saved").innerText()).toContain("Saved as your own copy. The built-in Builder is unchanged.");
    expect(await detail.locator(".agent-saved").innerText()).toContain("Model set to gpt-5-codex, the default of Codex CLI.");
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("runs_on: codex-cli");
    expect(text).toContain("model: gpt-5-codex");
    // Builder edits, so the amber "!" follows the tool, and its tooltip opens on a click.
    await detail.locator(".cx-bang").waitFor();
    await detail.locator(".cx-bang").click();
    await page.getByRole("tooltip").getByText("Codex CLI can’t limit commands to a list").waitFor();
    await screenshot("10-agents-codex-note");
    await page.keyboard.press("Escape");
    await page.getByRole("tooltip").waitFor({ state: "detached" });
    await expect.poll(() => builder.locator(".agent-row-line img").getAttribute("alt")).toBe("Codex CLI");
    await expect.poll(() => builder.locator(".agent-row-line").innerText()).toContain("· gpt-5-codex");

    // Reset asks once and removes only that file.
    await detail.getByRole("button", { name: "Reset to built-in" }).click();
    expect(await detail.locator(".agent-stored").innerText()).toContain("Remove your copy of Builder?");
    await screenshot("10-agents-reset");
    await detail.getByRole("button", { name: "Remove it" }).click();
    await expect.poll(() => existsSync(file)).toBe(false);
    await expect.poll(() => builder.locator(".agent-row-line img").getAttribute("alt")).toBe("Claude Code");
    await expect.poll(() => builder.locator(".agent-row-line").innerText()).toContain("· sonnet");
    expect(await detail.locator(".cx-bang").count()).toBe(0);
    // The page shows the reset state, not the message about the copy that is gone.
    await expect.poll(() => detail.locator(".agent-was-reset").innerText()).toContain("Builder is the built-in again");
    expect(await detail.locator(".agent-saved").count()).toBe(0);
    expect(await detail.locator(".agent-stored").innerText()).toContain("Built-in");
  },
  "real",
  (_home, tmp) => {
    setClaude(tmp, "ready");
    setCodex(tmp, "ready");
  },
  { env: fakeToolsEnv },
);
