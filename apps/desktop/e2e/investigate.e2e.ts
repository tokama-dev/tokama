// Investigate incident against the sample engine: New work lists it among the read-only workflows
// and shows both steps on the Investigator, and Start puts an item in the list with its drawer.
import { expect } from "vitest";
import { drawer, flow, row } from "./harness.js";

flow("Investigate incident: New work shows both steps on the Investigator, and Start opens the item", async ({ page, screenshot }) => {
  const text = "Orders fail with a 500 since 14:05 UTC";
  await page.locator("textarea.np-text").click();
  await page.locator("textarea.np-text").fill(text);
  await page.locator(".np-trigger", { hasText: "Workflow" }).click();
  expect((await page.locator('.np-list [role="option"]').allTextContents()).map((entry) => entry.replace(/^✓/, "")).filter((entry) => entry.startsWith("Investigate"))).toEqual(["Investigate incidentread-only"]);
  await page.getByRole("option", { name: /^Investigate incident/ }).click();
  await page.locator(".np-trigger", { hasText: "Repos" }).click();
  await page.getByRole("option", { name: /orders-api/ }).click();
  await page.keyboard.press("Escape");

  const steps = page.locator(".np-steps");
  await steps.waitFor();
  const shown = (await steps.innerText()).replace(/\s+/g, " ");
  expect(shown).toContain("Investigate · Investigator");
  expect(shown).toContain("Challenge · Investigator");
  await page.locator(".np-start:not([disabled])").waitFor();
  await screenshot("investigate-1-new-work");

  await page.locator(".np-start").click();
  await row(page, text).waitFor();
  await drawer(page).getByRole("heading", { name: text }).waitFor();
  expect(await drawer(page).innerText()).toContain("Investigate incident");
  await screenshot("investigate-2-item");
});
