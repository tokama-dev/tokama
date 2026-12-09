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
/** One key at a time, as a person types: the field is looked up again before every key, so a field that is replaced on the first key fails here. */
const typeKeys = async (label: string, text: string) => {
  for (const [at, char] of [...text].entries()) {
    const field = byLabel(label);
    expect(field, `the field "${label}" before key ${at + 1} ("${char}")`).toBeDefined();
    await type(field, field!.value + char);
  }
};
const nameField = () => $("input[placeholder='e.g. Logs · prod']") as HTMLInputElement;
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
const REASON = "The server exited with code 1 before it answered.";
const OUTPUT = "Error: connect ECONNREFUSED 10.0.4.12:5432\n    at TCPConnectWrap <b>x</b>";
const FAILED = connection({ id: "azure-prod", name: "Azure · prod", tested: { at: AT, ok: false, tookMs: 1200, reason: REASON, output: OUTPUT } });

const withWorkflows = { ...sampleSetup, workflows: [{ id: "builtin/investigate-incident", name: "Investigate incident" }] } as unknown as Setup;

/** A bridge whose `connections` query answers from `store`; `onCommand` answers the commands. */
function open(store: { list: Connection[]; secretStore?: { message: string } }, onCommand: (command: Record<string, unknown>) => Reply | Promise<Reply> =() => ({ ok: false, error: { code: "not_implemented", message: "no" } })) {
  const fake = fakeBridge(CONNECTED, {
    reply: (query) => (query.type === "connections" ? { ok: true, data: { connections: store.list, ...(store.secretStore === undefined ? {} : { secretStore: store.secretStore }) } } : undefined),
    commandReply: (command) => onCommand(command as Record<string, unknown>),
  });
  return fake;
}
// A new `setup` object stands for a setup_changed event: the page reads the list again.
const render = async (fake: ReturnType<typeof open>, setup: Setup = withWorkflows) => act(async () => root.render(<ConnectionsPage bridge={fake.bridge as TokamaBridge} connection={CONNECTED} setup={setup} now={NOW} />));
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

  it("saves each click on a tick box at once, and the count, the boxes and the list row agree", async () => {
    const store = { list: [READY] };
    const fake = open(store, (command) => {
      store.list = [{ ...READY, ticked: command["ticked"] } as Connection];
      return { ok: true, data: { connection: store.list[0] } };
    });
    await render(fake);
    await click($$("input[type=checkbox]").find((el) => el.getAttribute("aria-label") === "Agents may call execute"));
    expect(commands(fake)).toEqual([{ type: "set_connection_tools", connectionId: "postgres-prod", ticked: ["query", "execute"] }]);
    expect($(".cx-tools-head")?.textContent).toContain("2 of 3 ticked");
    expect($$(".cx-row")[0]?.textContent).toContain("read tools only");
    // Nothing waits for Save: the ticks are not a draft.
    expect(button("Save")?.hasAttribute("disabled")).toBe(true);

    await click($$("input[type=checkbox]").find((el) => el.getAttribute("aria-label") === "Agents may call query"));
    await click($$("input[type=checkbox]").find((el) => el.getAttribute("aria-label") === "Agents may call execute"));
    expect(commands(fake).slice(1).map((command) => command["ticked"])).toEqual([["execute"], []]);
    expect($(".cx-tools-head")?.textContent).toContain("0 of 3 ticked");
    expect($$(".cx-row")[0]?.textContent).toContain("no tool ticked yet");
  });

  it("ticks the tools the server says only read with one command", async () => {
    const store = { list: [READY] };
    const fake = open(store, (command) => {
      store.list = [{ ...READY, ticked: command["ticked"] } as Connection];
      return { ok: true, data: { connection: store.list[0] } };
    });
    await render(fake);
    await click(button("Tick the ones the server says only read"));
    expect(commands(fake)).toEqual([{ type: "set_connection_tools", connectionId: "postgres-prod", ticked: ["query", "explain"] }]);
    expect($(".cx-tools-head")?.textContent).toContain("2 of 3 ticked");
  });

  it("leaves the boxes as they were and says why when the engine refuses a tick", async () => {
    const fake = open({ list: [READY] }, () => ({ ok: false, error: { code: "invalid_input", message: "The tool 'execute' is not in the last listing." } }));
    await render(fake);
    await click($$("input[type=checkbox]").find((el) => el.getAttribute("aria-label") === "Agents may call execute"));
    expect($(".cx-problem")?.textContent).toContain("The tool 'execute' is not in the last listing.");
    expect($(".cx-tools-head")?.textContent).toContain("1 of 3 ticked");
  });

  it("has no switch and no cloud lines yet", async () => {
    await render(open({ list: [READY] }));
    expect($$("[role=switch]")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Local AI only");
  });
});

describe("a failed test", () => {
  it("shows the engine's one reason whole, the server's own output apart from it as text, how long it took, and the line about steps", async () => {
    await render(open({ list: [FAILED] }));
    expect($(".cx-state")?.textContent).toContain("✕ failed");
    expect($(".cx-state")?.textContent).toContain("took 1.2 s");
    expect($(".cx-plain")?.textContent).toBe(REASON);
    expect($(".cx-output")?.textContent).toBe(OUTPUT);
    expect($(".cx-failure b")).toBeNull();
    expect($(".cx-failure")?.textContent).toContain("Steps that use this connection will not start until a test passes.");
  });

  it("shows no output block when the server said nothing", async () => {
    await render(open({ list: [connection({ id: "azure-prod", name: "Azure · prod", tested: { at: AT, ok: false, reason: REASON } })] }));
    expect($(".cx-output")).toBeNull();
    expect($(".cx-state")?.textContent).not.toContain("took");
  });
});

describe("Test again", () => {
  it("says what changed in the tool list: a new tool that is not ticked, and a ticked tool that is gone", async () => {
    const store = { list: [READY] };
    const after = { ...READY, tools: [TOOLS[0]!, { name: "vacuum", description: "Reclaim storage of a table." }], ticked: ["query"], newTools: ["vacuum"], goneTools: ["explain"] };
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

  it("shows what the engine kept of the last Test when the page opens, with no Test in this session", async () => {
    const kept = { ...READY, tools: [TOOLS[0]!, { name: "vacuum", description: "Reclaim storage of a table." }], newTools: ["vacuum"], goneTools: ["explain"] } as Connection;
    await render(open({ list: [kept] }));
    expect($$(".cx-line").map((el) => el.textContent)).toEqual(["! 1 new tool since the last test: vacuum. It is not ticked.", "! The ticked tool explain is gone. It is no longer ticked. Steps that use this connection: Investigate incident › Investigate."]);
    expect($$("tbody tr")[1]?.textContent).toContain("new");
  });

  it("shows how long the last passed Test took", async () => {
    await render(open({ list: [{ ...READY, tested: { at: AT, ok: true, tookMs: 2400 } } as Connection] }));
    expect($(".cx-state")?.textContent).toContain("tested today 14:30 · took 2.4 s · 3 tools");
  });
});

describe("Test again with edits that are not saved", () => {
  const edited = { ...READY, name: "Postgres · Northwind prod 2" } as Connection;
  it("says Save and test, and saves the edits first, visibly, before it tests", async () => {
    const store = { list: [READY] };
    const fake = open(store, (command) => {
      if (command["type"] === "edit_connection") {
        store.list = [edited];
        return { ok: true, data: { connection: edited } };
      }
      return { ok: true, data: { connection: { ...edited, tested: { at: NOW, ok: true } }, gone: [] } };
    });
    await render(fake);
    const link = () => $$(".cx-state button")[0] as HTMLButtonElement;
    expect(link().textContent).toBe("Test again");
    await type(nameField() ?? ($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement), `${READY.name} 2`);
    expect(link().textContent).toBe("Save and test");
    await click(link());
    expect(commands(fake).map((command) => command["type"])).toEqual(["edit_connection", "test_connection"]);
    expect(commands(fake)[0]).toMatchObject({ name: "Postgres · Northwind prod 2" });
    expect(link().textContent).toBe("Test again");
  });

  it("shows Saving… while it saves and Testing… while it tests", async () => {
    const answers: Array<(reply: Reply) => void> = [];
    const store = { list: [READY] };
    const fake = open(store, () => new Promise<Reply>((resolve) => answers.push(resolve)));
    await render(fake);
    const link = () => $$(".cx-state button")[0] as HTMLButtonElement;
    await type($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement, "Renamed");
    await click(link());
    expect(link().textContent).toBe("Saving…");
    store.list = [{ ...READY, name: "Renamed" } as Connection];
    await act(async () => answers[0]!({ ok: true, data: { connection: { ...READY, name: "Renamed" } } }));
    expect(link().textContent).toBe("Testing…");
    await act(async () => answers[1]!({ ok: true, data: { connection: { ...READY, name: "Renamed" }, gone: [] } }));
    expect(link().textContent).toBe("Test again");
  });
});

describe("a draft and a running test", () => {
  const link = () => $$(".cx-state button")[0] as HTMLButtonElement;

  it("keeps Testing… until the test answers, and a setup change in between starts no second test", async () => {
    let answer: (reply: Reply) => void = () => undefined;
    const store = { list: [READY] };
    const fake = open(store, () => new Promise<Reply>((resolve) => (answer = resolve)));
    await render(fake);
    await click(link());
    expect(link().textContent).toBe("Testing…");
    expect(link().disabled).toBe(true);

    // The engine broadcasts setup_changed while the test runs; the list changes (a workflow stopped using the connection).
    store.list = [{ ...READY, usedBy: [] } as Connection];
    await render(fake, { ...withWorkflows } as Setup);
    expect(link().textContent).toBe("Testing…");
    expect(link().disabled).toBe(true);
    await click(link());
    expect(commands(fake).filter((command) => command["type"] === "test_connection")).toHaveLength(1);

    await act(async () => answer({ ok: true, data: { connection: store.list[0], gone: [] } }));
    expect(link().textContent).toBe("Test again");
    expect(link().disabled).toBe(false);
  });

  it("does not pull the user back when a test ends after they chose another connection", async () => {
    let answer: (reply: Reply) => void = () => undefined;
    const fake = open({ list: [READY, UNTESTED] }, () => new Promise<Reply>((resolve) => (answer = resolve)));
    await render(fake);
    await click(link());
    await click($$(".cx-row")[1]);
    expect($("form")?.getAttribute("aria-label")).toBe("Tickets · Northwind");
    await act(async () => answer({ ok: true, data: { connection: READY, gone: [] } }));
    expect($("form")?.getAttribute("aria-label")).toBe("Tickets · Northwind");
  });

  it("does not wipe a draft when an unrelated setup change comes in", async () => {
    const store = { list: [READY] };
    const fake = open(store);
    await render(fake);
    await type($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement, "Draft name");
    await click(button("Replace"));
    await type($$("input[type=password]")[0] as HTMLInputElement, "typed-but-not-saved");

    store.list = [{ ...READY, usedBy: [], ticked: ["query", "explain"] } as Connection];
    await render(fake, { ...withWorkflows } as Setup);
    expect(($$("input").find((el) => (el as HTMLInputElement).value === "Draft name") as HTMLInputElement | undefined)?.value).toBe("Draft name");
    expect(($$("input[type=password]")[0] as HTMLInputElement).value).toBe("typed-but-not-saved");
    expect(button("Save")?.hasAttribute("disabled")).toBe(false);
  });

  it("starts the form again from the record after its own save", async () => {
    const saved = { ...READY, name: "Saved name" } as Connection;
    const store = { list: [READY] };
    const fake = open(store, () => {
      store.list = [saved];
      return { ok: true, data: { connection: saved } };
    });
    await render(fake);
    await type($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement, "Saved name");
    await click(button("Save"));
    expect($("form")?.getAttribute("aria-label")).toBe("Saved name");
    expect(($$("input").find((el) => (el as HTMLInputElement).value === "Saved name") as HTMLInputElement).value).toBe("Saved name");
    expect(button("Save")?.hasAttribute("disabled")).toBe(true);
  });
});

describe("an edit that changes the server", () => {
  const warning = "Changing the command, URL or secrets clears the tool list and ticks";
  it("warns when a secret is added, not when only a value is replaced", async () => {
    await render(open({ list: [READY] }));
    await click(button("Replace"));
    await type($$("input[type=password]")[0] as HTMLInputElement, "new-value");
    expect(document.body.textContent).not.toContain(warning);
    await click(button("+ Add a secret"));
    await typeKeys("Name of the secret", "API_KEY");
    expect(document.body.textContent).toContain(warning);
  });

  it("warns before Save, not for a new name or for extra spaces in the command", async () => {
    await render(open({ list: [READY] }));
    await type($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement, "Other name");
    await type(byLabel("Command"), "  postgres-mcp   --database orders-api ");
    expect(document.body.textContent).not.toContain(warning);
    await type(byLabel("Command"), "postgres-mcp --database billing");
    expect(document.body.textContent).toContain(warning);
  });

  it("does not warn when there is no tool list to lose", async () => {
    await render(open({ list: [UNTESTED] }));
    await type(byLabel("URL"), "https://mcp.example.com/other");
    expect(document.body.textContent).not.toContain(warning);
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

  it("shows what the engine warns about after the save, and keeps the connection", async () => {
    const store = { list: [] as Connection[] };
    const added = connection({ id: "orders-pg", name: "Orders", transport: { kind: "stdio", command: "orders-mcp", args: ["postgresql://app:example@db.local/orders"], env: {}, secretEnv: [] } });
    const warning = "An argument holds a user name and password in a URL. It is saved as plain text.";
    const fake = open(store, (command) => {
      if (command["type"] === "add_connection") {
        store.list = [added];
        return { ok: true, data: { connection: added, warnings: [warning] } };
      }
      return { ok: true, data: { connection: added, gone: [] } };
    });
    await render(fake);
    await click(button("Add a connection"));
    await type($$("input").find((el) => el.getAttribute("type") === "text" && el.getAttribute("placeholder") === "e.g. Logs · prod") as HTMLInputElement, "Orders");
    await type(byLabel("Command"), "orders-mcp postgresql://app:example@db.local/orders");
    await click(button("Save and test"));
    expect(document.body.textContent).toContain(warning);
  });

  it("sends a secret once, from a password field, and keeps no trace of it", async () => {
    const MARKER = "marker-7f3a91c2-do-not-keep";
    const store = { list: [] as Connection[] };
    const added = connection({ id: "logs-prod", name: "Logs", transport: { kind: "stdio", command: "logs-mcp", args: [], env: {}, secretEnv: [{ name: "API_KEY", hasSecret: true }] } });
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    // Whether every password field was empty at the moment each command went out. Checked after the click:
    // an expect that throws inside the command would be caught by the form and show up as a problem line.
    const emptyAtSend: boolean[] = [];
    let refuse = true;
    const fake = open(store, (command) => {
      emptyAtSend.push($$("input[type=password]").every((el) => (el as HTMLInputElement).value === ""));
      if (command["type"] === "add_connection" && refuse) return { ok: false, error: { code: "secret_store_unavailable", message: "No keyring is running in this session." } };
      store.list = [added];
      return { ok: true, data: command["type"] === "add_connection" ? { connection: added } : { connection: added, gone: [] } };
    });
    await render(fake);
    await click(button("Add a connection"));
    await type(nameField(), "Logs");
    await type(byLabel("Command"), "logs-mcp");
    await click(button("+ Add a secret"));
    await typeKeys("Name of the secret", "API_KEY");
    const field = $$("input[type=password]")[0] as HTMLInputElement;
    expect(field.getAttribute("aria-label")).toBe("Value of API_KEY");
    await type(field, MARKER);

    await click(button("Save and test"));
    // The first command carried the value; the field is empty and the error text does not hold it.
    expect(JSON.stringify(commands(fake)[0])).toContain(MARKER);
    expect(commands(fake)[0]).toMatchObject({ secretNames: ["API_KEY"], secrets: { API_KEY: MARKER } });
    expect(emptyAtSend).toEqual([true]);
    expect($(".cx-problem")?.textContent).toContain("No keyring is running in this session.");
    traceless(MARKER, spies);

    // Typed again, accepted: after the command the page shows the saved word and nothing else.
    refuse = false;
    await type($$("input[type=password]")[0] as HTMLInputElement, MARKER);
    await click(button("Save and test"));
    expect(commands(fake).filter((command) => command["type"] === "add_connection")).toHaveLength(2);
    expect(emptyAtSend.every(Boolean)).toBe(true);
    traceless(MARKER, spies);
    expect($(".cx-secret-state")?.textContent).toContain("Saved in your keychain");
    expect($$("input[type=password]")).toHaveLength(0);
    spies.forEach((spy) => spy.mockRestore());
  });

  it("keeps the typed values, and sends nothing, when a secret name is one the engine would refuse", async () => {
    const MARKER = "marker-91b2-keep-me";
    const fake = open({ list: [] as Connection[] });
    await render(fake);
    await click(button("Add a connection"));
    await type(nameField(), "Logs");
    await type(byLabel("Command"), "logs-mcp");
    await click(button("+ Add a secret"));
    await typeKeys("Name of the secret", "api-key");
    await type($$("input[type=password]")[0] as HTMLInputElement, MARKER);
    await click(button("Save and test"));
    expect(commands(fake)).toEqual([]);
    expect($(".cx-problem")?.textContent).toContain("The secret name “api-key” must be an environment variable name");
    expect(($$("input[type=password]")[0] as HTMLInputElement).value).toBe(MARKER);
  });

  it("does not drop a typed value that has no name, and asks for a value when a name has none", async () => {
    const fake = open({ list: [] as Connection[] });
    await render(fake);
    await click(button("Add a connection"));
    await type(nameField(), "Logs");
    await type(byLabel("Command"), "logs-mcp");
    await click(button("+ Add a secret"));
    await type($$("input[type=password]")[0] as HTMLInputElement, "orphan-value");
    await click(button("Save and test"));
    expect($(".cx-problem")?.textContent).toContain("Name the secret you typed a value for.");
    expect(($$("input[type=password]")[0] as HTMLInputElement).value).toBe("orphan-value");
    await type($$("input[type=password]")[0] as HTMLInputElement, "");
    await typeKeys("Name of the secret", "API_KEY");
    await click(button("Save and test"));
    expect($(".cx-problem")?.textContent).toContain("Give a value for the secret “API_KEY”.");
    expect(commands(fake)).toEqual([]);
  });

  it("types a secret name one key at a time and keeps the same field", async () => {
    await render(open({ list: [] as Connection[] }));
    await click(button("Add a connection"));
    await click(button("+ Add a secret"));
    const before = byLabel("Name of the secret");
    await typeKeys("Name of the secret", "DATABASE_URL");
    expect(byLabel("Name of the secret")).toBe(before);
    expect(byLabel("Name of the secret")?.value).toBe("DATABASE_URL");
    expect($$("input[type=password]")[0]?.getAttribute("aria-label")).toBe("Value of DATABASE_URL");
  });
});

/** The marker is nowhere the page can show or log it. */
function traceless(marker: string, spies: ReturnType<typeof vi.spyOn>[]) {
  expect(container.innerHTML).not.toContain(marker);
  expect(document.body.textContent).not.toContain(marker);
  for (const input of $$("input")) expect((input as HTMLInputElement).value).not.toContain(marker);
  for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(marker);
}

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

  it("leaves no trace of a replacement value, and the field is empty when the command goes out", async () => {
    const MARKER = "marker-5d0e-replacement";
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const emptyAtSend: boolean[] = [];
    let refuse = true;
    const fake = open({ list: [READY] }, () => {
      emptyAtSend.push($$("input[type=password]").every((el) => (el as HTMLInputElement).value === ""));
      return refuse ? { ok: false, error: { code: "secret_store_unavailable", message: "No keyring is running in this session." } } : { ok: true, data: { connection: READY } };
    });
    await render(fake);
    await click(button("Replace"));
    await type($$("input[type=password]")[0] as HTMLInputElement, MARKER);
    await click(button("Save"));
    expect(commands(fake)[0]).toMatchObject({ secrets: { DATABASE_URL: MARKER } });
    expect(emptyAtSend).toEqual([true]);
    expect($(".cx-problem")?.textContent).toContain("No keyring is running");
    traceless(MARKER, spies);

    refuse = false;
    await type($$("input[type=password]")[0] as HTMLInputElement, MARKER);
    await click(button("Save"));
    expect(commands(fake)).toHaveLength(2);
    expect(emptyAtSend).toEqual([true, true]);
    traceless(MARKER, spies);
    expect($$("input[type=password]")).toHaveLength(0);
    spies.forEach((spy) => spy.mockRestore());
  });

  it("keeps the saved one when Replace is cancelled, and sends no value", async () => {
    const fake = open({ list: [READY] }, () => ({ ok: true, data: { connection: READY } }));
    await render(fake);
    await click(button("Replace"));
    await type($$("input[type=password]")[0] as HTMLInputElement, "never-sent");
    await click(button("Keep the saved one"));
    expect($$("input[type=password]")).toHaveLength(0);
    await type($$("input").find((el) => (el as HTMLInputElement).value === READY.name) as HTMLInputElement, "Other");
    await click(button("Save"));
    expect(commands(fake)[0]).not.toHaveProperty("secrets");
  });

  it("changes the secrets with the kind of server: a header has its own rows, and the saved environment secrets are said to be deleted", async () => {
    const fake = open({ list: [READY] }, () => ({ ok: true, data: { connection: READY } }));
    await render(fake);
    const kindButton = (word: string) => $$("[role=radio]").find((el) => el.textContent === word);
    await click(kindButton("URL"));
    expect($$(".cx-secret")).toHaveLength(0);
    expect($("[role=group][aria-label='Secrets']")?.textContent).toContain("The secrets saved for the command are deleted from your keychain when you save.");
    await type(byLabel("URL"), "https://mcp.example.com/db");
    await click(button("Save"));
    expect(commands(fake)[0]).toMatchObject({ type: "edit_connection", server: { transport: "http", url: "https://mcp.example.com/db" }, secretNames: [] });
    expect(commands(fake)[0]).not.toHaveProperty("secrets");
  });

  it("brings the saved secrets back when the kind is switched back", async () => {
    await render(open({ list: [READY] }));
    const kindButton = (word: string) => $$("[role=radio]").find((el) => el.textContent === word);
    await click(kindButton("URL"));
    await click(kindButton("Command"));
    expect($(".cx-secret")?.textContent).toContain("DATABASE_URL");
    expect($(".cx-secret")?.textContent).toContain("Saved in your keychain");
    expect(document.body.textContent).not.toContain("are deleted from your keychain");
    expect(button("Save")?.hasAttribute("disabled")).toBe(true);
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
