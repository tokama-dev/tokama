// Ask on the real engine: the built-in Ask workflow is listed first among the read-only ones, an
// Ask item ends done with its answer, a reader link and no worktree, and "Start work from this…"
// opens New work with the question and the answer. The Tokama home is seeded before the app starts
// with two Ask items made by the real run loop and a scripted agent: one that only answers, and
// one that writes a file anyway (nothing is committed and its worktree is kept).
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Agent,
  type AgentRuntime,
  createGit,
  createProcessRunner,
  createRunLoop,
  ItemStore,
  loadBuiltins,
  loadHostId,
  posixProcessTable,
  type RepoId,
  systemClock,
} from "@tokama/core";
import { expect } from "vitest";
import { fakeToolsEnv, setClaude } from "./fake-tools.js";
import { drawer, flow, openRow, row, segment } from "./harness.js";

const ANSWERED = "How hard is it to add CSV export to orders?";
const STRAY = "Why does the nightly export skip refunds?";
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ANSWER_PLAIN = [
  "About half a day. The list query already streams its rows.",
  "",
  "- src/orders/list.ts returns a cursor.",
  "",
  "HEADLINE: About half a day: the list query already streams, so export is one new endpoint and one test file.",
  "POINT: 4 files in orders-api would change, no database change",
  "POINT: Main risk: memory on ranges over 31 days",
].join("\n");
/** The same answer with the evidence and next step the engine asks for; the second question's agent leaves them out. */
const ANSWER = [
  ANSWER_PLAIN,
  "EVIDENCE: src/orders/list.ts:30 | the list query already returns a cursor",
  "EVIDENCE: src/orders/routes.ts | 4 routes, none writes a file yet <b>today</b>",
  "NEXT: Add GET /orders/export and one test file.",
].join("\n");

/** Plain git in the fixture repo, without the developer's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** An agent runtime that answers by the item's text; the second question also writes a file, which a read workflow must not keep. */
const scripted = (): AgentRuntime => ({
  async *launch(request) {
    yield { type: "started", pid: 4242 };
    if (request.prompt.includes(STRAY)) writeFileSync(join(request.cwd, "notes.txt"), "written anyway\n");
    yield { type: "text", text: request.prompt.includes(STRAY) ? ANSWER_PLAIN : ANSWER };
    yield { type: "end", outcome: "completed", usage: NO_TOKENS };
  },
});

async function seedRepo(home: string, tmp: string): Promise<string> {
  const repo = join(realpathSync(tmp), "orders-api");
  mkdirSync(repo);
  writeFileSync(join(repo, "app.txt"), "orders\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
  const tokamaHome = join(home, ".tokama");
  mkdirSync(tokamaHome, { recursive: true });
  writeFileSync(join(tokamaHome, "repos.yaml"), `format: 1\nrepos:\n  - id: orders-api\n    path: ${repo}\n    base_branch: main\n`);
  const hostId = loadHostId(tokamaHome);
  if (!hostId.ok) throw new Error(hostId.error);
  const { store } = ItemStore.open({ home: tokamaHome, hostId: hostId.value });
  const runner = createProcessRunner();
  const config = { id: "orders-api" as RepoId, path: repo, baseBranch: "main", worktreeFolder: ".tokama/wt", checks: [] };
  const agent: Agent = { id: "analyst" as never, name: "Analyst", cliId: "claude-code", model: "opus", limits: { edit: true, shell: true, web: true }, role: "Analyst.", owner: { kind: "builtin" } };
  const loads = await loadBuiltins(new Map([["analyst", { cloud: true }], ["architect", { cloud: true }], ["builder", { cloud: true }], ["reviewer", { cloud: true }]]));
  const ask = loads.find((load) => load.ok && load.workflow.id === "ask");
  if (!ask?.ok) throw new Error("the built-in Ask workflow does not load");
  const loop = createRunLoop({
    store,
    git: createGit({ runner }),
    runner,
    clock: systemClock,
    processes: posixProcessTable,
    repo: (id) => (id === config.id ? config : undefined),
    agent: () => agent,
    runtime: () => scripted(),
  });
  for (const text of [ANSWERED, STRAY]) {
    const started = await loop.startItem({ workflow: ask.workflow, repoId: config.id, text });
    if (!started.ok) throw new Error(started.error.message);
    await loop.settled(started.value);
    if (store.get(started.value)?.state !== "done") throw new Error(`the seeded item did not end done: ${JSON.stringify(store.get(started.value)?.outcome)}`);
  }
  await loop.close();
  return repo;
}

let repoPath = "";

flow(
  "Ask: lists first among the read-only workflows, ends done with its answer and no worktree, and starts work from the answer",
  async ({ page, screenshot }) => {
    await segment(page, "Done").click();
    await page.locator(".range").selectOption("30d");

    // Nothing was committed: both items' worktrees and branches are gone (the one that wrote a file had it put back), and main has not moved.
    expect(git(repoPath, "worktree", "list").split("\n").filter((entry) => entry.includes(".tokama/wt"))).toHaveLength(0);
    expect(git(repoPath, "branch", "--list", "tokama/*").split("\n").filter(Boolean)).toHaveLength(0);
    expect(git(repoPath, "log", "--format=%s", "main")).toBe("seed");

    const line = row(page, ANSWERED);
    await line.waitFor();
    expect(await line.innerText()).toContain("About half a day: the list query already streams");
    await screenshot("ask-2-row");

    await openRow(page, ANSWERED);
    const card = drawer(page).locator(".result-card");
    await card.waitFor();
    expect(await card.locator(".rc-headline").innerText()).toBe("About half a day: the list query already streams, so export is one new endpoint and one test file.");
    expect(await card.locator(".rc-points li").allInnerTexts()).toEqual(["4 files in orders-api would change, no database change", "Main risk: memory on ranges over 31 days"]);
    // The evidence the agent wrote, each with its place in the mono font, and the next step; the markup in a line is text.
    expect(await card.locator(".sn-label").allInnerTexts()).toEqual([expect.stringMatching(/^EVIDENCE\s*· 2/i)]);
    expect(await card.locator(".fe-next-label").innerText()).toMatch(/^→ Next step$/i);
    expect(await card.locator(".rc-label").first().innerText()).toMatch(/^Done · findings delivered$/i);
    expect(await card.locator(".sn-where").allInnerTexts()).toEqual(["src/orders/list.ts:30", "src/orders/routes.ts"]);
    expect(await card.locator(".sn-what").allInnerTexts()).toEqual(["the list query already returns a cursor", "4 routes, none writes a file yet <b>today</b>"]);
    expect(await card.locator(".fe-next-text").innerText()).toBe("Add GET /orders/export and one test file.");
    expect(await card.locator("b").count()).toBe(0);
    // The rows fill the card: a label is one line, and the place sits beside its words, not squeezed to a letter wide.
    expect((await card.locator(".sn-label").first().boundingBox())!.height).toBeLessThan(40);
    expect((await card.locator(".sn-what").first().boundingBox())!.width).toBeGreaterThan(150);
    expect(await drawer(page).locator(".finish-ended-title").innerText()).toContain("Nothing committed");
    // A short answer is read on the card: no read time and no reader button.
    expect(await card.locator(".rc-who").innerText()).not.toContain("min read");
    expect(await card.getByRole("button", { name: "Read the answer" }).count()).toBe(0);
    expect(await drawer(page).getByRole("button", { name: "Discard…" }).count()).toBe(0);
    await screenshot("ask-3-result-card");

    // The answer that wrote a file anyway: Tokama put the file back, nothing is kept, and the card says so.
    await drawer(page).getByRole("button", { name: "Close" }).click();
    await openRow(page, STRAY);
    await drawer(page).locator(".result-card").waitFor();
    expect(await drawer(page).locator(".result-card").innerText()).toContain("Nothing kept. Answer changed 1 file; discarded");
    expect(await drawer(page).getByRole("button", { name: "Discard…" }).count()).toBe(0);
    // Its agent wrote no evidence or next step: the card is what it always was, with no rows.
    expect(await drawer(page).locator(".result-card .rc-headline").innerText()).toContain("About half a day");
    expect(await drawer(page).locator(".result-card .fe-next").count()).toBe(0);
    await drawer(page).getByRole("button", { name: "Close" }).click();

    await openRow(page, ANSWERED);
    await drawer(page).locator(".result-card").getByRole("button", { name: "Start work from this…" }).click();
    const text = page.locator("textarea.np-text");
    await expect.poll(() => text.inputValue(), { message: "the New work text" }).toBe(`${ANSWERED}\n\nThe answer: About half a day: the list query already streams, so export is one new endpoint and one test file.\n- 4 files in orders-api would change, no database change\n- Main risk: memory on ranges over 31 days\n\nEvidence:\n- src/orders/list.ts:30: the list query already returns a cursor\n- src/orders/routes.ts: 4 routes, none writes a file yet <b>today</b>\n\nNext step: Add GET /orders/export and one test file.`);
    expect(await page.locator(".np-trigger", { hasText: "Workflow" }).innerText()).toContain("Choose…");
    expect(await page.locator(".np-sample-label").count()).toBe(0);
    await page.locator(".np-trigger", { hasText: "Workflow" }).click();
    expect((await page.locator('.np-list [role="option"]').allTextContents()).map((entry) => entry.replace(/^✓/, ""))).toEqual(["Askread-only", "Review coderead-only", "Investigate incidentread-only", "Quick changechanges code", "Plan and buildchanges code"]);
    await screenshot("ask-1-picker");
    await page.keyboard.press("Escape");

    // A question with nothing picked: Ask is the suggestion, and the line says why.
    const trigger = page.locator(".np-trigger", { hasText: "Workflow" });
    const hint = page.locator(".np-suggest");
    const QUESTION = "how hard is it to add cars to street?";
    await text.fill(QUESTION);
    await expect.poll(() => trigger.innerText(), { message: "the suggested workflow" }).toContain("Ask (suggested)");
    expect(await hint.allInnerTexts()).toEqual(["Reads like a question. Ask answers it and changes no file."]);
    await screenshot("suggest-ask-1-nothing-picked");

    // A request is not a question: the engine's answer for it drops the suggestion, which is the change waited for.
    await text.fill("Can you add CSV export to orders?");
    await expect.poll(() => trigger.innerText(), { message: "the suggestion for a request" }).toContain("Choose…");
    expect(await hint.count()).toBe(0);
    await text.fill(QUESTION);
    await expect.poll(() => trigger.innerText(), { message: "the suggested workflow again" }).toContain("Ask (suggested)");

    // A workflow that changes code picked: it stays, with the same line and a way to switch.
    await trigger.click();
    await page.locator('.np-list [role="option"]', { hasText: "Quick change" }).click();
    expect(await trigger.innerText()).toContain("Quick change");
    expect(await hint.allInnerTexts()).toEqual(["Reads like a question. Ask answers it and changes no file. Use Ask"]);
    await screenshot("suggest-ask-2-task-picked");
    await hint.getByRole("button", { name: "Use Ask" }).click();
    expect(await trigger.innerText()).toContain("Ask");
    expect(await hint.count()).toBe(0);

    // Nothing starts by itself.
    expect(await page.locator(".pl-row").count()).toBeGreaterThan(0);
    expect(git(repoPath, "branch", "--list", "tokama/*").split("\n").filter(Boolean)).toHaveLength(0);
  },
  "real",
  async (home, tmp) => {
    repoPath = await seedRepo(home, tmp);
    // New work only opens while an AI CLI is ready.
    setClaude(tmp, "ready");
  },
  { env: fakeToolsEnv },
);

// Ask across several repos, on the sample engine: its repos include one that stays on this computer
// (ledger) and one whose folder is gone (archive-api), and its items include a done 3-repo answer and
// a running one.
const ACROSS = "Where is the order total rounded?";
const CUT = "Why is the customer name cut at 40 characters on the order page?";
const SHIPPED = "Which service sets the order status to shipped?";

flow("Ask across several repos: Also read in New work, its row and Reads block, and the answer card, at 900 and 760 px", async ({ page, resize, screenshot }) => {
  const trigger = (label: string) => page.locator(".np-trigger", { hasText: label });
  const option = (name: string) => page.locator('.np-list [role="option"]', { has: page.locator(".ellipsis", { hasText: new RegExp(`^${name}$`) }) });
  const overflows = (selector: string) => page.locator(selector).evaluate((el) => el.scrollWidth > el.clientWidth + 1);

  await resize(900, 1100);
  await page.locator("textarea.np-text").fill(ACROSS);
  await trigger("Workflow").click();
  await page.locator('.np-list [role="option"]', { hasText: /^Ask/ }).click();
  await trigger("Repos").click();
  await option("orders-api").click();
  await page.keyboard.press("Escape");

  // Empty is the normal case: one repo, as today.
  expect(await trigger("Also read").innerText()).toContain("none");
  await screenshot("ask-repos-1-empty");

  // The list: a repo that stays on this computer and one whose folder is gone stay in it, with the reason.
  await trigger("Also read").click();
  expect(await page.locator(".np-popup-head").textContent()).toContain("Also read · up to 2");
  expect(await option("ledger").locator(".np-why").innerText()).toContain("Repo set to Local AI only. Analyst runs on Claude Code, so its code cannot be sent.");
  expect(await option("archive-api").locator(".np-why").innerText()).toContain("Folder not found: ~/code/archive-api.");
  expect(await option("archive-api").getByRole("button", { name: "Fix in Settings › Repos" }).count()).toBe(1);
  // A click on it picks nothing (forced: the option is aria-disabled).
  await option("ledger").click({ force: true });
  expect(await trigger("Also read").innerText()).toContain("none");
  await option("payments-api").click();
  await option("inventory-service").click();
  expect(await page.locator(".np-popup-head").textContent()).toContain("2 of 2 picked");
  expect(await option("checkout-web").locator(".np-why").innerText()).toContain("2 picked · remove one first");
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await overflows(".np-popup"), `the list fits at ${width}`).toBe(false);
    await screenshot(`ask-repos-2-list-${width}`);
  }
  await page.keyboard.press("Escape");

  // One line per repo, and nothing changes.
  const lines = page.locator(".np-read");
  expect(await lines.allInnerTexts()).toEqual([expect.stringContaining("orders-api"), expect.stringContaining("payments-api"), expect.stringContaining("inventory-service")]);
  expect(await page.locator(".np-read-changes").innerText()).toBe("Changes nothing · Ask is read-only in all 3 repos");
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await overflows(".np-form"), `the lines fit at ${width}`).toBe(false);
    await screenshot(`ask-repos-3-lines-${width}`);
  }

  // Remove one with its ✕ and the item starts with 2 repos.
  await page.getByRole("button", { name: "Remove inventory-service" }).click();
  expect(await lines.count()).toBe(2);
  await page.locator(".np-start").click();
  const started = row(page, ACROSS);
  await started.waitFor();
  expect(await started.locator(".pl-also").innerText()).toContain("+ 1 more");
  // The new item's drawer opens by itself.
  await drawer(page).locator(".reads").waitFor();
  expect(await drawer(page).locator(".reads-head").textContent()).toContain("Reads · 2 repos");

  // The running item of 3 repos, at both widths.
  await drawer(page).getByRole("button", { name: "Close" }).click();
  await resize(900, 1100);
  await openRow(page, SHIPPED);
  const reads = drawer(page).locator(".reads");
  await reads.waitFor();
  expect(await row(page, SHIPPED).locator(".pl-also").innerText()).toContain("+ 2 more");
  expect(await reads.locator(".reads-name").allInnerTexts()).toEqual(["orders-api", "payments-api", "inventory-service"]);
  expect(await reads.locator(".reads-sent").first().innerText()).toContain("code the agent reads → Claude Code");
  for (const width of [900, 760]) {
    await resize(width, 1100);
    expect(await overflows(".drawer"), `the drawer fits at ${width}`).toBe(false);
    await screenshot(`ask-repos-4-reads-${width}`);
  }

  // The answer: facts per repo, and "Start work from this…" leaves Repo empty.
  await drawer(page).getByRole("button", { name: "Close" }).click();
  await resize(900, 1100);
  await segment(page, "Done").click();
  await page.locator(".range").selectOption("30d");
  await openRow(page, CUT);
  const card = drawer(page).locator(".result-card");
  await card.waitFor();
  const fact = (label: string) => card.locator(".rc-row", { has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) });
  expect(await fact("Read").locator(".rc-detail").allInnerTexts()).toEqual([
    expect.stringContaining("orders-api main · a1b2c3d · main repo"),
    expect.stringContaining("payments-api main · b2c3d4e · also read"),
    expect.stringContaining("inventory-service develop · c3d4e5f · also read"),
    // A branch the agent made in a repo it only read: a point with its mark and words, and the item went on.
    expect.stringContaining("Branch side was created in payments-api during a step"),
  ]);
  expect(await fact("Read").locator(".rc-detail").last().innerText()).toMatch(/^!/);
  // Each evidence line leads with its repo, in words; the count says how many repos the lines come from.
  expect(await card.locator(".sn-where .sn-repo").allInnerTexts()).toEqual(["payments-api", "payments-api", "orders-api"]);
  expect(await card.locator(".sn-where").first().innerText()).toBe("payments-api · db/schema.sql:42");
  expect(await card.locator(".sn-label-end").innerText()).toBe("from 2 of the 3 repos read");
  // How each line was gathered: a symbol and its words on every marked line, and a count beside the label.
  expect(await card.locator(".sn-mk").allInnerTexts()).toEqual([expect.stringMatching(/^✓\s*checked$/), expect.stringMatching(/^✓\s*checked again$/), "from earlier notes", expect.stringMatching(/^○\s*not checked$/)]);
  expect(await card.locator(".sn-mk").evaluateAll((marks) => marks.map((mark) => mark.getAttribute("data-check")))).toEqual(["checked", "again", "earlier", "not"]);
  expect(await card.locator(".sn-mk .mark").allInnerTexts()).toEqual(["✓", "✓", "○"]);
  expect(await card.locator(".sn-mk-icon svg").count()).toBe(1);
  expect(await card.locator(".sn-checks").innerText()).toBe("1 checked · 1 checked again · 1 from earlier notes · 1 not checked");
  expect(await fact("Changed").innerText()).toContain("Nothing: read-only in all 3 repos");
  expect(await fact("Sent out").locator(".rc-detail").allInnerTexts()).toEqual([
    "orders-api · opened at least 6 files",
    "payments-api · opened at least 3 files",
    "inventory-service · in the agent's folder, no file opened with its file tools · it may have read some through its 9 commands",
    expect.stringContaining("Files outside the repo · 1 path named in its file tools · 2 commands that name a file outside the repo"),
  ]);
  // The agent's own commands and file reads went out with the question: counted from its log, numbers only.
  expect((await fact("Sent out").locator("dd").innerText()).replace(/\s+/g, " ")).toContain("The code to Claude Code · plus the output of 9 commands and 11 files read");
  for (const width of [900, 760]) {
    await resize(width, 1300);
    expect(await overflows(".drawer"), `the answer card fits at ${width}`).toBe(false);
    await screenshot(`ask-repos-5-answer-${width}`);
  }
  // A card wider than 520 px: on a marked line the text stays beside the place, on the same line, and the mark has its column.
  await resize(1000, 1100);
  await drawer(page).getByRole("button", { name: "Open full view" }).click();
  const wide = page.locator(".expanded .fe-part");
  await wide.waitFor();
  expect((await wide.boundingBox())!.width).toBeGreaterThan(520);
  const marked = wide.locator(".sn-row-marked");
  expect(await marked.count()).toBe(4);
  for (let index = 0; index < 4; index++) {
    const place = (await marked.nth(index).locator(".sn-where").boundingBox())!;
    const text = (await marked.nth(index).locator(".sn-what").boundingBox())!;
    const mark = (await marked.nth(index).locator(".sn-mk").boundingBox())!;
    expect(text.x, `the text of line ${index + 1} is beside its place`).toBeGreaterThan(place.x + place.width - 1);
    expect(text.y, `the text of line ${index + 1} starts on the line of its place`).toBeLessThan(place.y + place.height);
    expect(place.x, `the place of line ${index + 1} is beside its mark`).toBeGreaterThan(mark.x + mark.width - 1);
  }
  await page.keyboard.press("Escape");
  await drawer(page).getByRole("heading").first().waitFor();

  await card.getByRole("button", { name: "Start work from this…" }).click();
  expect(await trigger("Repos").innerText()).toContain("Choose…");
});
