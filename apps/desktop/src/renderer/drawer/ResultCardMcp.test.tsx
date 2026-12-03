// @vitest-environment happy-dom
// The grey point "Repo MCP servers not started (N)" under Sent out on the result card: its words, its hint, and its link to Edit repo.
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

const skipped = (...names: string[]) =>
  ({
    ...finishable,
    steps: [{ name: "Plan", stage: "working", state: "passed", agentId: "architect", data: "repo-and-diff", doneWhen: "you approve", attempts: [{ attempt: 1, result: "passed", checks: [], repoServersSkipped: names }] }],
  }) as unknown as ItemRecord;

type Answer = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };
const bridgeAnswering = (answer: Answer) => ({ query: vi.fn(async () => answer), command: vi.fn() }) as never as Parameters<typeof ResultCard>[0]["bridge"] & { query: ReturnType<typeof vi.fn> };
const NOT_FOUND: Answer = { ok: false, error: { code: "not_found", message: "no" } };
const mcp = (over: object): Answer => ({ ok: true, data: { names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: false, changed: [], ...over } });

async function show(record: ItemRecord, bridge: ReturnType<typeof bridgeAnswering>, onEditRepoMcp?: (repoId: string) => void, repos = setup) {
  await act(async () =>
    root.render(
      <ResultCard bridge={bridge} item={record} setup={repos} usage={undefined} full={false} columns={false} onReadMore={() => undefined} onRead={() => undefined} onShowChecks={() => undefined} onShowChecksAt={() => undefined} onShowFlag={() => undefined} onOpenLog={() => undefined} {...(onEditRepoMcp !== undefined && { onEditRepoMcp })} />,
    ),
  );
}
const point = () => $$(".rc-row dd .rc-detail").find((el) => el.textContent?.includes("Repo MCP servers not started"));

describe("the result card: Repo MCP servers not started", () => {
  it("shows a grey point with the count and a link that opens Edit repo of the item's repo", async () => {
    const onEdit = vi.fn();
    await show(skipped("sql", "logs"), bridgeAnswering(mcp({})), onEdit);
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (2) · Edit repo");
    expect(point()?.getAttribute("title")).toContain("orders-api defines 2 MCP servers that no step started. They are switched off for this repo");
    expect(point()?.querySelector("[data-tone]")).toBeNull();
    await click(point()?.querySelector("button"));
    expect(onEdit).toHaveBeenCalledWith("orders-api");
  });

  it("says 1 for one server and adds the new-or-changed words while the repo's switch is on and the server still waits", async () => {
    await show(skipped("metrics"), bridgeAnswering(mcp({ names: ["sql", "metrics"], start: true, changed: ["metrics"] })), vi.fn());
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (1) · new or changed since you turned them on · Edit repo");
  });

  it("leaves the new-or-changed words out when the switch is off, or the servers were started since", async () => {
    await show(skipped("metrics"), bridgeAnswering(mcp({ start: false, changed: ["metrics"] })), vi.fn());
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (1) · Edit repo");
    await show(skipped("metrics"), bridgeAnswering(mcp({ start: true, changed: [] })), vi.fn());
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (1) · Edit repo");
  });

  it("keeps the words when the engine cannot answer about the repo", async () => {
    await show(skipped("sql"), bridgeAnswering(NOT_FOUND), vi.fn());
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (1) · Edit repo");
  });

  it("has no link when the repo was removed, and asks the engine nothing about it", async () => {
    const bridge = bridgeAnswering(mcp({}));
    await show(skipped("sql", "logs"), bridge, vi.fn(), { ...setup, repos: [] });
    expect(point()?.textContent).toBe("–not started: Repo MCP servers not started (2)");
    expect(point()?.querySelector("button")).toBeNull();
    expect(bridge.query).not.toHaveBeenCalledWith(expect.objectContaining({ type: "repo_mcp_servers" }));
  });

  it("has no link where the card cannot open Edit repo", async () => {
    await show(skipped("sql"), bridgeAnswering(mcp({})));
    expect(point()?.querySelector("button")).toBeNull();
  });

  it("shows no point when no server was left out", async () => {
    const bridge = bridgeAnswering(mcp({}));
    await show({ ...skipped("sql"), steps: skipped().steps.map((step) => ({ ...step, attempts: [{ attempt: 1, result: "passed", checks: [] }] })) } as unknown as ItemRecord, bridge, vi.fn());
    expect(point()).toBeUndefined();
    expect(bridge.query).not.toHaveBeenCalledWith(expect.objectContaining({ type: "repo_mcp_servers" }));
  });
});
