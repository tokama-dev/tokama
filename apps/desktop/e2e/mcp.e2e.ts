// The MCP servers of a step, in the real app. The agent's switch on Settings > Agents, against the
// real engine and its files in the test's `~/.tokama/agents`; and the "used:" line of a step, against
// the sample engine, whose item "Keep the write-up button filled" calls servers named sql, logs,
// tickets and metrics. The repo's own servers: Add repo and Edit repo and their switch, against a real
// engine and a temp repo with a `.mcp.json`; and the grey point under "Sent out" with its link to Edit
// repo, against the sample engine. Screenshots go to `<outDir>/screenshots`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
    const mcp = detail.getByRole("switch", { name: "Your Claude Code servers. A repo’s own servers only when you started them for that repo." });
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

const gitIn = (folder: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" }).trim();
const repoWith = (tmp: string, name: string, mcp: Record<string, object> | undefined): string => {
  const folder = join(tmp, name);
  mkdirSync(folder);
  gitIn(folder, "init", "-q", "-b", "main");
  if (mcp !== undefined) writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: mcp }));
  gitIn(folder, "commit", "-q", "--allow-empty", "-m", "first");
  return folder;
};

flow(
  "lists the MCP servers a repo defines in Add repo and Edit repo, starts none until the switch is turned on and saved, and holds back one that is new or changed",
  async ({ app, page, tmp, home, screenshot }) => {
    const LONG = "orders-reporting-warehouse-sync";
    const plain = repoWith(tmp, "plain-api", undefined);
    const orders = repoWith(tmp, "orders-api", { sql: { command: "node", args: ["sql.js"] }, [LONG]: { command: "node" }, logs: { url: "https://logs.example.test/mcp" } });
    const pick = (folder: string) =>
      app.evaluate(({ dialog }, path) => {
        (dialog as { showOpenDialog: unknown }).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, folder);
    const reposFile = () => readFileSync(join(home, ".tokama", "repos.yaml"), "utf8");

    // A repo that defines no server has no block.
    await pick(plain);
    await page.getByRole("button", { name: "+ Add repo" }).click();
    const plainDialog = page.getByRole("dialog", { name: "Add repo" });
    await expect.poll(() => plainDialog.getByLabel("Id", { exact: true }).inputValue()).toBe("plain-api");
    expect(await plainDialog.locator(".rd-mcp").count()).toBe(0);
    await plainDialog.getByRole("button", { name: "Add repo" }).click();
    await plainDialog.waitFor({ state: "detached" });

    // One that defines three: the names as text, the long one cut, and the switch Off.
    await pick(orders);
    await page.getByRole("button", { name: "+ Add repo" }).click();
    const add = page.getByRole("dialog", { name: "Add repo" });
    const block = add.locator(".rd-mcp");
    await block.waitFor();
    expect(await block.locator(".rd-mcp-line").evaluate((el) => el.firstChild?.textContent)).toBe("This repo defines 3 MCP servers: ");
    const cut = block.locator(`.rd-mcp-line .mono[title="${LONG}"]`);
    expect(await cut.locator("[aria-hidden]").innerText()).toBe("orders-reporting-warehou…");
    expect(await block.locator(".rd-mcp-line .mono").allInnerTexts()).toHaveLength(4);
    expect(await block.locator(".rd-mcp-line .rd-dim").innerText()).toBe("· in .mcp.json");
    const sw = block.getByRole("switch", { name: "Start them for this repo" });
    expect(await sw.getAttribute("aria-checked")).toBe("false");
    expect(await sw.innerText()).toContain("Off");
    await sw.scrollIntoViewIfNeeded();
    await screenshot("mcp-repo-add");
    await add.getByRole("button", { name: "Add repo" }).click();
    await add.waitFor({ state: "detached" });
    expect(reposFile(), "nothing of the repo's started or approved").not.toMatch(/mcp_servers:\s+start: true/);

    // Edit repo: turning the switch on is saved with the dialog, and approves the three servers as they are.
    const edit = page.getByRole("dialog", { name: "Edit repo" });
    const editSwitch = () => edit.getByRole("switch", { name: "Start them for this repo" });
    const openEdit = async () => {
      await page.getByRole("button", { name: "Actions for orders-api" }).click();
      await page.getByRole("menuitem", { name: /^Edit…/ }).click();
      await editSwitch().waitFor();
    };
    await openEdit();
    expect(await editSwitch().getAttribute("aria-checked")).toBe("false");
    await editSwitch().click();
    expect(reposFile(), "the switch is part of the form: nothing is saved yet").not.toMatch(/mcp_servers:\s+start: true/);
    await edit.getByRole("button", { name: "Save" }).click();
    await edit.waitFor({ state: "detached" });
    const started = reposFile();
    expect(started).toMatch(/mcp_servers:\s+start: true/);
    for (const name of ["sql", LONG, "logs"]) expect(started).toContain(`${name}: `);
    expect(started).not.toContain("metrics");

    // The repo gets a fourth server: it is new, so it is listed with "Start it too" and not started.
    writeFileSync(join(orders, ".mcp.json"), JSON.stringify({ mcpServers: { sql: { command: "node", args: ["sql.js"] }, [LONG]: { command: "node" }, logs: { url: "https://logs.example.test/mcp" }, metrics: { command: "node" } } }));
    await openEdit();
    const point = edit.locator(".rd-mcp-point");
    await point.waitFor();
    expect((await point.innerText()).replace(/\s+/g, " ")).toContain("New or changed since you turned this on: metrics · not started · Start it too");
    await point.scrollIntoViewIfNeeded();
    await screenshot("mcp-repo-edit-changed");
    await point.getByRole("button", { name: "Start it too" }).click();
    await edit.getByRole("button", { name: "Save" }).click();
    await edit.waitFor({ state: "detached" });
    expect(reposFile()).toContain("metrics: ");

    // Off forgets what was approved.
    await openEdit();
    expect(await edit.locator(".rd-mcp-point").count()).toBe(0);
    await editSwitch().click();
    await edit.getByRole("button", { name: "Save" }).click();
    await edit.waitFor({ state: "detached" });
    // Absent means Off: the key and every fingerprint are gone.
    expect(reposFile()).not.toContain("mcp_servers");
    expect(reposFile()).not.toContain("metrics: ");
  },
  "real",
  (_home, tmp) => {
    setClaude(tmp, "ready");
    setCodex(tmp, "missing");
  },
  { env: fakeToolsEnv },
);

flow("says under Sent out that a repo's MCP servers were not started, and the link opens Edit repo with the focus on the switch", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await segment(page, "All").click();
  await page.locator(".range").selectOption("30d");
  // Done in orders-api, which defines two servers and keeps the switch Off: the step started neither.
  await openRow(page, "Fix the null check in cart totals");
  const card = drawer(page).getByRole("region", { name: "Result" });
  await card.waitFor();
  const sent = card.locator(".rc-row", { hasText: "Sent out" });
  const point = sent.locator(".rc-detail", { hasText: "Repo MCP servers not started" });
  expect((await point.innerText()).replace(/\s+/g, " ")).toBe("– not started: Repo MCP servers not started (2) · Edit repo");
  expect(await point.locator("[data-tone]").count(), "a note: no colour").toBe(0);
  await screenshot("mcp-sent-out-point");

  await point.getByRole("button", { name: "Edit repo" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit repo" });
  const sw = dialog.getByRole("switch", { name: "Start them for this repo" });
  await sw.waitFor();
  expect(await dialog.locator(".rd-mcp-line").innerText()).toBe("This repo defines 2 MCP servers: sql, logs · in .mcp.json");
  expect(await sw.getAttribute("aria-checked")).toBe("false");
  await expect.poll(() => sw.evaluate((el) => el === document.activeElement), { message: "the switch has the focus" }).toBe(true);
  await screenshot("mcp-sent-out-edit-repo");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
});
