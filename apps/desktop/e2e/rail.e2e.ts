// The icon rail's marks in the real app: a mark on Needs you, Settings and Attention means something
// needs you, never that something exists; an AI tool's ring is a meter with its own red marks. On the
// sample engine: Needs you has a count, Claude Code is near a limit (ring and a red "!"), six
// diagnostics entries wait with one crash report among them, and no AI CLI is broken. On the real
// engine with a fake `claude` on the PATH: Attention is in the rail only while an AI CLI is broken.
// Each flow reads the rail's names and badges, and saves a screenshot of the rail.
import { expect } from "vitest";
import type { Page } from "playwright-core";
import { fakeToolsEnv, setClaude } from "./fake-tools.js";
import { flow } from "./harness.js";

const rail = (page: Page) => page.locator("nav.rail");
/** The name and the badge of every button in the rail. */
const marks = (page: Page) =>
  rail(page)
    .locator("button")
    .evaluateAll((buttons) => buttons.map((button) => [button.getAttribute("aria-label"), button.querySelector(".badge")?.textContent ?? null] as const));

flow("marks only what needs you: a count on Needs you, a ! for a waiting crash report; a tool's ring has its own red mark", async ({ page, screenshot }) => {
  await expect.poll(async () => (await marks(page)).map(([name]) => name), { message: "the rail's names" }).toEqual([
    "Sidebar",
    "Board",
    expect.stringMatching(/^Needs you · \d+$/),
    "Insights",
    "Settings · Tokama stopped unexpectedly. Send the report?",
    expect.stringMatching(/^Claude Code · \d+% of the .* window used/),
    expect.stringMatching(/^Codex CLI · \d+% of the .* window used/),
    expect.stringMatching(/^Ollama · /),
    "About Tokama",
  ]);
  const all = await marks(page);
  // Needs you counts; Claude Code at 82% of a limit has the meter's red "!" on its ring; the gear says the crash report, not the six entries.
  expect(all.map(([, badge]) => badge)).toEqual([null, null, expect.stringMatching(/^[1-9]$|^9\+$/), null, "!", "!", null, null, null]);
  // Every mark is a number or one "!", and 11 px or more; on a tool's ring it is 14 px high, elsewhere 16.
  const sizes = await rail(page).locator(".badge").evaluateAll((badges) => badges.map((badge) => [Number.parseFloat(getComputedStyle(badge).fontSize), badge.getBoundingClientRect().height, badge.closest(".rail-tool") !== null] as const));
  for (const [font, height, onTool] of sizes) {
    expect(font).toBeGreaterThanOrEqual(11);
    expect(height).toBe(onTool ? 14 : 16);
  }
  // Names show in the shared tooltip, never as the system title.
  for (const name of [/^Needs you/, /^Settings/]) {
    const button = rail(page).getByRole("button", { name });
    expect(await button.getAttribute("title")).toBeNull();
    await button.hover();
    const tip = page.locator('[role="tooltip"].rail-tip');
    await tip.waitFor({ state: "visible" });
    expect(await tip.innerText()).toBe(await button.getAttribute("aria-label"));
    await page.mouse.move(700, 400);
    await tip.waitFor({ state: "detached" });
  }
  await rail(page).getByRole("button", { name: /^Settings/ }).hover();
  await page.locator('[role="tooltip"].rail-tip').waitFor({ state: "visible" });
  await screenshot("376-rail-sample", page.locator("body"));
  // Keyboard focus shows it too, and a click on the marked gear opens Diagnostics.
  await page.mouse.move(700, 400);
  await rail(page).getByRole("button", { name: /^Settings/ }).click();
  await page.getByRole("navigation", { name: "Settings" }).locator('[aria-current="page"]').waitFor();
  expect(await page.getByRole("navigation", { name: "Settings" }).locator('[aria-current="page"]').innerText()).toBe("Diagnostics");
});

flow("shows one icon per AI tool: a tooltip on hover and focus, a click to Insights, breathing while an agent runs and still under reduced motion", async ({ page, screenshot, resize }) => {
  const tools = rail(page).locator(".rail-tool");
  await expect.poll(() => tools.count(), { message: "one icon per sample tool" }).toBe(3);
  const tip = page.locator(".tool-tip");
  // Hover: that tool's tooltip, text only, with its name and a meter.
  await tools.first().hover();
  await tip.waitFor({ state: "visible" });
  expect(await tip.locator(".it-head").innerText()).toBe("Claude Code");
  await expect.poll(() => tip.locator('[role="meter"]').count(), { message: "a meter per window" }).toBeGreaterThan(0);
  // The sample's Claude Code had calls today: its own Today block, with item titles as text and a total.
  const today = tip.locator('[aria-label="Today"]');
  await expect.poll(() => today.locator(".it-title").count(), { message: "today's items of this tool" }).toBeGreaterThan(0);
  expect(await today.locator(".it-label").textContent()).toBe("Today");
  expect((await today.locator(".it-title").first().textContent())?.length).toBeGreaterThan(0);
  expect(await today.locator(".it-total").textContent()).toMatch(/ tokens · .* agent time$/);
  expect(await tip.locator("button, a, input").count()).toBe(0);
  expect(await tools.first().getAttribute("title")).toBeNull();
  expect((await tip.boundingBox())?.width).toBe(300);
  await screenshot("rail-tools-tip", page.locator("body"));
  await page.mouse.move(700, 400);
  await tip.waitFor({ state: "detached" });
  // Keyboard focus opens it too, and Escape closes it.
  await tools.nth(1).focus();
  await tip.waitFor({ state: "visible" });
  expect(await tip.locator(".it-head").innerText()).toBe("Codex CLI");
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "detached" });
  await tools.nth(1).blur();
  // The sample has running items on Claude Code: its icon breathes and a still dot sits on the ring; the ring never moves.
  const breathing = rail(page).locator('.rail-tool-mark[data-breathe="true"]');
  await expect.poll(() => breathing.count(), { message: "an icon that breathes" }).toBeGreaterThan(0);
  const worked = rail(page).locator(".rail-tool", { has: page.locator(".rail-tool-dot") });
  expect(await worked.count()).toBe(await breathing.count());
  const animation = (selector: string) => rail(page).locator(selector).first().evaluate((element) => getComputedStyle(element).animationName);
  expect(await animation('.rail-tool-mark[data-breathe="true"]')).toBe("tk-breathe");
  expect(await animation(".ring-meter")).toBe("none");
  await page.mouse.move(700, 400);
  await screenshot("rail-tools", rail(page));
  // Reduced motion keeps everything still, and the dot still says it works.
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await animation('.rail-tool-mark[data-breathe="true"]')).toBe("none");
  expect(await rail(page).locator(".rail-tool-dot").count()).toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // In the narrowest window the rail scrolls: every tool is reachable and none overlaps the next.
  await resize(720, 480);
  const boxes = await tools.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect()).map((box) => [box.top, box.bottom] as const));
  for (const [index, [top]] of boxes.entries()) if (index > 0) expect(top).toBeGreaterThanOrEqual(boxes[index - 1]![1]);
  await rail(page).getByRole("button", { name: "About Tokama" }).scrollIntoViewIfNeeded();
  const user = await rail(page).getByRole("button", { name: "About Tokama" }).boundingBox();
  expect((user?.y ?? 0) + (user?.height ?? 0)).toBeLessThanOrEqual(480);
  // The tallest tooltip (Claude Code, with agents running) still ends inside the short window.
  await tools.first().scrollIntoViewIfNeeded();
  await tools.first().hover();
  await tip.waitFor({ state: "visible" });
  expect(await tip.locator(".it-running").count()).toBe(1);
  const tipBox = await tip.boundingBox();
  expect((tipBox?.y ?? 0) + (tipBox?.height ?? 0)).toBeLessThanOrEqual(480);
  expect(tipBox?.y ?? -1).toBeGreaterThanOrEqual(0);
  // With the Today block the box still sits inside the 720 × 480 window on every side; its content may scroll.
  expect((tipBox?.x ?? -1) >= 0 && (tipBox?.x ?? 0) + (tipBox?.width ?? 0) <= 720).toBe(true);
  // A click opens Insights; the Insights icon, not the tool group, is the current page.
  await tools.first().click();
  await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();
  expect(await rail(page).getByRole("button", { name: "Insights" }).getAttribute("aria-current")).toBe("page");
  expect(await rail(page).locator(".rail-tools").getAttribute("aria-current")).toBeNull();
});

flow("has the Insights icon in the top group, and a click on a tool's ring opens Insights at that tool's list", async ({ page }) => {
  const insights = rail(page).getByRole("button", { name: "Insights" });
  await insights.waitFor();
  // The Insights icon is on the board, before Settings, and has no tooltip other than its name.
  const names = await rail(page).locator("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
  expect(names.indexOf("Insights")).toBeGreaterThan(names.findIndex((name) => name?.startsWith("Needs you")));
  expect(names.indexOf("Insights")).toBeLessThan(names.findIndex((name) => name?.startsWith("Settings")));
  expect(await insights.locator(".badge").count()).toBe(0);
  const codex = rail(page).locator(".rail-tool").nth(1);
  await codex.click();
  await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();
  // The list's heading has the focus and shows in the view.
  const heading = page.getByRole("heading", { name: "Codex CLI", level: 3 });
  await expect.poll(() => heading.evaluate((element) => element === document.activeElement), { message: "the Codex CLI heading has the focus" }).toBe(true);
  await expect.poll(() => heading.evaluate((element) => element.closest(".ins-list-head")?.hasAttribute("data-landed")), { message: "the heading line is raised" }).toBe(true);
  await expect.poll(async () => {
    const box = await heading.boundingBox();
    return box !== null && box.y >= 0 && box.y < 400;
  }, { message: "the heading is near the top of the view" }).toBe(true);
  // After 2 s the raised ground is gone.
  await expect.poll(() => heading.evaluate((element) => element.closest(".ins-list-head")?.hasAttribute("data-landed")), { message: "the raised ground goes", timeout: 5000 }).toBe(false);
  // The Insights icon opens the page as it was left, without landing again.
  await rail(page).getByRole("button", { name: "Board" }).click();
  await insights.click();
  await page.locator(".main-header h1", { hasText: "Insights" }).waitFor();
  expect(await heading.evaluate((element) => element.closest(".ins-list-head")?.hasAttribute("data-landed"))).toBe(false);
});

flow("keeps a tool's tooltip open while the pointer moves from its icon into it, and closes it when the pointer is away", async ({ page }) => {
  const tool = rail(page).locator(".rail-tool").first();
  const tip = page.locator(".tool-tip");
  await tool.hover();
  await tip.waitFor({ state: "visible" });
  const box = await tip.boundingBox();
  if (box === null) throw new Error("the tooltip has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + 20, { steps: 8 });
  await page.waitForTimeout(400);
  expect(await tip.isVisible()).toBe(true);
  await page.mouse.move(700, 600);
  await tip.waitFor({ state: "detached" });
});

flow(
  "has the Attention icon in the rail only while an AI CLI is broken, with the cause in its name and no count",
  async ({ page, tmp, screenshot }) => {
    // Claude Code is not on the PATH: the icon names it.
    const attention = rail(page).getByRole("button", { name: /^Attention/ });
    await expect.poll(() => attention.getAttribute("aria-label"), { message: "Attention names the cause", timeout: 30_000 }).toMatch(/^Attention · (Claude Code was not found|\d+ things to fix)$/);
    expect(await attention.locator(".badge").count()).toBe(0);
    expect(await attention.getAttribute("title")).toBeNull();
    await screenshot("376-rail-attention", page.locator("body"));
    // The popup lists it; once Claude Code works, opening it checks again and the icon is gone with the popup.
    setClaude(tmp, "ready");
    await attention.click();
    await page.locator(".attention-popup").waitFor();
    await expect.poll(() => rail(page).getByRole("button", { name: /^Attention/ }).count(), { message: "the icon goes with the last issue", timeout: 30_000 }).toBe(0);
    expect(await page.locator(".attention-popup").count()).toBe(0);
  },
  "real",
  undefined,
  { env: fakeToolsEnv },
);
