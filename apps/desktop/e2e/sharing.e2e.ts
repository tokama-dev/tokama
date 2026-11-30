// The sharing question in the real app on the sample engine (a real diagnostics store), with the
// answer left open by the harness. The receiver is a local test server that a development build may
// be pointed at (TOKAMA_TELEMETRY_URL); a packaged app never reads the variable. Screenshots go to
// `<outDir>/screenshots` for the FirstRun board frames 8 to 11.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import type { SharingAnswerResult, SharingSendResult, TokamaBridge } from "../src/shared/bridge.js";
import { flow, type Session } from "./harness.js";

interface Received {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let received: Received[] = [];
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = gunzipSync(Buffer.concat(chunks)).toString("utf8");
    received.push({ path: request.url ?? "", headers: request.headers, body });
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
  received = [];
});

const ASK = { sharing: "ask" } as const;
const TITLE = "Share usage and diagnostics with Tokama?";
const question = (page: Page) => page.getByRole("dialog", { name: TITLE });
const line = (page: Page) => page.locator(".sharing-line");

/** The diagnostics settings file the engine keeps, read as the app left it. */
const settingsOf = (session: Session) =>
  JSON.parse(readFileSync(join(session.tmp, "e", "sample", "diagnostics", "settings.json"), "utf8")) as { sharing: { answer: string | null; asked: number; listVersion: number | null }; supportId: string | null; pendingForget: unknown[] };

type Window = { tokama: TokamaBridge };
const sendNow = (page: Page): Promise<SharingSendResult> => page.evaluate(() => (globalThis as unknown as Window).tokama.sendSharingNow());
const turnOffAndDelete = (page: Page): Promise<SharingAnswerResult> => page.evaluate(() => (globalThis as unknown as Window).tokama.setSharing("dont_share", { forget: true }));
const reportError = (page: Page): Promise<void> =>
  page.evaluate(() => (globalThis as unknown as Window).tokama.reportError({ message: "private words", stack: "TypeError: private words\n    at run (/Users/someone/project/file.ts:1:1)" }));
/** How many entries wait that no send has taken. */
const waiting = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const reply = await (globalThis as unknown as Window).tokama.query({ type: "diagnostics_list", unsent: true });
    return reply.ok ? reply.data.entries.length : -1;
  });

flow(
  "asks once over Get started, with no button focused, and Esc means Don't share",
  async (session) => {
    const { page, screenshot } = session;
    await question(page).waitFor();
    expect(await page.getByRole("heading", { name: TITLE }).count()).toBe(1);
    // The focus starts on the title, not on a button.
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("H2");
    const buttons = question(page).locator(".dlg-foot .btn");
    expect(await buttons.allInnerTexts()).toEqual(["Don’t share", "Share"]);
    const [first, second] = await Promise.all([buttons.nth(0).boundingBox(), buttons.nth(1).boundingBox()]);
    expect(first?.width).toBe(second?.width);
    expect(first?.height).toBe(second?.height);
    expect(await buttons.nth(0).evaluate((node) => node.className)).toBe(await buttons.nth(1).evaluate((node) => node.className));
    // Nothing leaves before the answer, and the question counts as asked.
    expect(settingsOf(session).sharing).toMatchObject({ answer: null, asked: 1 });
    await screenshot("sharing-8-first-start");

    // A click outside does nothing.
    await page.mouse.click(4, 4);
    expect(await question(page).count()).toBe(1);
    expect(settingsOf(session).sharing.answer).toBeNull();

    await page.keyboard.press("Escape");
    await question(page).waitFor({ state: "detached" });
    await line(page).filter({ hasText: "Nothing is shared. You can turn it on in Settings › Privacy." }).waitFor();
    await screenshot("sharing-10-after-dont-share");
    expect(settingsOf(session).sharing).toMatchObject({ answer: "dont_share", asked: 0 });
    expect(settingsOf(session).supportId).toBeNull();
    // The line goes by itself.
    await line(page).waitFor({ state: "detached", timeout: 15_000 });
    expect(received).toEqual([]);
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "after the update that adds sharing, the same question carries the line on what changes",
  async ({ page, screenshot }) => {
    await question(page).waitFor();
    await question(page).getByText("Until now nothing was sent unless you pressed Send. That stays so unless you choose Share.").waitFor();
    await screenshot("sharing-9-after-update");
  },
  "sample",
  (home) => {
    // A returning user: the first setup is done.
    const folder = join(home, ".tokama");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "desktop.json"), JSON.stringify({ getStarted: { done: true, lineClosed: true } }));
  },
  ASK,
);

flow(
  "keeps the buttons side by side and puts the link on its own line in a narrow window",
  async ({ page, screenshot }) => {
    await question(page).waitFor();
    // The window never gets as narrow as 400 px (its minimum is 720): the dialog is made as wide as it would be there, 32 px less than the window.
    await question(page).evaluate((node) => (node.style.maxWidth = "366px"));
    const dialog = question(page);
    const link = dialog.getByRole("link", { name: /Privacy notice/ });
    const mailLink = dialog.getByRole("link", { name: /hello@tokama\.dev/ });
    const buttons = dialog.locator(".dlg-foot .btn");
    const [box, linkBox, mailBox, a, b] = await Promise.all([dialog.boundingBox(), link.boundingBox(), mailLink.boundingBox(), buttons.nth(0).boundingBox(), buttons.nth(1).boundingBox()]);
    expect(box?.width ?? 0).toBeLessThanOrEqual(368);
    expect(a?.y).toBe(b?.y);
    expect(linkBox?.y ?? 0, "link above the buttons").toBeLessThan((a?.y ?? 0) - 10);
    // Nothing is cut: no horizontal overflow, and every part inside the dialog.
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    for (const part of [linkBox, mailBox, a, b]) {
      expect(part?.x ?? -1).toBeGreaterThanOrEqual(box?.x ?? 0);
      expect((part?.x ?? 0) + (part?.width ?? 0)).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0));
    }
    await screenshot("sharing-11-narrow");
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "Share makes a support id, sends only what came after the answer, and Turn off and delete asks the receiver to forget the id",
  async (session) => {
    const { page, screenshot } = session;
    await question(page).waitFor();
    await question(page).getByRole("button", { name: "Share", exact: true }).click();
    await question(page).waitFor({ state: "detached" });
    await line(page).filter({ hasText: "Sharing is on. You can turn it off in Settings › Privacy." }).waitFor();
    await screenshot("sharing-10-after-share");
    const { supportId, sharing } = settingsOf(session);
    expect(supportId).toMatch(/^support_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sharing).toMatchObject({ answer: "share", listVersion: 1, asked: 0 });

    // Nothing waits that came after the answer: the sample entries are older.
    expect(await waiting(page)).toBe(0);
    expect(await sendNow(page)).toEqual({ ok: true, sent: 0, dropped: 0 });
    expect(received).toEqual([]);

    // An error the window did not catch is recorded now, after the answer, and goes in the next batch.
    await reportError(page);
    await expect.poll(() => waiting(page)).toBe(1);
    expect(await sendNow(page)).toEqual({ ok: true, sent: 1, dropped: 0 });
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.path).toBe("/v2/events");
    expect(request?.headers["content-encoding"]).toBe("gzip");
    expect(request?.headers["cookie"]).toBeUndefined();
    const batch = JSON.parse(request?.body ?? "") as { mode: string; supportId: string; consentVersion: number; events: { type: string; name?: string }[] };
    expect(batch).toMatchObject({ mode: "shared", supportId, consentVersion: 1 });
    expect(batch.events).toHaveLength(1);
    expect(batch.events[0]).toMatchObject({ type: "error", name: "TypeError" });
    // No private word, no path, no install id.
    expect(request?.body).not.toContain("private words");
    expect(request?.body).not.toContain("/Users/someone");
    expect(request?.body).not.toContain("install_");
    // Marked sent: nothing is left to send.
    expect(await waiting(page)).toBe(0);
    expect(await sendNow(page)).toEqual({ ok: true, sent: 0, dropped: 0 });
    expect(received).toHaveLength(1);

    // Turn off and delete what was sent.
    expect(await turnOffAndDelete(page)).toEqual({ ok: true, forget: "done" });
    expect(received).toHaveLength(2);
    expect(received[1]?.path).toBe("/v2/forget");
    expect(JSON.parse(received[1]?.body ?? "")).toEqual({ supportId });
    expect(settingsOf(session)).toMatchObject({ supportId: null, pendingForget: [], sharing: { answer: "dont_share" } });
    // Send now is for users who share.
    expect(await sendNow(page)).toEqual({ ok: false, reason: "sharing_off" });
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "a start with the question open and no answer asks once more at the next start, and never after that",
  async (session) => {
    await question(session.page).waitFor();
    const second = await session.restart();
    await question(second.page).waitFor();
    expect(settingsOf(second).sharing).toMatchObject({ answer: null, asked: 2 });
    const third = await second.restart();
    await third.page.locator(".rail").waitFor();
    await new Promise((done) => setTimeout(done, 1500));
    expect(await question(third.page).count()).toBe(0);
    expect(settingsOf(third).sharing).toMatchObject({ answer: null, asked: 2 });
    expect(received).toEqual([]);
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "is not asked with TOKAMA_TELEMETRY=0",
  async ({ page }) => {
    await page.locator(".rail").waitFor();
    await new Promise((done) => setTimeout(done, 1500));
    expect(await question(page).count()).toBe(0);
    expect(received).toEqual([]);
  },
  "sample",
  undefined,
  { ...ASK, env: { TOKAMA_TELEMETRY: "0" } },
);
