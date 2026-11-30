// Settings > Diagnostics in the real app on the sample engine, which keeps sample entries of every
// type. Send all goes to a local test server that this file runs (a development build may point
// the app at a loopback server; a packaged app never reads the variable). The save dialog is
// replaced in the main process. The crash prompt is reached by killing the sample engine.
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import type { TokamaBridge } from "../src/shared/bridge.js";
import { flow, type Session } from "./harness.js";

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let status = 201;
let received: Received[] = [];
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = gunzipSync(Buffer.concat(chunks)).toString("utf8");
    received.push({ headers: request.headers, body });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(status < 300 ? `{"id":"rep_e2e","accepted":${(JSON.parse(body) as { events: unknown[] }).events.length},"dropped":0}` : '{"error":"daily budget used up"}');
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
  status = 201;
  received = [];
});

const SAMPLE_COUNT = 10;
const settingsButton = (page: Page) => page.getByRole("navigation", { name: "App" }).getByRole("button", { name: /^Settings/ });

async function openDiagnostics(page: Page): Promise<void> {
  await settingsButton(page).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Diagnostics" }).click();
  await page.locator(".dg-entry").first().waitFor();
}

const rows = (page: Page) => page.locator(".dg-entry").allInnerTexts();
const statusLine = (page: Page) => page.locator(".dg-status").innerText();

flow("reads an entry, marks Settings for the waiting crash report only, and clears them all", async ({ page, resize, screenshot }) => {
  // Ten entries wait, and one is a crash report: the gear says that one, never the count.
  await expect.poll(() => settingsButton(page).getAttribute("aria-label")).toBe("Settings · Tokama stopped unexpectedly. Send the report?");
  expect(await settingsButton(page).locator(".badge").allInnerTexts()).toEqual(["!"]);
  await screenshot("14-diagnostics-rail-mark", page.locator("nav.rail"));
  // With the mark, a click opens Settings on Diagnostics.
  await settingsButton(page).click();
  await page.locator(".dg-entry").first().waitFor();
  await page.locator(".settings-back").click();
  await openDiagnostics(page);
  expect(await rows(page)).toHaveLength(SAMPLE_COUNT);
  await page.locator(".dg-entry").filter({ hasText: "TypeError" }).click();
  const text = await page.locator(".dg-text").innerText();
  expect(JSON.parse(text)).toMatchObject({ schemaVersion: 2, type: "error", name: "TypeError", source: "engine", where: "request" });
  // Frames outside Tokama's own code and Node are dropped before the entry was written; a Node frame stays.
  expect(text).toContain("node:internal/process/task_queues");
  expect(text).not.toContain("/opt/tokama");
  await page.getByRole("button", { name: `Send all (${SAMPLE_COUNT})` }).waitFor();
  // Sharing is off (D2): the line says so, the Sent column is empty, Send all is the filled button, and the switch shows.
  expect(await page.locator(".dg-line").innerText()).toContain("Sharing is off. Nothing is sent until you press Send all.");
  expect(await page.locator(".dg-sent").allInnerTexts()).toEqual(Array(SAMPLE_COUNT).fill(""));
  expect(await page.getByRole("button", { name: /^Send all/ }).evaluate((node) => node.className)).toContain("btn-primary");
  expect(await page.getByRole("switch", { name: "Collect diagnostics" }).count()).toBe(1);
  await screenshot("14-diagnostics");
  for (const width of [900, 760]) {
    await resize(width, 800);
    expect(await page.locator(".dg").evaluate((node) => node.scrollWidth <= node.clientWidth), `no sideways scroll at ${width}`).toBe(true);
    await screenshot(`14-diagnostics-off-${width}`);
  }
  await resize(1200, 800);

  await page.getByRole("button", { name: "Clear all" }).click();
  await page.getByRole("heading", { name: "Nothing waiting" }).waitFor();
  expect(await page.getByRole("button", { name: /^Send all/ }).count()).toBe(0);
  expect(await page.getByRole("switch", { name: "Collect diagnostics" }).getAttribute("aria-checked")).toBe("true");
  await screenshot("14-diagnostics-empty");
  await page.locator(".settings-back").click();
  await expect.poll(() => settingsButton(page).getAttribute("aria-label")).toBe("Settings");
  expect(received).toEqual([]);
});

flow("sends every entry in one gzipped request and removes them after the receiver stored them", async ({ page, screenshot }) => {
  await openDiagnostics(page);
  // A filter changes only the view.
  await page.getByRole("radio", { name: /^Usage/ }).click();
  // Usage: the start of Tokama and the two daily summaries. The agent calls and the item outcome are Agent runs.
  expect(await rows(page)).toHaveLength(3);
  await page.getByRole("radio", { name: /^Agent run/ }).click();
  expect(await rows(page)).toHaveLength(3);
  await page.locator(".dg-entry").first().click();
  expect(JSON.parse(await page.locator(".dg-text").innerText())).toMatchObject({ type: expect.stringMatching(/^(agent_call|item_outcome)$/) });
  await page.getByRole("button", { name: `Send all (${SAMPLE_COUNT})` }).click();
  await page.getByText(`Sent ${SAMPLE_COUNT} entries. They were removed from this computer.`).waitFor();
  expect(await statusLine(page)).toContain("✓");
  // Sharing is off: the result ends with the report id to give us, and a Copy button.
  expect(await page.locator(".dg-report").innerText()).toBe("rep_e2e");
  await page.locator(".dg-status").getByRole("button", { name: "Copy report id" }).waitFor();
  expect(await page.locator(".dg-status").innerText()).toContain("Send this id to hello@tokama.dev ↗ when you report a problem. Do not post it in a public issue.");
  expect(await page.locator(".dg-status a[href='mailto:hello@tokama.dev']").count()).toBe(1);
  await page.getByRole("heading", { name: "Nothing waiting" }).waitFor();
  await screenshot("14-diagnostics-sent");

  expect(received).toHaveLength(1);
  const [request] = received;
  expect(request?.headers["content-type"]).toBe("application/json");
  expect(request?.headers["content-encoding"]).toBe("gzip");
  expect(request?.headers["cookie"]).toBeUndefined();
  expect(request?.headers["authorization"]).toBeUndefined();
  // A manual batch: the entries with the machine facts once, and no id of the user's.
  const body = JSON.parse(request?.body ?? "") as { mode: string; events: { type: string }[] };
  expect(Object.keys(body)).toEqual(["schemaVersion", "batchId", "sentAt", "mode", "machine", "clis", "events"]);
  expect(body.mode).toBe("manual");
  expect(request?.body).not.toContain("install_");
  expect(request?.body).not.toContain("support_");
  const { events: entries } = body;
  expect(entries).toHaveLength(SAMPLE_COUNT);
  expect(new Set(entries.map((entry) => entry.type))).toEqual(new Set(["error", "warning", "usage", "crash", "session_start", "agent_call", "item_outcome"]));
  await page.locator(".settings-back").click();
  await expect.poll(() => settingsButton(page).getAttribute("aria-label")).toBe("Settings");
});

flow("keeps everything when the receiver fails, and says why", async ({ page, screenshot }) => {
  status = 503;
  await openDiagnostics(page);
  const before = await rows(page);
  await page.getByRole("button", { name: `Send all (${SAMPLE_COUNT})` }).click();
  await page.getByText(`Couldn’t send ${SAMPLE_COUNT} entries. The server is busy today; try tomorrow. They are kept here.`).waitFor();
  expect(await rows(page)).toEqual(before);
  expect(await page.getByRole("button", { name: `Send all (${SAMPLE_COUNT})` }).isEnabled()).toBe(true);
  expect(received).toHaveLength(1);
  await screenshot("14-diagnostics-failed");
});

flow("saves exactly what Send all would send to a file", async ({ app, page, tmp }) => {
  const file = join(tmp, "diagnostics.json");
  await app.evaluate(({ dialog }, path) => {
    (dialog as { showSaveDialog: unknown }).showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, file);
  await openDiagnostics(page);
  const texts: string[] = [];
  for (const row of await page.locator(".dg-entry").all()) {
    await row.click();
    texts.push(await page.locator(".dg-text").innerText());
  }
  await page.getByRole("button", { name: "Save as file…" }).click();
  await expect.poll(() => { try { return readFileSync(file, "utf8").length; } catch { return 0; } }).toBeGreaterThan(0);
  const saved = readFileSync(file, "utf8");
  expect(saved).toBe(`{"entries": [\n${texts.join(",\n")}\n]}\n`);
  expect(received).toEqual([]);
});

const ASK = { sharing: "ask" } as const;
type Window = { tokama: TokamaBridge };

/** Answers Share to the first-start question. */
async function share(page: Page): Promise<void> {
  const question = page.getByRole("dialog", { name: "Share usage and diagnostics with Tokama?" });
  await question.waitFor();
  await question.getByRole("button", { name: "Share", exact: true }).click();
  await question.waitFor({ state: "detached" });
  // The line that confirms the answer goes by itself; the screenshots are taken after it is gone.
  await page.locator(".sharing-line").waitFor({ state: "detached" });
}

const sentCells = (page: Page) => page.locator(".dg-sent").allInnerTexts();
const sendNowButton = (page: Page, waiting: number) => page.getByRole("button", { name: `Send now (${waiting} waiting)` });

flow(
  "sharing on: the line, the Sent column, Send these N too and an outlined Send now, with no Send all and no Collect switch",
  async ({ page, resize, screenshot }) => {
    await share(page);
    await openDiagnostics(page);
    const line = page.locator(".dg-line");
    // The ten sample entries were recorded before the answer: they are here, and none was sent.
    await expect.poll(() => line.innerText()).toMatch(/^.?\s*Sharing is on since today \d\d:\d\d\. 10 entries from before that are still here and were not sent\./);
    expect(await sentCells(page)).toEqual(Array(SAMPLE_COUNT).fill(expect.stringContaining("Not sent")));
    expect(await page.getByRole("button", { name: /^Send all/ }).count()).toBe(0);
    expect(await page.getByRole("switch").count()).toBe(0);
    expect(await page.locator(".dg-collect-note").innerText()).toBe("Collecting is on while sharing is on. Turn sharing off");
    expect(await page.getByRole("radio", { name: /^Agent run/ }).innerText()).toContain("3");
    expect(await sendNowButton(page, 0).isDisabled()).toBe(true);
    expect(await sendNowButton(page, 0).evaluate((node) => node.className)).toContain("btn-secondary");
    expect(await page.getByRole("button", { name: "Clear the list" }).count()).toBe(1);
    // Nothing leaves until a send: the offer is not a send.
    expect(received).toEqual([]);
    await screenshot("14-diagnostics-sharing-earlier");
    for (const width of [900, 760]) {
      await resize(width, 800);
      expect(await page.locator(".dg").evaluate((node) => node.scrollWidth <= node.clientWidth), `no sideways scroll at ${width}`).toBe(true);
      await screenshot(`14-diagnostics-sharing-earlier-${width}`);
    }
    await resize(1200, 800);

    // The engine takes the earlier entries in: they wait for the next send, and the offer is gone.
    await page.getByRole("button", { name: "Send these 10 too" }).click();
    await sendNowButton(page, SAMPLE_COUNT).waitFor();
    await expect.poll(() => line.innerText()).toMatch(/Sharing is on\. Entries are sent by themselves, about every 30 minutes\.\s*Nothing sent yet · 10 waiting/);
    expect(await sentCells(page)).toEqual(Array(SAMPLE_COUNT).fill(expect.stringContaining("Waiting")));
    expect(await page.getByRole("button", { name: /^Send these/ }).count()).toBe(0);
    await screenshot("14-diagnostics-sharing-waiting");

    // Send now: one shared batch, every entry marked with its time, nothing waiting.
    await sendNowButton(page, SAMPLE_COUNT).click();
    await sendNowButton(page, 0).waitFor();
    expect(received).toHaveLength(1);
    const batch = JSON.parse(received[0]?.body ?? "") as { mode: string; supportId: string; events: unknown[] };
    expect(batch).toMatchObject({ mode: "shared", supportId: expect.stringMatching(/^support_/) });
    expect(batch.events).toHaveLength(SAMPLE_COUNT);
    expect(await sentCells(page)).toEqual(Array(SAMPLE_COUNT).fill(expect.stringMatching(/Sent\s+\d\d:\d\d$/)));
    await expect.poll(() => line.innerText()).toMatch(/Last sent today \d\d:\d\d · nothing waiting/);
    expect(await sendNowButton(page, 0).isDisabled()).toBe(true);
    // The entry stays readable, and says it was sent.
    await page.locator(".dg-entry").first().click();
    expect(await page.locator(".dg-detail-sent").innerText()).toMatch(/Sent Today \d\d:\d\d · Sent by itself at that time\./);
    await screenshot("14-diagnostics-sharing-sent");
    await resize(900, 800);
    await screenshot("14-diagnostics-sharing-sent-900");
    await resize(760, 800);
    await screenshot("14-diagnostics-sharing-sent-760");
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "sharing on: a failed send says since when and why, and Try now sends it",
  async ({ page, screenshot }) => {
    status = 503;
    await share(page);
    await openDiagnostics(page);
    await page.getByRole("button", { name: "Send these 10 too" }).click();
    await sendNowButton(page, SAMPLE_COUNT).click();
    const line = page.locator(".dg-line");
    await expect.poll(() => line.innerText()).toMatch(/^.?\s*Could not send since today \d\d:\d\d\. The server is busy today; try tomorrow\. 10 entries wait here\. Tokama tries again in 1 hour\.\s*Try now$/);
    expect(received).toHaveLength(1);
    // Nothing was marked: every entry still waits.
    expect(await sentCells(page)).toEqual(Array(SAMPLE_COUNT).fill(expect.stringContaining("Waiting")));
    await screenshot("14-diagnostics-sharing-failed");
    status = 201;
    await page.getByRole("button", { name: "Try now" }).click();
    await expect.poll(() => line.innerText()).toMatch(/Last sent today \d\d:\d\d · nothing waiting/);
    expect(received).toHaveLength(2);
  },
  "sample",
  undefined,
  ASK,
);

flow(
  "sharing on: no crash prompt and no ! on Settings, because the crash entry is sent by itself",
  async (session) => {
    const { page } = session;
    await share(page);
    crashEngine(session);
    await expect.poll(async () => (await session.connection()).status === "connected" && session.engine()?.pid !== undefined, { timeout: 30_000 }).toBe(true);
    await page.locator(".rail").waitFor();
    // The engine did record the crash, and would ask without sharing: the flag says a crash is not yet seen.
    await expect
      .poll(() => page.evaluate(async () => ((await (globalThis as unknown as Window).tokama.query({ type: "diagnostics_settings" })) as { ok: boolean; data: { crashWaiting: boolean } }).data.crashWaiting))
      .toBe(true);
    await new Promise((done) => setTimeout(done, 1500));
    expect(await prompt(page).count()).toBe(0);
    expect(await settingsButton(page).getAttribute("aria-label")).toBe("Settings");
    expect(await settingsButton(page).locator(".badge").count()).toBe(0);
    // It goes by itself: the next send takes it.
    const sent = await page.evaluate(() => (globalThis as unknown as Window).tokama.sendSharingNow());
    expect(sent).toMatchObject({ ok: true });
    const types = received.flatMap((request) => (JSON.parse(request.body) as { events: { type: string }[] }).events.map((event) => event.type));
    expect(types).toContain("crash");
  },
  "sample",
  undefined,
  ASK,
);

/** Kills the sample engine without a clean stop; the app starts a new one, which finds the crash. */
function crashEngine(session: Session): void {
  const running = session.engine();
  if (running === undefined) throw new Error("no engine is running");
  process.kill(running.pid, "SIGKILL");
}

const prompt = (page: Page) => page.getByRole("dialog", { name: "Tokama stopped unexpectedly" });

flow("asks after the engine crashed; Review and send opens Diagnostics", async (session) => {
  const { page, screenshot } = session;
  expect(await prompt(page).count()).toBe(0);
  crashEngine(session);
  await prompt(page).waitFor();
  expect(await prompt(page).getByRole("heading").innerText()).toBe("Tokama stopped unexpectedly. Send a report?");
  await screenshot("14-crash-prompt");
  await prompt(page).getByRole("button", { name: "Review and send" }).click();
  await prompt(page).waitFor({ state: "detached" });
  expect(await page.getByRole("navigation", { name: "Settings" }).locator('[aria-current="page"]').textContent()).toBe("Diagnostics");
  await page.locator(".dg-entry").filter({ hasText: "Engine stopped unexpectedly" }).first().waitFor();
});

flow("Not now does not ask again for the same crash on the next start", async (session) => {
  crashEngine(session);
  await prompt(session.page).waitFor();
  await prompt(session.page).getByRole("button", { name: "Not now" }).click();
  await prompt(session.page).waitFor({ state: "detached" });
  const next = await session.restart();
  await next.page.locator(".rail").waitFor();
  await new Promise((done) => setTimeout(done, 1500));
  expect(await prompt(next.page).count()).toBe(0);
});

flow("Don't ask again stops the prompt, also after the next crash", async (session) => {
  crashEngine(session);
  await prompt(session.page).waitFor();
  await prompt(session.page).getByRole("button", { name: "Don’t ask again" }).click();
  await prompt(session.page).waitFor({ state: "detached" });
  const next = await session.restart();
  expect(JSON.parse(readFileSync(join(session.home, ".tokama", "desktop.json"), "utf8"))).toMatchObject({ askAfterCrash: false });
  crashEngine(next);
  await expect.poll(async () => (await next.connection()).status === "connected" && next.engine()?.pid !== undefined, { timeout: 30_000 }).toBe(true);
  await next.page.locator(".rail").waitFor();
  await new Promise((done) => setTimeout(done, 1500));
  expect(await prompt(next.page).count()).toBe(0);
});

flow("a normal stop of the engine (SIGTERM) does not ask", async ({ page, connection, engine, killEngine }) => {
  const before = engine();
  killEngine();
  await expect
    .poll(async () => ((await connection()).status === "connected" ? engine()?.engineId : undefined), { timeout: 30_000, message: "a new engine, connected" })
    .toSatisfy((id: string | undefined) => id !== undefined && id !== before?.engineId);
  await page.locator(".rail").waitFor();
  await new Promise((done) => setTimeout(done, 1500));
  expect(await prompt(page).count()).toBe(0);
});

flow("the prompt keeps its title and buttons on one row, and stacks them with the primary first when narrow", async (session) => {
  const { page, screenshot } = session;
  crashEngine(session);
  await prompt(page).waitFor();
  const boxes = async () => {
    const dialog = prompt(page);
    const [title, ...buttons] = await Promise.all([dialog.getByRole("heading"), ...["Don’t ask again", "Not now", "Review and send"].map((name) => dialog.getByRole("button", { name }))].map((it) => it.boundingBox()));
    const lineHeight = await dialog.getByRole("heading").evaluate((node) => Number.parseFloat(getComputedStyle(node).lineHeight));
    return { title, buttons, lineHeight, dialog: await dialog.boundingBox() };
  };

  // The default window: one line of title, one row of buttons, the primary action on the right.
  const wide = await boxes();
  expect(wide.title?.height ?? 0, "title lines").toBeLessThan((wide.lineHeight || 20) * 1.5);
  expect(new Set(wide.buttons.map((box) => Math.round(box?.y ?? -1))).size, "button rows").toBe(1);
  const xs = wide.buttons.map((box) => box?.x ?? 0);
  expect(xs).toEqual([...xs].sort((a, b) => a - b));
  // The row's right padding is 16px.
  expect((wide.dialog?.x ?? 0) + (wide.dialog?.width ?? 0) - ((wide.buttons[2]?.x ?? 0) + (wide.buttons[2]?.width ?? 0)), "primary at the right edge").toBeLessThan(18);

  // A narrow dialog (the window itself never gets this small): a column, Review and send on top, nothing cut off.
  await prompt(page).evaluate((node) => (node.style.maxWidth = "340px"));
  const narrow = await boxes();
  const ys = narrow.buttons.map((box) => box?.y ?? 0);
  expect(ys[2], "primary on top").toBeLessThan(ys[1] ?? 0);
  expect(ys[1], "then Not now, then Don't ask again").toBeLessThan(ys[0] ?? 0);
  for (const box of narrow.buttons) {
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(narrow.dialog?.x ?? 0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual((narrow.dialog?.x ?? 0) + (narrow.dialog?.width ?? 0));
  }
  await screenshot("14-crash-prompt-narrow");
});

/** Sends `signal` to the app process this test started, waits for it to end, and starts the app again on the same home. */
async function startAgainAfter(session: Session, signal: "SIGTERM" | "SIGINT" | "SIGKILL"): Promise<Session> {
  const child = session.app.process();
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  if (child.pid === undefined) throw new Error("the app has no pid");
  process.kill(child.pid, signal);
  await exited;
  return session.restart();
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  flow(`an app stopped by ${signal} starts again without the crash prompt`, async (session) => {
    const next = await startAgainAfter(session, signal);
    await next.page.locator(".rail").waitFor();
    await new Promise((done) => setTimeout(done, 1500));
    expect(await prompt(next.page).count()).toBe(0);
  });
}

// One stop can reach the app twice (a terminal's Ctrl-C and the dev server that forwards it): the second copy must not end the app before it cleared its marker.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  flow(`an app that gets ${signal} twice in a row quits normally and starts again without the crash prompt`, async (session) => {
    const child = session.app.process();
    if (child.pid === undefined) throw new Error("the app has no pid");
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, by) => done({ code, signal: by })));
    process.kill(child.pid, signal);
    process.kill(child.pid, signal);
    // The app quit by itself: Electron's own handler lets the second copy kill it, which shows as a signal here, whatever the timing.
    expect(await exited).toEqual({ code: 0, signal: null });
    const next = await session.restart();
    await next.page.locator(".rail").waitFor();
    await new Promise((done) => setTimeout(done, 1500));
    expect(await prompt(next.page).count()).toBe(0);
  });
}

flow("an app killed with SIGKILL is a crash: the next start asks", async (session) => {
  const next = await startAgainAfter(session, "SIGKILL");
  await prompt(next.page).waitFor();
});

flow("a normal stop of the app (SIGTERM) removes its running marker", async ({ app, home }) => {
  const marker = join(home, ".tokama", "desktop.running");
  await expect.poll(() => existsSync(marker), { message: "marker while running" }).toBe(true);
  const child = app.process();
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  process.kill(child.pid ?? 0, "SIGTERM");
  await exited;
  expect(existsSync(marker), "marker after SIGTERM").toBe(false);
});
