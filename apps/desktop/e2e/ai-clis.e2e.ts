// Settings > AI CLIs in the real app on the sample engine: the sample setup says Claude Code is
// installed and logged in, the arguments come from the adapter and show after "Show the command".
// The one control is the switch for the CLI's own setup. Whether the
// `claude` file is found depends on this machine, so only the stable parts are checked.
// Screenshots go to `<outDir>/screenshots`.
import { expect } from "vitest";
import { flow } from "./harness.js";

flow("shows the launch settings of Claude Code and Codex CLI from the engine", async ({ page, resize, screenshot }) => {
  await page.getByRole("button", { name: /^Settings(?: · .+)?$/ }).click();
  await page.getByRole("button", { name: "AI CLIs" }).click();
  const rows = page.locator(".ai-clis-list .ai-cli-row");
  await rows.first().waitFor();
  expect(await rows.locator(".ai-cli-row-name").allInnerTexts()).toEqual(["Claude Code", "Codex CLI"]);

  const detail = page.locator(".ai-cli-detail");
  expect(await detail.getByRole("heading", { name: "Claude Code", level: 2 }).count()).toBe(1);
  const text = await detail.innerText();
  expect(text).toContain("Logged in");
  expect(text).toContain("2.1.331");
  expect(text).toContain("Runs steps: reads, edits, runs commands, web");
  expect(text).toContain("Your own setup");
  expect(text).not.toContain("--input-format");
  await detail.getByRole("button", { name: "Show the command" }).click();
  const shown = await detail.innerText();
  expect(shown).toContain("-p --input-format=stream-json --output-format=stream-json --verbose");
  expect(shown).toContain("--model={model}");
  expect(shown).toContain("--permission-mode=dontAsk");
  expect(shown).toContain("Step prompt: stdin");
  expect(shown).toContain("Agent role: argument --append-system-prompt={role}");
  expect(shown).not.toMatch(/skip-permissions|bypassPermissions/i);
  const names = await detail.locator(".ai-cli-env li").allInnerTexts();
  expect(names).toContain("PATH");
  expect(names.every((name) => /^[A-Z_]+$/.test(name))).toBe(true);
  await screenshot("11-ai-clis");

  await rows.filter({ hasText: "Codex" }).click();
  await detail.getByRole("heading", { name: "Codex CLI", level: 2 }).waitFor();
  const show = detail.getByRole("button", { name: "Show the command" });
  if ((await show.count()) > 0) await show.click();
  const codex = await detail.innerText();
  expect(codex).toContain("--no-daemon exec");
  expect(codex).toContain("--strict-config");
  expect(codex).toContain("Step prompt: stdin");
  expect(codex).not.toContain("Tokama cannot run this CLI yet.");
  expect(codex).not.toMatch(/dangerously|--trust|danger-full-access|--add-dir/);
  await screenshot("11-ai-clis-codex");
  // The macOS CI screen: narrower, and the three panes still fit.
  await rows.filter({ hasText: "Claude" }).click();
  await resize(1024, 642);
  await screenshot("11-ai-clis-1024");
  await resize(1200, 800);

  // The only control besides the filter is the switch for the CLI's own setup.
  expect(await page.locator(".ai-clis input:not([aria-label='Filter CLIs']), .ai-clis textarea, .ai-clis select").count()).toBe(0);
  expect(await page.locator(".ai-clis [role='switch']").count()).toBe(1);
  await page.getByRole("button", { name: "← Back" }).click();
  await page.locator(".settings").waitFor({ state: "detached" });
});
