// Settings > Connections in the real app, on the sample engine (its secret store is in memory, so
// no OS keychain is touched). The sample connections are listed and cannot be changed. A new
// connection starts a small MCP server written into the test's temp dir: add it with a secret,
// test it, tick a tool, see a changed tool list after a second test, restart the app and find the
// same state, then remove it. The secret value must not appear on the page or in connections.yaml.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { flow } from "./harness.js";

const SERVER = `
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const here = new URL(".", import.meta.url).pathname;
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") return reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
  if (message.method === "tools/list") return reply(message.id, { tools: JSON.parse(readFileSync(here + "tools.json", "utf8")) });
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } }) + "\\n");
});
`;
const tool = (name: string, description: string, reads = false) => ({ name, description, inputSchema: { type: "object" }, ...(reads ? { annotations: { readOnlyHint: true } } : {}) });
const MARKER = "marker-3c1d9a7e-do-not-show";

const openConnections = async (page: Page) => {
  await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Connections" }).click();
};

flow("adds, tests, ticks and removes a connection from Settings", async ({ page, tmp, home, screenshot, restart }) => {
  const dir = join(tmp, "mcp");
  const toolsFile = join(dir, "tools.json");
  await openConnections(page);

  // The sample connections: a tested one, a failed one, and ones never tested; none can be changed.
  const list = page.getByRole("list", { name: "Connection list" });
  await list.getByRole("button", { name: /Postgres · Northwind prod/ }).waitFor();
  expect(await list.getByRole("button", { name: /Azure · prod/ }).textContent()).toContain("✕ failed");
  expect(await list.getByRole("button", { name: /Postgres · staging/ }).textContent()).toContain("! not tested");
  await list.getByRole("button", { name: /Azure · prod/ }).click();
  await page.locator(".cx-failure .cx-plain").waitFor();
  expect(await page.locator(".cx-failure .cx-plain").textContent()).toBe("The server exited with code 1 before it answered.");
  expect(await page.locator(".cx-failure .cx-output").textContent()).toMatch(/ECONNREFUSED[\s\S]*\n/);
  expect(await page.locator(".cx-state").textContent()).toContain("took 1.2 s");
  expect(await page.getByRole("button", { name: "Save", exact: true }).count()).toBe(0);
  await screenshot("777-connections-failed");

  // Add one that starts the fake server, with a secret.
  await page.getByRole("button", { name: "+ Add connection" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Orders logs");
  await page.getByLabel("Command", { exact: true }).fill(`"${process.execPath}" "${join(dir, "server.mjs")}"`);
  await page.getByRole("button", { name: "+ Add a secret" }).click();
  // Key by key, as a person types: the field must stay a field after the first key.
  await page.getByLabel("Name of the secret").pressSequentially("API_KEY");
  expect(await page.getByLabel("Name of the secret").inputValue()).toBe("API_KEY");
  await page.getByLabel("Value of API_KEY").fill(MARKER);
  await screenshot("777-connections-add");
  await writeServer(dir, toolsFile, [tool("query", "Run a query and return rows.", true), tool("drop-table", "Delete a table.")]);
  await page.getByRole("button", { name: "Save and test" }).click();
  // The state line of the open connection, not the first "✓ ready" on the page (a sample row has one).
  const detail = page.locator(".cx-detail");
  await detail.locator(".cx-state", { hasText: "✓ ready" }).waitFor();
  await detail.getByText("Saved in your keychain").waitFor();
  expect(await detail.textContent()).toContain("2 tools");
  expect(await page.locator("body").innerHTML()).not.toContain(MARKER);
  for (const field of await page.locator("input").all()) expect(await field.inputValue()).not.toContain(MARKER);
  expect(readFileSync(join(home, ".tokama", "connections.yaml"), "utf8")).not.toContain(MARKER);
  expect(await list.getByRole("button", { name: /Orders logs/ }).textContent()).toContain("no tool ticked yet");

  // Tick one tool: the click is saved, with no Save.
  // The box shows the saved state, so it turns on when the engine has answered, not at the click.
  await page.getByLabel("Agents may call query").click();
  await expect.poll(() => page.getByLabel("Agents may call query").isChecked()).toBe(true);
  await expect.poll(() => list.getByRole("button", { name: /Orders logs/ }).textContent()).toContain("read tools only");
  expect(await page.locator(".cx-tools-head").textContent()).toContain("1 of 2 ticked");
  await screenshot("777-connections-tested");

  // The server changes its tools: the ticked one is gone and a new one is not ticked.
  writeFileSync(toolsFile, JSON.stringify([tool("vacuum", "Reclaim storage."), tool("drop-table", "Delete a table.")]));
  await page.getByRole("button", { name: "Test again" }).click();
  await page.getByText("1 new tool since the last test: vacuum. It is not ticked.").waitFor();
  await page.getByText(/The ticked tool query is gone\./).waitFor();
  expect(await page.getByLabel("Agents may call vacuum").isChecked()).toBe(false);
  await screenshot("777-connections-changed");

  // The same state after a restart.
  const again = await restart();
  await openConnections(again.page);
  const row = again.page.getByRole("list", { name: "Connection list" }).getByRole("button", { name: /Orders logs/ });
  await row.click();
  await again.page.getByText("Saved in your keychain").waitFor();
  expect(await again.page.locator(".cx-state").textContent()).toContain("✓ ready");
  expect(await again.page.locator(".cx-tools-head").textContent()).toContain("0 of 2 ticked");
  // What the last Test found is kept by the engine, so it shows again.
  await again.page.getByText("1 new tool since the last test: vacuum. It is not ticked.").waitFor();
  await again.page.getByText(/The ticked tool query is gone\./).waitFor();
  expect(await again.page.locator(".cx-state").textContent()).toMatch(/took \d/);
});

// A restarted app signs with a new key, which the engine that kept running does not know, so this
// flow removes without a restart.
flow("removes a connection after one question", async ({ page, home, screenshot }) => {
  await openConnections(page);
  await page.getByRole("button", { name: "+ Add connection" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Tickets · Northwind");
  await page.getByRole("radio", { name: "URL" }).click();
  await page.getByLabel("URL", { exact: true }).fill("https://127.0.0.1:9/mcp");
  await page.getByRole("button", { name: "Save and test" }).click();
  const list = page.getByRole("list", { name: "Connection list" });
  await list.getByRole("button", { name: /Tickets · Northwind/ }).waitFor();
  const file = join(home, ".tokama", "connections.yaml");
  expect(readFileSync(file, "utf8")).toContain("Tickets · Northwind");

  await page.getByRole("button", { name: "Remove connection…" }).click();
  const confirm = page.getByRole("dialog", { name: "Remove Tickets · Northwind?" });
  await screenshot("777-connections-remove");
  await confirm.getByRole("button", { name: "Remove connection" }).click();
  await confirm.waitFor({ state: "detached" });
  await expect.poll(() => list.getByRole("button", { name: /Tickets · Northwind/ }).count()).toBe(0);
  expect(!existsSync(file) || !readFileSync(file, "utf8").includes("Tickets · Northwind")).toBe(true);
});

async function writeServer(dir: string, toolsFile: string, tools: unknown[]): Promise<void> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.mjs"), SERVER);
  writeFileSync(toolsFile, JSON.stringify(tools));
}
