// Settings > Privacy in the real app on the sample engine (a real diagnostics store). The receiver is
// a local test server that a development build may be pointed at (TOKAMA_TELEMETRY_URL); a packaged
// app never reads the variable. The window is sized to 1440 (four columns), 900 and 760 (one column
// under 820 px of page width). Screenshots go to `<outDir>/screenshots` for the PrivacySettings
// board frames P1, P6, P8, P9, P10, P11 and P12.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { flow, type Session } from "./harness.js";

let posts: { path: string; body: string }[] = [];
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = gunzipSync(Buffer.concat(chunks)).toString("utf8");
    posts.push({ path: request.url ?? "", body });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(request.url === "/v2/forget" ? '{"ok":true}' : `{"id":"rep_e2e","accepted":${(JSON.parse(body) as { events: unknown[] }).events.length},"dropped":0}`);
  });
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env["TOKAMA_TELEMETRY_URL"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  delete process.env["TOKAMA_TELEMETRY_URL"];
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});
beforeEach(() => {
  posts = [];
});

/** The diagnostics settings file the engine keeps, read as the app left it. */
const settingsOf = (session: Session) =>
  JSON.parse(readFileSync(join(session.tmp, "e", "sample", "diagnostics", "settings.json"), "utf8")) as { sharing: { answer: string | null }; supportId: string | null; pendingForget: unknown[] };

async function openPrivacy(page: Page): Promise<void> {
  await page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Settings/ }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Privacy" }).click();
  await page.getByRole("heading", { name: "Privacy", level: 1 }).waitFor();
}

const GROUPS = ["Sent to Tokama's servers", "Sent to the AI tool you set up", "Sent to your git host", "Reached by commands that run during your work", "Never sent to Tokama"];
const switchOf = (page: Page) => page.getByRole("switch", { name: "Share usage and diagnostics" });
const idCode = (page: Page) => page.locator(".pv-id-code");
const columns = (page: Page) => page.locator(".pv-row").first().evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
/** Nothing sticks out of the page sideways. */
const noSideScroll = (page: Page) => page.locator(".pv").evaluate((node) => node.scrollWidth <= node.clientWidth);

flow("lists the groups in order, sends nothing when it opens, and fits at 1440, 900 and 760 px", async ({ page, resize, screenshot }) => {
  await resize(1440, 900);
  await openPrivacy(page);
  expect(await page.locator(".pv-group-title").allInnerTexts()).toEqual(GROUPS);
  // The user did not share: no id, nothing posted, and the page said so.
  await page.getByText("There is no support id while sharing is off.").waitFor();
  expect(await switchOf(page).getAttribute("aria-checked")).toBe("false");
  expect(await columns(page)).toBe(4);
  expect(await noSideScroll(page)).toBe(true);
  await screenshot("privacy-p8-off");
  // The Settings nav lists the page on every Settings page, with the Shield.
  const nav = page.getByRole("navigation", { name: "Settings" });
  for (const name of ["Notifications", "Diagnostics", "Repos", "Templates", "Agents", "AI CLIs"]) {
    await nav.getByRole("button", { name }).click();
    expect(await nav.getByRole("button", { name: "Privacy" }).locator("svg.lucide-shield").count(), `Privacy entry on ${name}`).toBe(1);
  }
  await nav.getByRole("button", { name: "Privacy" }).click();

  for (const width of [900, 760]) {
    await resize(width, 900);
    await page.locator(".pv-row").first().waitFor();
    expect(await columns(page), `columns at ${width}`).toBe(1);
    expect(await noSideScroll(page), `no sideways scroll at ${width}`).toBe(true);
    await screenshot(`privacy-narrow-${width}`);
  }
  await resize(1440, 900);
  // Opening the page, and resizing it, sent nothing.
  expect(posts).toEqual([]);
});

flow("turns sharing on, shows the id, resets it, and turns off with and without deleting", async (session) => {
  const { page, resize, screenshot } = session;
  await resize(1440, 900);
  await openPrivacy(page);

  // On: at once, with no dialog, a new id in full.
  await switchOf(page).click();
  await idCode(page).waitFor();
  const first = settingsOf(session).supportId;
  expect(first).toMatch(/^support_[0-9a-f-]{36}$/);
  expect(await idCode(page).innerText()).toBe(first);
  expect(await page.getByText(/On since \d{1,2} [A-Z][a-z]{2} \d{4}/).count()).toBe(1);
  await screenshot("privacy-p1-on");

  await page.getByRole("button", { name: "The full list" }).click();
  await page.getByText("Sent while sharing is on").waitFor();
  await screenshot("privacy-p9-full-list");
  await page.getByRole("button", { name: "Hide the full list" }).click();

  // Reset: Cancel changes nothing; Reset id gives a new id.
  await page.getByRole("button", { name: "Reset id…" }).click();
  const reset = page.getByRole("dialog", { name: "Reset the support id?" });
  await reset.waitFor();
  await screenshot("privacy-p11-reset");
  await reset.getByRole("button", { name: "Cancel" }).click();
  expect(settingsOf(session).supportId).toBe(first);
  await page.getByRole("button", { name: "Reset id…" }).click();
  await reset.getByRole("button", { name: "Reset id", exact: true }).click();
  await expect.poll(() => settingsOf(session).supportId).not.toBe(first);
  await expect.poll(async () => idCode(page).innerText()).toBe(settingsOf(session).supportId);

  // Off: the question is asked, Cancel changes nothing.
  await switchOf(page).click();
  const off = page.getByRole("dialog", { name: "Turn sharing off?" });
  await off.waitFor();
  await screenshot("privacy-p10-turn-off");
  const buttons = off.locator(".dlg-foot .btn");
  expect(await buttons.allInnerTexts()).toEqual(["Cancel", "Turn off", "Turn off and delete what was sent"]);
  await off.getByRole("button", { name: "Cancel" }).click();
  expect(settingsOf(session).sharing.answer).toBe("share");

  // Turn off and delete: the receiver is asked to forget the id, and the row says it is deleted.
  const sharedId = settingsOf(session).supportId;
  await switchOf(page).click();
  await off.getByRole("button", { name: "Turn off and delete what was sent" }).click();
  await page.getByText("Off · what was sent is deleted").waitFor();
  expect(settingsOf(session)).toMatchObject({ sharing: { answer: "dont_share" }, supportId: null, pendingForget: [] });
  expect(posts.filter((post) => post.path === "/v2/forget").map((post) => JSON.parse(post.body))).toEqual([{ supportId: sharedId }]);
  expect(await page.locator(".pv-id-none").innerText()).toBe("None");
  await screenshot("privacy-p12-deleted");

  // On again: a new id. Turn off without deleting: nothing is forgotten.
  await switchOf(page).click();
  await idCode(page).waitFor();
  expect(settingsOf(session).supportId).not.toBe(sharedId);
  await switchOf(page).click();
  await off.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect.poll(() => settingsOf(session).supportId).toBeNull();
  expect(posts.filter((post) => post.path === "/v2/forget")).toHaveLength(1);
});
