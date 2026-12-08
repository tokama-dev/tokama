// Investigate incident against the sample engine: New work starts from the workflow. The workflow's own inputs
// are fields (Environment is required), the Repo row says "No repo needed", the Connections line names each
// connection with its labels, and Start puts an item with no repo in the list, where "No repo" finds it.
import { expect } from "vitest";
import { drawer, flow, noTooltip, openRow, row, sidebarRow, titles } from "./harness.js";

flow("Investigate incident: inputs and no repo in New work, and the item shows as No repo", async ({ page, screenshot }) => {
  const text = "Alert: checkout-api 5xx rate 4.2 % since 14:05, region westeurope";
  await page.locator("textarea.np-text").click();
  await page.locator("textarea.np-text").fill(text);
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  expect((await page.locator('.np-list [role="option"]').allTextContents()).map((entry) => entry.replace(/^✓/, "")).filter((entry) => entry.startsWith("Investigate"))).toEqual(["Investigate incidentread-only"]);
  await page.getByRole("option", { name: /^Investigate incident/ }).click();

  // The question, the workflow's inputs in its order, then the repo row.
  await page.locator(".np-what-label", { hasText: "What happened?" }).waitFor();
  expect(await page.locator(".np-input .np-fl").allTextContents()).toEqual(["Environment · required", "Ticket id · optional", "Alert · optional"]);
  expect(await page.locator(".np-row").nth(1).innerText()).toContain("No repo needed");
  await page.getByRole("button", { name: "Add a repo to read…" }).waitFor();
  await page.locator(".np-trigger", { hasText: "Repos" }).waitFor({ state: "detached" });

  // The connections, by name with their labels; the provider and the steps are as they were.
  expect((await page.locator(".np-conn").allInnerTexts()).map((line) => line.replace(/\s+/g, " ").trim())).toEqual(["App Insights · Northwind prod read tools only read-only account", "Postgres · Northwind prod read tools only local AI only"]);
  const shown = (await page.locator(".np-steps").innerText()).replace(/\s+/g, " ");
  expect(shown).toContain("Investigate · Investigator");
  expect(shown).toContain("Challenge · Investigator");

  // A required input missing keeps Start grey, and the words come once Start is tried.
  expect(await page.locator(".np-start").isDisabled()).toBe(true);
  expect(await page.locator(".np-reason").innerText()).toBe("Environment is required");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.locator(".np-input-said", { hasText: "Environment is required." }).waitFor();
  await screenshot("investigate-1-new-work-missing");

  await page.getByRole("radio", { name: "staging" }).click();
  await page.locator(".np-input", { hasText: "Ticket id" }).locator("input").fill("NW-1042");
  await page.locator(".np-input-said").waitFor({ state: "detached" });
  await page.locator(".np-start:not([disabled])").waitFor();
  await screenshot("investigate-2-new-work");

  await page.locator(".np-start").click();
  await row(page, text).waitFor();
  // The row says there is no repo, and what the item may do through its connections.
  const meta = (await row(page, text).locator(".pl-meta").innerText()).replace(/\s+/g, " ");
  expect(meta).toContain("Investigate incident · No repo");
  expect(meta).toContain("read tools only · 2 connections");
  await openRow(page, text);
  expect(await drawer(page).innerText()).toContain("Investigate incident");
  await screenshot("investigate-3-item");

  // The sidebar's "No repo" lists the items with no repo, and not those in a repo.
  await sidebarRow(page, "No repo").click();
  await page.locator(".breadcrumb .crumb-here h1", { hasText: "No repo" }).waitFor();
  await noTooltip(page);
  const listed = await titles(page);
  expect(listed).toContain(text);
  expect(listed).not.toContain("Fix rounding in invoice totals");
  await screenshot("investigate-4-no-repo-list");
});

flow("New work keeps Start grey for a connection with no tool ticked, and says how to fix it", async ({ page, screenshot }) => {
  await page.locator("textarea.np-text").click();
  await page.locator("textarea.np-text").fill("Orders fail with a 500 since 14:05 UTC");
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  await page.getByRole("option", { name: /^Emergency investigator/ }).click();
  const problem = page.locator(".np-conn-problem");
  await problem.waitFor();
  expect((await problem.innerText()).replace(/\s+/g, " ")).toContain("Tick at least one tool of Azure · prod first.");
  expect(await page.locator(".np-start").isDisabled()).toBe(true);
  expect(await page.locator(".np-reason").innerText()).toBe("A connection is not ready");
  await screenshot("investigate-5-connection-not-ready");
  // "Open Connections" lands on the Connections page of Settings.
  await problem.getByRole("button", { name: "Open Connections" }).click();
  await page.getByRole("list", { name: "Connection list" }).getByRole("button", { name: /Azure · prod/ }).waitFor();
});
