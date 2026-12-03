// @vitest-environment happy-dom
// The grey points "Repo MCP servers not started (N)" and "MCP servers Tokama could not check (N)" under Sent out on the result card:
// their words, their hint, and the link to Edit repo. All of it comes from the item's record; the card asks the engine nothing.
import type { ItemRecord } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishable, setup } from "../testing/drawer.js";
import { ResultCard } from "./ResultCard.js";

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
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

type Reason = "off" | "not_approved" | "changed" | "unchecked";
/** An item whose one step left these servers out: "sql" is switched off, "sql:changed" has the reason after the colon. */
const skipped = (...entries: string[]) =>
  ({
    ...finishable,
    steps: [
      {
        name: "Plan",
        stage: "working",
        state: "passed",
        agentId: "architect",
        data: "repo-and-diff",
        doneWhen: "you approve",
        attempts: [{ attempt: 1, result: "passed", checks: [], repoServersSkipped: entries.map((entry) => ({ name: entry.split(":")[0], reason: (entry.split(":")[1] ?? "off") as Reason })) }],
      },
    ],
  }) as unknown as ItemRecord;

const makeBridge = () => ({ query: vi.fn(async () => ({ ok: false, error: { code: "not_found", message: "no" } })), command: vi.fn() }) as never as Parameters<typeof ResultCard>[0]["bridge"] & { query: ReturnType<typeof vi.fn> };

const element = (record: ItemRecord, bridge: ReturnType<typeof makeBridge>, onEditRepoMcp?: (repoId: string) => void, repos = setup) => (
  <ResultCard bridge={bridge} item={record} setup={repos} usage={undefined} full={false} columns={false} onReadMore={() => undefined} onRead={() => undefined} onShowChecks={() => undefined} onShowChecksAt={() => undefined} onShowFlag={() => undefined} onOpenLog={() => undefined} {...(onEditRepoMcp !== undefined && { onEditRepoMcp })} />
);
async function show(record: ItemRecord, bridge = makeBridge(), onEditRepoMcp?: (repoId: string) => void, repos = setup) {
  await act(async () => root.render(element(record, bridge, onEditRepoMcp, repos)));
  return bridge;
}
const point = (text = "Repo MCP servers not started") => $$(".rc-row dd .rc-detail").find((el) => el.textContent?.includes(text));
const asksAboutRepoServers = (bridge: ReturnType<typeof makeBridge>) => bridge.query.mock.calls.some(([query]) => (query as { type?: string }).type === "repo_mcp_servers");

describe("the result card: Repo MCP servers not started", () => {
  it("shows a grey point with the count and a link that opens Edit repo of the item's repo", async () => {
    const onEdit = vi.fn();
    await show(skipped("sql", "logs"), makeBridge(), onEdit);
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (2) · Edit repo");
    expect(point()?.getAttribute("title")).toBe("orders-api defines 2 MCP servers. They are switched off for this repo, so no step started them. Your own MCP servers were not affected.");
    expect(point()?.querySelector("[data-tone]")).toBeNull();
    await click(point()?.querySelector("button"));
    expect(onEdit).toHaveBeenCalledWith("orders-api");
  });

  it("adds the new-or-changed words for servers the record says were never approved or changed, with the link", async () => {
    const onEdit = vi.fn();
    await show(skipped("metrics:changed", "extra:not_approved"), makeBridge(), onEdit);
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (2) · new or changed since you turned them on · Edit repo");
    await click(point()?.querySelector("button"));
    expect(onEdit).toHaveBeenCalledWith("orders-api");
  });

  it("says each reason in its own point", async () => {
    await show(skipped("sql", "metrics:changed", "hdr:unchecked"), makeBridge(), vi.fn());
    expect($$(".rc-row dd .rc-detail").map((el) => el.textContent)).toEqual([
      "–not started: Repo MCP servers not started (1) · Edit repo",
      "–not started: Repo MCP servers not started (1) · new or changed since you turned them on · Edit repo",
      "–not started: MCP servers Tokama could not check (1)",
    ]);
  });

  it("gives the servers Tokama could not check no link, and a hint that says why", async () => {
    await show(skipped("hdr:unchecked"), makeBridge(), vi.fn());
    const unchecked = point("could not check");
    expect(unchecked?.textContent).toBe("–not started: MCP servers Tokama could not check (1)");
    expect(unchecked?.querySelector("button")).toBeNull();
    expect(unchecked?.getAttribute("title")).toBe("1 MCP server could not be checked. Its definition is hidden, so Tokama does not start it in a repo that defines Codex servers.");
    expect(point()).toBeUndefined();
  });

  it("asks the engine nothing about the repo, however often the card renders again", async () => {
    const bridge = makeBridge();
    // A new item object each time, as the drawer gives one on every engine event.
    for (let times = 0; times < 5; times++) await show(skipped("sql", "metrics:changed"), bridge, vi.fn());
    expect(point()?.textContent).toContain("Repo MCP servers not started");
    expect(asksAboutRepoServers(bridge)).toBe(false);
  });

  it("has no link when the repo was removed", async () => {
    await show(skipped("sql", "logs"), makeBridge(), vi.fn(), { ...setup, repos: [] });
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (2)");
    expect(point()?.querySelector("button")).toBeNull();
  });

  it("has no link where the card cannot open Edit repo", async () => {
    await show(skipped("sql"));
    expect(point()?.querySelector("button")).toBeNull();
  });

  it("shows no point when no server was left out", async () => {
    const bridge = await show({ ...skipped("sql"), steps: skipped().steps.map((step) => ({ ...step, attempts: [{ attempt: 1, result: "passed", checks: [] }] })) } as unknown as ItemRecord, makeBridge(), vi.fn());
    expect(point()).toBeUndefined();
    expect(asksAboutRepoServers(bridge)).toBe(false);
  });
});
