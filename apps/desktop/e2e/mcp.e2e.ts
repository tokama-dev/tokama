// The MCP servers of a step, in the real app. The agent's switch on Settings > Agents, against the
// real engine and its files in the test's `~/.tokama/agents`; and the "used:" line of a step, against
// the sample engine, whose item "Keep the write-up button filled" calls servers named sql, logs,
// tickets and metrics. Screenshots go to `<outDir>/screenshots`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { fakeToolsEnv, setClaude, setCodex } from "./fake-tools.js";
import { drawer, flow, openRow, segment } from "./harness.js";

flow(
  "turns MCP servers off for a built-in agent, saves it in its own file at once, and the list shows the chip",
  async ({ page, home, screenshot }) => {
    const file = join(home, ".tokama", "agents", "builder.md");
    await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
    await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Agents" }).click();
    const rows = page.locator(".agents-list .agent-row");
    await rows.first().waitFor();
    const builder = rows.filter({ hasText: "Builder" });
    await builder.click();
    const detail = page.locator(".agent-detail");
    const mcp = detail.getByRole("switch", { name: "Your Claude Code servers and the repo’s" });
    const shell = detail.getByRole("switch", { name: "Runs commands with your access" });
    await mcp.waitFor();
    // On by default for an agent with a shell, and nothing written yet.
    expect(await mcp.getAttribute("aria-checked")).toBe("true");
    expect(await mcp.isDisabled()).toBe(false);
    expect(await builder.locator(".pill").count()).toBe(0);
    expect(existsSync(file)).toBe(false);
    await screenshot("mcp-agents-on");

    await mcp.click();
    await detail.locator(".agent-saved").waitFor();
    expect(await detail.locator(".agent-saved").innerText()).toContain("Saved as your own copy. The built-in Builder is unchanged.");
    expect(await mcp.getAttribute("aria-checked")).toBe("false");
    expect(await detail.innerText()).toContain("Steps this agent runs call no MCP server.");
    expect(readFileSync(file, "utf8")).toContain("mcp: false\n---\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The list reads the agents again: a grey chip after the model.
    await expect.poll(() => builder.locator(".pill").allInnerTexts()).toEqual(["no MCP"]);
    await screenshot("mcp-agents-off");

    // No shell, no servers: the switch shows Off and locked, with the reason, and the chip is the shell's alone.
    await shell.click();
    await expect.poll(() => builder.locator(".pill").allInnerTexts()).toEqual(["no shell"]);
    expect(await mcp.isDisabled()).toBe(true);
    expect(await mcp.getAttribute("aria-checked")).toBe("false");
    expect(await detail.innerText()).toContain("Needs Shell. An agent without a shell calls no MCP server.");
    await screenshot("mcp-agents-no-shell");

    // The choice is kept: with the shell back on and the switch turned on again, the line is gone.
    await shell.click();
    await expect.poll(() => builder.locator(".pill").allInnerTexts()).toEqual(["no MCP"]);
    expect(await mcp.isDisabled()).toBe(false);
    await mcp.click();
    await expect.poll(() => builder.locator(".pill").count()).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("mcp: true\n");
  },
  "real",
  (_home, tmp) => {
    setClaude(tmp, "ready");
    setCodex(tmp, "ready");
  },
  { env: fakeToolsEnv },
);

flow("names the servers a step called on its row, the first three and a count, and all of them on the Log tab's counted line", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, "Keep the write-up button filled");
  const panel = drawer(page);
  await panel.getByRole("tab", { name: "Steps", exact: true }).click();
  // The Plan step called two servers; the Build step four over its attempts; the others none.
  const facts = panel.locator(".step-detail");
  await expect.poll(() => facts.allInnerTexts().then((texts) => texts.filter((text) => text.includes("used:")))).toEqual([expect.stringMatching(/ · used: sql, logs$/), expect.stringMatching(/ · used: sql, logs, tickets \+1 more$/)]);
  await screenshot("mcp-used-steps");

  await panel.getByRole("tab", { name: "Log", exact: true }).click();
  await panel.locator(".lg-step", { hasText: "Build" }).click();
  await expect.poll(() => panel.locator(".lg-sum-ran").innerText()).toMatch(/ · used: sql, logs, tickets, metrics$/);
  await panel.locator(".lg-step", { hasText: "Review" }).click();
  await expect.poll(() => panel.locator(".lg-sum-main").innerText()).toMatch(/^✓ Review done/);
  expect(await panel.locator(".lg-sum-ran").innerText()).not.toContain("used:");
  await screenshot("mcp-used-log");
});
