// @vitest-environment happy-dom
import type { Connection, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { setup as sampleSetup } from "../testing/sample.js";
import { ConnectionsPage } from "./ConnectionsPage.js";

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

const $ = (selector: string) => document.querySelector(selector);
const $$ = (selector: string) => [...document.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (text: string | RegExp) => $$("button").find((el) => (typeof text === "string" ? el.textContent === text : text.test(el.textContent ?? "")));
const byLabel = (label: string) => $$("input").find((el) => el.getAttribute("aria-label") === label) as HTMLInputElement | undefined;
const type = (el: HTMLInputElement | undefined, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
// Local time, as the page shows it.
const NOW = new Date(2026, 11, 7, 15, 0).getTime();
const AT = new Date(2026, 11, 7, 14, 30).getTime();

const connection = (patch: Omit<Partial<Connection>, "id"> & { id: string; name: string }): Connection =>
  ({
    type: "MCP server",
    transport: { kind: "stdio", command: "postgres-mcp", args: ["--database", "orders-api"], env: {}, secretEnv: [{ name: "DATABASE_URL", hasSecret: true }] },
    tools: [],
    ticked: [],
    usedBy: [],
    ...patch,
  }) as Connection;

const TOOLS = [
  { name: "query", description: "Run a SQL query and return the rows.", readHint: true as const },
  { name: "explain", description: "Show the plan of a query.", readHint: true as const },
  { name: "execute", description: "Run a statement that changes data." },
];
const READY = connection({ id: "postgres-prod", name: "Postgres · Northwind prod", account: "read-only", tools: TOOLS, ticked: ["query"], tested: { at: AT, ok: true }, usedBy: [{ workflowId: "builtin/investigate-incident" as never, steps: ["Investigate"] }] });
const UNTESTED = connection({ id: "tickets", name: "Tickets · Northwind", transport: { kind: "http", url: "https://mcp.example.com/tickets", secretHeaders: [] } });
const FAILED = connection({ id: "azure-prod", name: "Azure · prod", tested: { at: AT, ok: false, reason: "The server stopped before it answered (exit code 1).\nError: connect ECONNREFUSED 10.0.4.12:5432" } });

const withWorkflows = { ...sampleSetup, workflows: [{ id: "builtin/investigate-incident", name: "Investigate incident" }] } as unknown as Setup;

/** A bridge whose `connections` query answers from `store`; `onCommand` answers the commands. */
function open(store: { list: Connection[]; secretStore?: { message: string } }, onCommand: (command: Record<string, unknown>) => Reply = () => ({ ok: false, error: { code: "not_implemented", message: "no" } })) {
  const fake = fakeBridge(CONNECTED, {
    reply: (query) => (query.type === "connections" ? { ok: true, data: { connections: store.list, ...(store.secretStore === undefined ? {} : { secretStore: store.secretStore }) } } : undefined),
    commandReply: (command) => onCommand(command as Record<string, unknown>),
  });
  return fake;
}
const render = async (fake: ReturnType<typeof open>) => act(async () => root.render(<ConnectionsPage bridge={fake.bridge as TokamaBridge} connection={CONNECTED} setup={withWorkflows} now={NOW} />));
const commands = (fake: ReturnType<typeof open>) => fake.command.mock.calls.map(([command]) => command as unknown as Record<string, unknown>);

describe("the list", () => {
  it("shows each connection with its state word, symbol and labels", async () => {
    await render(open({ list: [READY, UNTESTED, FAILED] }));
    const rows = $$(".cx-row").map((el) => el.textContent);
    expect(rows).toEqual([
      "Postgres · Northwind prod✓ readyMCP server · read tools only · read-only account",
      "Tickets · Northwind! not testedMCP server · no tool ticked yet",
      "Azure · prod✕ failedMCP server · no tool ticked yet",
    ]);
    expect($(".cx-foot")?.textContent).toBe("This computer only · the list is in Tokama’s own folder, the secrets in your keychain.");
  });

  it("filters by name", async () => {
    await render(open({ list: [READY, UNTESTED] }));
    await type(byLabel("Filter connections"), "tick");
    expect($$(".cx-row")).toHaveLength(1);
    await type(byLabel("Filter connections"), "zzz");
    expect($(".cx-no-match")?.textContent).toBe("No connection matches.");
  });

  it("shows the empty state, and its button opens the form for a new connection", async () => {
    await render(open({ list: [] }));
    expect($(".cx-empty h2")?.textContent).toBe("No connections yet");
    await click(button("Add a connection"));
    expect($("form")?.getAttribute("aria-label")).toBe("New connection");
  });

  it("says in words, with the engine's reason, that the keychain cannot be reached", async () => {
    await render(open({ list: [READY], secretStore: { message: "No keyring is running in this session. Start one, then try again." } }));
    expect($(".cx-keychain")?.textContent).toContain("Tokama cannot save a secret on this computer right now.");
    expect($(".cx-keychain")?.textContent).toContain("No keyring is running in this session.");
    expect($(".cx-keychain")?.textContent).toContain("Tokama never keeps a secret in a file.");
  });
});

describe("a tested connection", () => {
  it("shows when it ran, the tool count, the tools as text with the server's hint, and the ticks", async () => {
    await render(open({ list: [READY] }));
    expect($(".cx-state")?.textContent).toContain("✓ ready");
    expect($(".cx-state")?.textContent).toContain("tested today 14:30 · 3 tools");
    expect($(".cx-tools-head")?.textContent).toContain("1 of 3 ticked");
    const boxes = $$("input[type=checkbox]").filter((el) => (el.getAttribute("aria-label") ?? "").startsWith("Agents may call"));
    expect(boxes.map((el) => [el.getAttribute("aria-label"), (el as HTMLInputElement).checked])).toEqual([
      ["Agents may call query", true],
      ["Agents may call explain", false],
      ["Agents may call execute", false],
    ]);
    expect($$("tbody tr").map((row) => row.querySelectorAll("td")[3]?.textContent)).toEqual(["reads only", "reads only", "–"]);
    expect($(".cx-used")?.textContent).toBe("Investigate incident › Investigate · all ticked tools");
    expect($("[role=note]")?.textContent).toContain("This is not a sandbox.");
  });

  it("renders a tool description as text, never as markup", async () => {
    const hostile = connection({ id: "x", name: "X", tools: [{ name: "q", description: "<img src=x onerror=alert(1)> **bold**" }], tested: { at: AT, ok: true } });
    await render(open({ list: [hostile] }));
    expect($("img")).toBeNull();
    expect($$("td").some((el) => el.textContent === "<img src=x onerror=alert(1)> **bold**")).toBe(true);
  });

  it("ticks the tools the server says only read, and Save sends only the ticks", async () => {
    const fake = open({ list: [READY] }, (command) => ({ ok: true, data: { connection: { ...READY, ticked: command["ticked"] } } }));
    await render(fake);
    await click(button("Tick the ones the server says only read"));
    expect(button("Save")?.hasAttribute("disabled")).toBe(false);
    await click(button("Save"));
    expect(commands(fake)).toEqual([{ type: "set_connection_tools", connectionId: "postgres-prod", ticked: ["query", "explain"] }]);
  });

  it("has no switch and no cloud lines yet", async () => {
    await render(open({ list: [READY] }));
    expect($$("[role=switch]")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Local AI only");
  });
});

describe("a failed test", () => {
  it("shows one plain reason, the server's own output as text and the line about steps", async () => {
    await render(open({ list: [FAILED] }));
    expect($(".cx-state")?.textContent).toContain("✕ failed");
    expect($(".cx-plain")?.textContent).toBe("The server stopped before it answered (exit code 1).");
    expect($(".cx-server")?.textContent).toBe("Error: connect ECONNREFUSED 10.0.4.12:5432");
    expect($(".cx-failure")?.textContent).toContain("Steps that use this connection will not start until a test passes.");
  });
});

describe("Test again", () => {
  it("says what changed in the tool list: a new tool that is not ticked, and a ticked tool that is gone", async () => {
    const store = { list: [READY] };
    const after = { ...READY, tools: [TOOLS[0]!, { name: "vacuum", description: "Reclaim storage of a table." }], ticked: ["query"] };
    const fake = open(store, (command) => {
      if (command["type"] !== "test_connection") return { ok: false, error: { code: "x", message: "x" } };
      store.list = [after as Connection];
      return { ok: true, data: { connection: after, gone: ["explain"] } };
    });
    await render(fake);
    await click(button("Test again"));
    expect(commands(fake)).toEqual([{ type: "test_connection", connectionId: "postgres-prod" }]);
    const lines = $$(".cx-line").map((el) => el.textContent);
    expect(lines).toEqual(["! 1 new tool since the last test: vacuum. It is not ticked.", "! The ticked tool explain is gone. It is no longer ticked. Steps that use this connection: Investigate incident › Investigate."]);
    expect($$("tbody tr")[1]?.textContent).toContain("new");
  });
});

describe("add", () => {
  it("keeps Save and test grey until the name and the command are filled, then adds and tests", async () => {
    const store = { list: [] as Connection[] };
    const added = connection({ id: "logs-prod", name: "Logs · prod", transport: { kind: "stdio", command: "logs-mcp", args: ["--stdio"], env: {}, secretEnv: [] } });
    const fake = open(store, (command) => {
      if (command["type"] === "add_connection") {
        store.list = [added];
        return { ok: true, data: { connection: added } };
      }
      return { ok: true, data: { connection: { ...added, tools: TOOLS, tested: { at: AT, ok: true } }, gone: [] } };
    });
    await render(fake);
    await click(button("Add a connection"));
    expect(button("Save and test")?.hasAttribute("disabled")).toBe(true);
    await type($$("input").find((el) => el.getAttribute("type") === "text" && el.getAttribute("placeholder") === "e.g. Logs · prod") as HTMLInputElement, "Logs · prod");
    await type(byLabel("Command"), "logs-mcp --stdio");
    expect(button("Save and test")?.hasAttribute("disabled")).toBe(false);
    await click(button("Save and test"));
    expect(commands(fake)).toEqual([
      { type: "add_connection", id: "logs-prod", name: "Logs · prod", server: { transport: "stdio", command: "logs-mcp", args: ["--stdio"] }, secretNames: [], localAiOnly: undefined },
      { type: "test_connection", connectionId: "logs-prod" },
    ].map((command) => JSON.parse(JSON.stringify(command))));
  });

  it("sends a secret once, from a password field, and keeps no trace of it", async () => {
    const MARKER = "marker-7f3a91c2-do-not-keep";
    const store = { list: [] as Connection[] };
    const added = connection({ id: "logs-prod", name: "Logs", transport: { kind: "stdio", command: "logs-mcp", args: [], env: {}, secretEnv: [{ name: "API_KEY", hasSecret: true }] } });
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    let refuse = true;
    const fake = open(store, (command) => {
      if (command["type"] === "add_connection" && refuse) return { ok: false, error: { code: "secret_store_unavailable", message: "No keyring is running in this session." } };
      store.list = [added];
      return { ok: true, data: command["type"] === "add_connection" ? { connection: added } : { connection: added, gone: [] } };
    });
    await render(fake);
    await click(button("Add a connection"));
    await type($$("input").find((el) => el.getAttribute("placeholder") === "e.g. Logs · prod") as HTMLInputElement, "Logs");
    await type(byLabel("Command"), "logs-mcp");
    await click(button("+ Add a secret"));
    await type($$("input").find((el) => el.getAttribute("aria-label") === "Name of the secret") as HTMLInputElement, "API_KEY");
    const field = $$("input[type=password]")[0] as HTMLInputElement;
    expect(field.getAttribute("aria-label")).toBe("Value of API_KEY");
    await type(field, MARKER);

    await click(button("Save and test"));
    // The first command carried the value; the field is empty and the error text does not hold it.
    expect(JSON.stringify(commands(fake)[0])).toContain(MARKER);
    expect(commands(fake)[0]).toMatchObject({ secretNames: ["API_KEY"], secrets: { API_KEY: MARKER } });
    const afterRefusal = () => {
      expect(container.innerHTML).not.toContain(MARKER);
      expect(document.body.textContent).not.toContain(MARKER);
      for (const input of $$("input")) expect((input as HTMLInputElement).value).not.toContain(MARKER);
      for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
    };
    expect($(".cx-problem")?.textContent).toContain("No keyring is running in this session.");
    afterRefusal();

    // Typed again, accepted: after the command the page shows the saved word and nothing else.
    refuse = false;
    await type($$("input[type=password]")[0] as HTMLInputElement, MARKER);
    await click(button("Save and test"));
    expect(commands(fake).filter((command) => command["type"] === "add_connection")).toHaveLength(2);
    afterRefusal();
    expect($(".cx-secret-state")?.textContent).toContain("Saved in your keychain");
    expect($$("input[type=password]")).toHaveLength(0);
    spies.forEach((spy) => spy.mockRestore());
  });
});

describe("secrets of a saved connection", () => {
  it("shows a saved secret as a word with Replace, never a value, and sends only the replaced one", async () => {
    const fake = open({ list: [READY] }, () => ({ ok: true, data: { connection: READY } }));
    await render(fake);
    expect($(".cx-secret")?.textContent).toContain("DATABASE_URL");
    expect($(".cx-secret")?.textContent).toContain("Saved in your keychain");
    expect($$("input[type=password]")).toHaveLength(0);
    await click(button("Replace"));
    await type($$("input[type=password]")[0] as HTMLInputElement, "new-value");
    await click(button("Save"));
    expect(commands(fake)).toHaveLength(1);
    expect(commands(fake)[0]).toMatchObject({
      type: "edit_connection",
      connectionId: "postgres-prod",
      server: { transport: "stdio", command: "postgres-mcp", args: ["--database", "orders-api"] },
      secretNames: ["DATABASE_URL"],
      secrets: { DATABASE_URL: "new-value" },
      account: "read-only",
    });
  });

  it("carries over what the form does not show, so an edit does not drop it", async () => {
    const kept = connection({ id: "k", name: "K", transport: { kind: "stdio", command: "k", args: [], env: { PGSSLMODE: "require" }, secretEnv: [] }, localAiOnly: true });
    const fake = open({ list: [kept] }, () => ({ ok: true, data: { connection: kept } }));
    await render(fake);
    await type($$("input").find((el) => el.getAttribute("type") === "text" && (el as HTMLInputElement).value === "K") as HTMLInputElement, "K2");
    await click(button("Save"));
    expect(commands(fake)[0]).toMatchObject({ type: "edit_connection", server: { env: { PGSSLMODE: "require" } }, localAiOnly: true });
  });
});

describe("remove", () => {
  it("asks once and names the steps that use the connection", async () => {
    const store = { list: [READY, UNTESTED] };
    const fake = open(store, () => ({ ok: true, data: null }));
    await render(fake);
    await click(button("Remove connection…"));
    const dialog = $("dialog")!;
    expect(dialog.textContent).toContain("Remove Postgres · Northwind prod?");
    expect(dialog.textContent).toContain("Investigate incident › Investigate");
    await click($$("dialog button").find((el) => el.textContent === "Remove connection"));
    expect(commands(fake)).toEqual([{ type: "remove_connection", connectionId: "postgres-prod" }]);
  });
});

describe("a sample connection", () => {
  it("cannot be changed, tested or removed", async () => {
    await render(open({ list: [{ ...READY, sample: true } as Connection] }));
    expect($(".cx-note-line")?.textContent).toContain("A sample connection");
    expect(button("Save")).toBeUndefined();
    expect(button("Test again")).toBeUndefined();
    expect(button("Remove connection…")).toBeUndefined();
    expect($$("input[type=checkbox]").every((el) => (el as HTMLInputElement).disabled)).toBe(true);
  });
});
