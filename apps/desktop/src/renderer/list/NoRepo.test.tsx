// @vitest-environment happy-dom
// Items with no repo in the work list: the "No repo" entry among the repos in the sidebar, what it shows, and what a row says.
import type { ItemRecord, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { CONNECTED, fakeBridge } from "../testing/bridge.js";
import { ITEMS, NOW, setup as sample } from "../testing/sample.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const step = (name: string, state: string) => ({ name, stage: "working", state, data: "none", agentId: "architect" });
const investigate = {
  id: "builtin/investigate-incident",
  name: "Investigate incident",
  icon: "magnifying-glass",
  color: "clay",
  kind: "investigation",
  start: { needs: ["text"], askBeforeCloud: false, readsRepos: true, repoOptional: true },
  connections: [
    { connectionId: "app-insights-prod", access: "query" },
    { connectionId: "postgres-prod", access: "read-only" },
  ],
  warnings: [],
  steps: [{ name: "Investigate", stage: "working", data: "none", agentId: "architect" }, { name: "Challenge", stage: "review", data: "none", agentId: "architect" }],
};
const connections = [
  { id: "app-insights-prod", name: "App Insights · Northwind prod", type: "MCP server", ticked: ["query-logs"] },
  { id: "postgres-prod", name: "Postgres · Northwind prod", type: "MCP server", ticked: ["query"] },
];
const noRepoItem = {
  ...ITEMS.needsYou,
  id: "item_1a2b3c4d-0077-4a1b-8c1d-000000000077",
  workflowId: investigate.id,
  title: "Checkout 5xx after the 14:05 deploy",
  repoIds: [],
  workFolder: "scratch",
  state: "running",
  decision: undefined,
  steps: [step("Investigate", "passed"), step("Challenge", "running")],
} as unknown as ItemRecord;
const repoItem = { ...ITEMS.working, title: "Checkout p95 latency spike" } as ItemRecord;

const setupWith = (workflows: readonly unknown[]) => ({ ...sample, connections, workflows: [investigate, ...workflows] }) as unknown as Setup;
const mount = async (setup: Setup = setupWith(sample.workflows as never)) => {
  const fake = fakeBridge(CONNECTED, { boardItems: [noRepoItem, repoItem], reply: (q) => (q.type === "setup" ? { ok: true, data: setup } : undefined) });
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  return fake;
};
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const sidebarRow = (name: string) => $$(".sb-main").find((el) => el.querySelector(".ellipsis")?.textContent === name);
const row = (title: string) => $$(".pl-row").find((el) => el.querySelector(".pl-title")?.textContent === title)!;
const rowTitles = () => $$(".pl-title").map((el) => el.textContent);

describe("No repo in the work list", () => {
  it("adds the entry 'No repo' after the repos", async () => {
    await mount();
    expect($$(".sb-main .ellipsis").map((el) => el.textContent).slice(-4)).toEqual(["orders-api", "checkout-web", "inventory-service", "No repo"]);
    // The entry has no "+" to start work in: there is no repo to start in.
    expect(sidebarRow("No repo")?.parentElement?.querySelector(".sb-plus")).toBeNull();
  });

  it("leaves the entry out when no workflow may run with no repo", async () => {
    await mount(sample as unknown as Setup);
    expect(sidebarRow("No repo")).toBeUndefined();
  });

  it("says 'No repo' in the repo place of a row, and the repos of the others as before", async () => {
    await mount();
    expect(row("Checkout 5xx after the 14:05 deploy").querySelector(".pl-repos")?.textContent).toBe("No repo");
    expect(row("Checkout 5xx after the 14:05 deploy").querySelector(".pl-repos")?.classList.contains("mono")).toBe(false);
    expect(row("Checkout p95 latency spike").querySelector(".pl-repos")?.textContent).toBe("checkout-web");
  });

  it("names the workflow, No repo, the step and what the item may do on the second line", async () => {
    await mount();
    expect(row("Checkout 5xx after the 14:05 deploy").querySelector(".pl-meta")?.textContent).toBe("Investigate incident·No repo·Challenge, step 2 of 2·Architect·read tools only · 2 connections");
    // A row with a repo keeps its line.
    expect(row("Checkout p95 latency spike").querySelector(".pl-meta")?.textContent).not.toContain("connection");
  });

  it("leaves out 'read tools only' when a connection has no ticked tool", async () => {
    await mount({ ...setupWith(sample.workflows as never), connections: [connections[0], { ...connections[1], ticked: undefined }] } as unknown as Setup);
    expect(row("Checkout 5xx after the 14:05 deploy").querySelector(".pl-meta")?.textContent).toContain("·2 connections");
    expect(row("Checkout 5xx after the 14:05 deploy").querySelector(".pl-meta")?.textContent).not.toContain("read tools only");
  });

  it("filters to the items with no repo, names the view in the header, and asks the engine with `noRepo`", async () => {
    const fake = await mount();
    await click(sidebarRow("No repo"));
    expect(rowTitles()).toEqual(["Checkout 5xx after the 14:05 deploy"]);
    expect($(".breadcrumb .crumb-here h1")?.textContent).toBe("No repo");
    expect(sidebarRow("No repo")?.getAttribute("aria-current")).toBe("page");
    await click($$(".filter-bar .segmented-option").find((el) => el.querySelector(".segmented-label")?.textContent === "All"));
    const calls = (fake.bridge.query as unknown as { mock: { calls: [{ type: string; noRepo?: true; repo?: string }][] } }).mock.calls;
    const asked = calls.map(([query]) => query).filter((query) => query.type === "item_list");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.at(-1)).toMatchObject({ noRepo: true });
    expect(asked.at(-1)?.repo).toBeUndefined();
    // Clicking the entry again goes back to all work.
    await click(sidebarRow("No repo"));
    expect($(".breadcrumb")).toBeNull();
  });
});
