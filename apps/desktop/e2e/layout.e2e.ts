// The resizable sidebar and drawer, and the remembered window and layout, in the real app. The
// layout lives in `~/.tokama/desktop.json` (HOME is a folder of the test), so a restart of the app
// on the same home must bring back the same widths, view and window.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { drawer, flow, openRow, segment } from "./harness.js";

const DONE = "Slow query on order_items";

const edge = (page: Page, name: "sidebar" | "drawer") => page.getByRole("separator", { name: `Resize ${name}` });
const widthOf = (page: Page, selector: string) => page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().width));
const saved = (home: string) => JSON.parse(readFileSync(join(home, ".tokama", "desktop.json"), "utf8")) as Record<string, unknown>;

flow("resizing the sidebar and the drawer, a restart finds the same widths and view", async (session) => {
  const { page, home, screenshot, resize } = session;
  // Both panels at their new widths need a window this wide.
  await resize(1200, 900);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, DONE);
  await drawer(page).getByRole("heading", { name: DONE }).waitFor();

  // Keyboard: the sidebar's edge moves by 16 px, the drawer's the other way round.
  await edge(page, "sidebar").focus();
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowLeft");
  expect(await widthOf(page, ".panel")).toBe(264 - 32);
  await edge(page, "drawer").focus();
  await page.keyboard.press("ArrowLeft");
  expect(await widthOf(page, ".drawer")).toBe(420 + 16);

  // Pointer: drag the drawer's edge 40 px to the left.
  const box = await edge(page, "drawer").boundingBox();
  if (box === null) throw new Error("the drawer edge has no box");
  await page.mouse.move(box.x, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y + 200, { steps: 4 });
  await screenshot("10-resize-dragging");
  await page.mouse.up();
  expect(await widthOf(page, ".drawer")).toBe(420 + 16 + 40);

  // Collapse a section; the file is written soon after.
  await page.getByRole("button", { name: "Collapse repos" }).click();
  await expect.poll(() => (saved(home)["drawer"] as { width: number }).width, { message: "desktop.json has the drawer width" }).toBe(476);
  await expect.poll(() => saved(home)["collapsedSections"]).toEqual(["repos"]);
  expect(statSync(join(home, ".tokama", "desktop.json")).mode & 0o777).toBe(0o600);
  expect(saved(home)["sidebar"]).toEqual({ width: 232, collapsed: false });
  expect(saved(home)["lastFilter"]).toEqual({ status: "done", range: "30d" });

  const next = await session.restart();
  await next.page.locator(".panel").waitFor();
  // A restored window never exceeds the display's work area (1024 px wide on the macOS runner), and there
  // the drawer gives way to the main area. Back at the old width, the remembered widths must show again.
  await next.resize(1200, 900);
  expect(await widthOf(next.page, ".panel")).toBe(232);
  expect(await next.page.getByRole("button", { name: "Expand repos" }).count()).toBe(1);
  expect(await next.page.locator(".range").inputValue()).toBe("30d");
  await openRow(next.page, DONE);
  await drawer(next.page).getByRole("heading", { name: DONE }).waitFor();
  expect(await widthOf(next.page, ".drawer")).toBe(476);
  expect(await edge(next.page, "drawer").getAttribute("aria-valuenow")).toBe("476");

  // A double-click on an edge resets that panel, and the reset is remembered.
  const sidebarEdge = await edge(next.page, "sidebar").boundingBox();
  if (sidebarEdge === null) throw new Error("the sidebar edge has no box");
  await next.page.mouse.dblclick(sidebarEdge.x, sidebarEdge.y + 200);
  expect(await widthOf(next.page, ".panel")).toBe(264);
  await expect.poll(() => (saved(home)["sidebar"] as { width: number }).width).toBe(264);
});

flow("the window comes back where it was, and a broken file gives the defaults", async (session) => {
  const { app, home } = session;
  // A restored window is cut to the display's work area, so the test window must fit in the smallest
  // one CI has: 1024 x 674 from y 31 on the macOS runner.
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  await app.evaluate(({ BrowserWindow }, at) => {
    const [window] = BrowserWindow.getAllWindows();
    window?.setBounds({ x: at.x + 10, y: at.y + 10, width: 1000, height: 600 });
  }, area);
  await expect.poll(() => (saved(home)["window"] as { bounds?: { width: number } }).bounds?.width).toBe(1000);

  const next = await session.restart();
  const bounds = await next.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds());
  expect([bounds?.width, bounds?.height]).toEqual([1000, 600]);

  // The file is damaged while the app is closed; the next start must not fail on it.
  const again = await next.restart(() => writeFileSync(join(home, ".tokama", "desktop.json"), "{ not json"));
  expect(await widthOf(again.page, ".panel")).toBe(264);
  const size = await again.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds());
  // The default size, cut to the work area like any other. macOS makes a window exactly as tall as the
  // work area one pixel taller (675 for 674 on the runner), so the height may be off by one.
  expect(size?.width).toBe(Math.min(1200, area.width));
  expect(Math.abs((size?.height ?? 0) - Math.min(800, area.height))).toBeLessThanOrEqual(1);
});

flow("a narrow window makes the drawer give way and then float over the main area", async ({ page, resize, screenshot }) => {
  await resize(1500, 900);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, DONE);
  await drawer(page).getByRole("heading", { name: DONE }).waitFor();

  // The edge shows its line and grip when the pointer is over it.
  const box = await edge(page, "sidebar").boundingBox();
  if (box === null) throw new Error("the sidebar edge has no box");
  await page.mouse.move(box.x, box.y + 300);
  await expect.poll(() => page.locator(".resize-edge-sidebar .resize-line").evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await screenshot("11-resize-hover");

  await resize(1100, 900);
  await expect.poll(() => widthOf(page, ".drawer")).toBe(356);
  expect(await widthOf(page, ".panel")).toBe(264);

  await resize(760, 700);
  await expect.poll(() => page.locator(".shell").getAttribute("data-drawer-floating")).toBe("true");
  expect(await page.locator("main").evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeGreaterThanOrEqual(420);
  expect(await drawer(page).evaluate((el) => getComputedStyle(el).position)).toBe("absolute");
  await screenshot("12-resize-floating");
  // Esc closes the floating drawer.
  await drawer(page).focus();
  await page.keyboard.press("Escape");
  await drawer(page).waitFor({ state: "detached" });

  await resize(1500, 900);
  await openRow(page, DONE);
  await expect.poll(() => widthOf(page, ".drawer")).toBe(420);
});

flow("the drawer's content has the same gap to its right edge as to its left, at the default and the widest drawer", async ({ page, resize, screenshot }) => {
  await resize(1200, 600);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, "Fix the null check in cart totals");
  await drawer(page).getByRole("heading", { name: "Fix the null check in cart totals" }).waitFor();
  await drawer(page).locator(".finish").waitFor();
  // A done item opens on Output; the Steps tab has the step lines this test measures.
  await drawer(page).getByRole("tab", { name: "Steps" }).click();

  // A short window: the drawer scrolls, so a classic scroll bar (always shown on Linux, and with a mouse on macOS) takes room.
  const scrolls = () => page.locator(".drawer").evaluate((panel) => panel.scrollHeight > panel.clientHeight);

  const gaps = () =>
    page.locator(".drawer").evaluate((panel) => {
      const box = panel.getBoundingClientRect();
      // From the panel's inner left edge to the window's right edge: a scrollbar is part of the gap.
      const left = box.left + panel.clientLeft;
      const right = window.innerWidth;
      return [".drawer-header", '[role="tablist"]', ".step", ".finish"].map((selector) => {
        const el = panel.querySelector(selector);
        if (el === null) throw new Error(`${selector} is not in the drawer`);
        const at = el.getBoundingClientRect();
        return { selector, left: Math.round((at.left - left) * 10) / 10, right: Math.round((right - at.right) * 10) / 10 };
      });
    });
  for (const [name, key] of [["default", undefined], ["widest", "End"]] as const) {
    if (key !== undefined) {
      await edge(page, "drawer").focus();
      await page.keyboard.press(key);
    }
    expect(await scrolls(), `${name}: the drawer scrolls`).toBe(true);
    await screenshot(`drawer-padding-${name}`);
    for (const gap of await gaps()) expect(Math.abs(gap.right - gap.left), `${name}: ${gap.selector} left ${gap.left}, right ${gap.right}`).toBeLessThanOrEqual(2);
  }
});

/** A running item of the sample whose agent works. */
const RUNNING = "Paginate the orders list";

/** The boxes of one list row's parts, in page pixels. */
const geometry = (wrap: import("playwright-core").Locator) =>
  wrap.evaluate((el) => {
    const box = (selector: string) => {
      const found = el.querySelector(selector)?.getBoundingClientRect();
      return found === undefined ? undefined : { top: found.top, right: found.right, left: found.left, bottom: found.bottom };
    };
    return { title: box(".pl-title"), time: box(".pl-time"), badge: box(".ag-badge"), name: el.querySelector(".pl-title")?.textContent ?? "" };
  });

flow("a list row's time sits on its title line and the agent badge on the title's left, in the wide and the narrow list", async ({ page, resize, screenshot }) => {
  await resize(1200, 900);
  const wraps = page.locator(".pl-row-wrap", { has: page.locator(".pl-title") });
  await wraps.first().waitFor();
  // Wide: the columns. Narrow: the open drawer squeezes the list into the stacked layout.
  for (const narrow of [false, true]) {
    if (narrow) {
      await openRow(page, RUNNING);
      await drawer(page).getByRole("heading", { name: RUNNING }).waitFor();
      await page.mouse.move(600, 400);
    }
    await screenshot(narrow ? "rows-narrow" : "rows-wide");
    const all = await Promise.all((await wraps.all()).map(geometry));
    expect(all.filter((g) => g.badge !== undefined).length, `rows with a working agent (${narrow ? "narrow" : "wide"})`).toBeGreaterThan(0);
    for (const g of all) {
      if (g.title === undefined || g.time === undefined) throw new Error("a row lacks a title or a time");
      expect(Math.abs(g.time.top - g.title.top), `time top vs title top (${g.name})`).toBeLessThanOrEqual(2);
      // The badge sits in the mark's cell, left of the title and on its line, in the columns and stacked.
      if (g.badge !== undefined) {
        expect(g.badge.right, `badge right of the title's left edge (${g.name})`).toBeLessThanOrEqual(g.title.left + 1);
        expect(Math.abs(g.badge.top - g.title.top), `badge top vs title top (${g.name})`).toBeLessThanOrEqual(4);
      }
    }
    // The longest time a row can show, put into the first row, and the list must not scroll sideways.
    const overflow = await page.locator(".pl-time").first().evaluate((el) => {
      const kept = el.textContent;
      el.textContent = "24 Sept · 10 h 05 m";
      const clippedTimes = [...document.querySelectorAll(".pl-time")].filter((time) => time.scrollWidth > time.clientWidth).length;
      el.textContent = kept;
      const scrollers = [...document.querySelectorAll(".pl-row-wrap")].map((wrap) => wrap.scrollWidth - wrap.clientWidth);
      return { clippedTimes, rowOverflow: Math.max(0, ...scrollers) };
    });
    expect(overflow, `clipped times and row overflow (${narrow ? "narrow" : "wide"})`).toEqual({ clippedTimes: 0, rowOverflow: 0 });
  }
});
