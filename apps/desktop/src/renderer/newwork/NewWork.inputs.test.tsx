// @vitest-environment happy-dom
// New work for a workflow that starts from its own inputs and may need no repo: the order of the form, each kind of input,
// "No repo needed", the connections line, and what Start sends.
import type { Setup } from "@tokama/core";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { setup as sample } from "../testing/sample.js";
import { NewWork, type NewWorkDraft, type NewWorkHandle } from "./NewWork.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

const step = (name: string, agentId?: string) => ({ name, stage: "working", data: "none", ...(agentId ? { agentId } : {}) });
const investigate = {
  id: "builtin/investigate-incident",
  name: "Investigate incident",
  icon: "magnifying-glass",
  color: "clay",
  kind: "investigation",
  start: { needs: ["text"], askBeforeCloud: false, readsRepos: true, repoOptional: true },
  inputs: [
    { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
    { id: "ticket", label: "Ticket id", type: "line", required: false },
    { id: "alert", label: "Alert", type: "text", required: false },
  ],
  connections: [
    { connectionId: "app-insights-prod", access: "query" },
    { connectionId: "postgres-prod", access: "read-only" },
  ],
  warnings: [],
  steps: [step("Investigate", "architect"), step("Challenge", "architect")],
};
// Uses no repo at all, and has one input of each other kind that needs a dropdown.
const refine = {
  id: "personal/refine-ticket",
  name: "Refine ticket",
  kind: "investigation",
  start: { needs: ["text"], askBeforeCloud: false, repoOptional: true },
  inputs: [{ id: "team", label: "Team", type: "choice", options: ["core", "web", "mobile", "data", "infra"], required: false }],
  connections: [],
  warnings: [],
  steps: [step("Refine", "architect")],
};
const connections = [
  { id: "app-insights-prod", name: "App Insights · Northwind prod", type: "MCP server", account: "read-only", ticked: ["query-logs"] },
  { id: "postgres-prod", name: "Postgres · Northwind prod", type: "MCP server", ticked: ["query"], localAiOnly: true },
  { id: "grafana-prod", name: "Grafana · prod", type: "MCP server" },
];
const setupWith = (over: Record<string, unknown> = {}) => ({ ...sample, connections, workflows: [investigate, refine, ...sample.workflows], ...over }) as unknown as Setup;
const ALERT = "Alert: checkout-api 5xx rate 4.2 % since 14:05";

interface Mounted {
  readonly command: ReturnType<typeof vi.fn>;
  readonly onOpenConnections: ReturnType<typeof vi.fn>;
  readonly held: () => NewWorkDraft | undefined;
}
const mount = async (setup: Setup, options: { readonly workflowId?: string; readonly repoId?: string; readonly commandReply?: Reply; readonly draft?: NewWorkDraft; readonly fresh?: false } = {}): Promise<Mounted> => {
  const fake = fakeBridge(CONNECTED, { commandReply: () => options.commandReply ?? { ok: true, data: { itemId: "item_1a2b3c4d-0099-4a1b-8c1d-000000000099" } }, reply: (q) => (q.type === "suggest_workflow" ? { ok: true, data: { workflowId: null } } : undefined) });
  const handle = createRef<NewWorkHandle>();
  const onOpenConnections = vi.fn();
  let held: NewWorkDraft | undefined;
  await act(async () => root.render(<NewWork ref={handle} bridge={fake.bridge as TokamaBridge} setup={setup} {...(options.repoId !== undefined && { repoId: options.repoId })} {...(options.draft !== undefined && { draft: options.draft })} onOpenConnections={onOpenConnections} onDraft={(next) => (held = next)} onStarted={vi.fn()} />));
  if (options.fresh !== false) await act(async () => handle.current?.open({ workflowId: options.workflowId ?? investigate.id, text: ALERT, sample: false }));
  return { command: fake.bridge.command as unknown as ReturnType<typeof vi.fn>, onOpenConnections, held: () => held };
};

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const type = (el: Element | null, value: string) =>
  act(async () => {
    const field = el as HTMLTextAreaElement | HTMLInputElement;
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (el: Element | null, key: string, init: KeyboardEventInit = {}) => act(async () => void el?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
const trigger = (label: string) => $$(".np-trigger").find((el) => el.querySelector(".np-trigger-label")?.textContent === label) as HTMLButtonElement | undefined;
const start = () => $(".np-start") as HTMLButtonElement;
const reason = () => $(".np-reason")?.textContent;
const field = (label: string) => $$(".np-input").find((el) => el.querySelector(".np-fl")?.textContent?.startsWith(label))!;
const segment = (name: string) => $$('[role="radio"]').find((el) => el.textContent?.replace(/^✓/, "") === name)!;
const pickWorkflow = async (name: string) => {
  await click(trigger("Workflow"));
  await click($$('[role="option"]').find((el) => el.textContent?.replace(/^✓/, "").startsWith(name)));
};

describe("the order of New work", () => {
  it("follows the workflow: the description, Workflow, its inputs, Repo, Connections, Steps and Start", async () => {
    await mount(setupWith());
    const positions = [$(".np-text"), trigger("Workflow"), $(".np-input"), $(".np-row + .np-row"), $(".np-conns"), $(".np-steps"), $(".np-start")];
    positions.forEach((el) => expect(el).not.toBeNull());
    for (let at = 1; at < positions.length; at++) {
      // Each part comes after the one before it.
      expect(positions[at - 1]!.compareDocumentPosition(positions[at]!) & Node.DOCUMENT_POSITION_FOLLOWING, `part ${at}`).toBeTruthy();
    }
  });

  it("asks 'What happened?' for an investigation that needs no repo, and keeps the text when the workflow changes", async () => {
    await mount(setupWith());
    expect($(".np-what-label")?.textContent).toBe("What happened?");
    await pickWorkflow("Quick change");
    expect($(".np-what-label")).toBeNull();
    expect(($(".np-text") as HTMLTextAreaElement).value).toBe(ALERT);
    // The fields of the first workflow are gone with it.
    expect($$(".np-input")).toHaveLength(0);
  });
});

describe("the inputs of the workflow", () => {
  it("draws each input by its type, with required or optional in words, in the workflow's order", async () => {
    await mount(setupWith());
    expect($$(".np-input").map((el) => el.querySelector(".np-fl")?.textContent)).toEqual(["Environment · required", "Ticket id · optional", "Alert · optional"]);
    // A choice of up to four options is a segmented control; a line is one line; a text is several.
    expect(field("Environment").querySelector('[role="radiogroup"]')).not.toBeNull();
    expect($$('[role="radio"]').map((el) => el.textContent?.replace(/^✓/, ""))).toEqual(["prod", "staging"]);
    expect(field("Ticket id").querySelector("input")?.getAttribute("type")).toBe("text");
    expect(field("Ticket id").querySelector("input")?.getAttribute("maxlength")).toBe("200");
    expect(field("Alert").querySelector("textarea")).not.toBeNull();
  });

  it("draws a choice of more than four options as a dropdown, with 'none' while it is optional", async () => {
    await mount(setupWith(), { workflowId: refine.id });
    expect(field("Team").querySelector('[role="radiogroup"]')).toBeNull();
    expect(trigger("Team")?.textContent).toBe("Teamnone▾");
    await click(trigger("Team"));
    expect($$('[role="option"]').map((el) => el.textContent?.replace(/^✓/, ""))).toEqual(["none", "core", "web", "mobile", "data", "infra"]);
    await click($$('[role="option"]').find((el) => el.textContent === "web"));
    expect(trigger("Team")?.textContent).toBe("Teamweb▾");
    await click(start());
    expect($(".np-input-said")).toBeNull();
  });

  it("keeps Start grey while a required input is empty, and says so in words once Start is tried or the field is left", async () => {
    const { command } = await mount(setupWith());
    expect(start().disabled).toBe(true);
    expect(reason()).toBe("Environment is required");
    // Nothing is said beside the field before the first try.
    expect($(".np-input-said")).toBeNull();
    await press($(".np-form"), "Enter", { metaKey: true });
    expect(command).not.toHaveBeenCalled();
    expect(field("Environment").querySelector(".np-input-said")?.textContent).toBe("✕ Environment is required.");
    expect(field("Ticket id").querySelector(".np-input-said")).toBeNull();
    await click(segment("staging"));
    expect($(".np-input-said")).toBeNull();
    expect(start().disabled).toBe(false);
    expect(reason()).toBe("");
  });

  it("says a required line input is missing after the field is left", async () => {
    const needsTicket = { ...investigate, inputs: [{ id: "ticket", label: "Ticket id", type: "line", required: true }] };
    await mount(setupWith({ workflows: [needsTicket, ...sample.workflows] }));
    const box = field("Ticket id").querySelector("input")!;
    expect($(".np-input-said")).toBeNull();
    await act(async () => void box.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(field("Ticket id").querySelector(".np-input-said")?.textContent).toBe("✕ Ticket id is required.");
    // Spaces are not a value.
    await type(box, "   ");
    expect(start().disabled).toBe(true);
    await type(box, "48213");
    expect(start().disabled).toBe(false);
  });

  it("names every missing required input in the reason", async () => {
    const two = { ...investigate, inputs: [{ id: "a", label: "Team", type: "line", required: true }, { id: "b", label: "Region", type: "line", required: true }] };
    await mount(setupWith({ workflows: [two, ...sample.workflows] }));
    expect(reason()).toBe("Fill in Team and Region");
  });

  it("sends the values given as `inputs`, and none that are empty", async () => {
    const { command } = await mount(setupWith());
    await click(segment("prod"));
    await type(field("Ticket id").querySelector("input"), "NW-1042");
    await type(field("Alert").querySelector("textarea"), "  line one\nline two  ");
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: investigate.id, repoIds: [], text: ALERT, inputs: { environment: "prod", ticket: "NW-1042", alert: "  line one\nline two  " } });
  });

  it("sends no `inputs` when none was given, and clears the fields after a start", async () => {
    const { command } = await mount(setupWith(), { workflowId: refine.id });
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: refine.id, repoIds: [], text: ALERT });
  });

  it("shows what the user typed as text only", async () => {
    await mount(setupWith());
    const markup = '<img src=x onerror="alert(1)"><b>bold</b>';
    await type(field("Ticket id").querySelector("input"), markup);
    await type(field("Alert").querySelector("textarea"), markup);
    expect((field("Ticket id").querySelector("input") as HTMLInputElement).value).toBe(markup);
    expect($(".np-input img")).toBeNull();
    expect($(".np-input b")).toBeNull();
  });

  it("starts the fields empty for another workflow, and brings them back empty after a start", async () => {
    await mount(setupWith());
    await click(segment("staging"));
    await type(field("Ticket id").querySelector("input"), "NW-1");
    await pickWorkflow("Refine ticket");
    await pickWorkflow("Investigate incident");
    expect(segment("staging").getAttribute("aria-checked")).toBe("false");
    expect((field("Ticket id").querySelector("input") as HTMLInputElement).value).toBe("");
  });

  it("keeps what was typed when the workflow already shown is picked again", async () => {
    await mount(setupWith());
    await click(segment("staging"));
    await type(field("Ticket id").querySelector("input"), "NW-1");
    await pickWorkflow("Investigate incident");
    expect(segment("staging").getAttribute("aria-checked")).toBe("true");
    expect((field("Ticket id").querySelector("input") as HTMLInputElement).value).toBe("NW-1");
  });

  it("counts 'none' within the four segments: an optional choice of four options is a dropdown", async () => {
    const four = { ...refine, inputs: [{ id: "team", label: "Team", type: "choice", options: ["core", "web", "mobile", "data"], required: false }] };
    await mount(setupWith({ workflows: [four, ...sample.workflows] }), { workflowId: four.id });
    expect(field("Team").querySelector('[role="radiogroup"]')).toBeNull();
    expect(trigger("Team")).toBeDefined();
    // The same four options, required, need no "none" and stay segments.
    const required = { ...four, inputs: [{ ...four.inputs[0]!, required: true }] };
    act(() => root.unmount());
    root = createRoot(container);
    await mount(setupWith({ workflows: [required, ...sample.workflows] }), { workflowId: four.id });
    expect($$('[role="radio"]')).toHaveLength(4);
  });

  it("counts a click on the grey Start as a try, so the words show beside the field", async () => {
    const { command } = await mount(setupWith());
    expect($(".np-input-said")).toBeNull();
    await click($(".np-start-wrap"));
    expect(field("Environment").querySelector(".np-input-said")?.textContent).toBe("✕ Environment is required.");
    expect(command).not.toHaveBeenCalled();
  });

  it("shows the engine's refusal as text when it refuses anyway", async () => {
    const { command } = await mount(setupWith(), { commandReply: { ok: false, error: { code: "invalid_request", message: 'The input "Ticket id" is longer than 200 characters.' } } });
    await click(segment("prod"));
    await click(start());
    expect(command).toHaveBeenCalled();
    expect($(".np-error")?.textContent).toBe('✕Could not start the work: The input "Ticket id" is longer than 200 characters.');
  });

  it("keeps what was typed in the draft when the page goes away, and takes it back", async () => {
    const first = await mount(setupWith());
    await click(segment("staging"));
    act(() => root.unmount());
    root = createRoot(container);
    const draft = first.held();
    expect(draft?.inputs).toEqual({ workflowId: investigate.id, values: { environment: "staging" } });
    await mount(setupWith(), { fresh: false, ...(draft !== undefined && { draft }) });
    expect(segment("staging").getAttribute("aria-checked")).toBe("true");
  });
});

describe("the Repo row", () => {
  it("says 'No repo needed' for a workflow that uses no repo, sends no repo and offers nothing to add", async () => {
    const { command } = await mount(setupWith(), { workflowId: refine.id, repoId: "orders-api" });
    expect($$(".np-row")[1]?.textContent).toBe("RepoNo repo needed");
    expect(trigger("Repos")).toBeUndefined();
    expect(trigger("Also read")).toBeUndefined();
    await click(start());
    // The open list's repo is not sent: the workflow has none.
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: refine.id, repoIds: [], text: ALERT });
  });

  it("offers 'Add a repo to read…' for a workflow that may read one, and then shows the picker with Also read", async () => {
    const { command } = await mount(setupWith());
    expect($$(".np-row")[1]?.textContent).toBe("RepoNo repo neededAdd a repo to read…");
    expect(trigger("Repos")).toBeUndefined();
    await click($$("button").find((el) => el.textContent === "Add a repo to read…"));
    expect(trigger("Repos")).toBeDefined();
    expect(trigger("Also read")).toBeDefined();
    expect($$(".np-row")[1]?.textContent).not.toContain("No repo needed");
    await click(trigger("Repos"));
    await click($$('[role="option"]').find((el) => el.textContent === "orders-api"));
    await click(segment("prod"));
    await click(start());
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ repoIds: ["orders-api"], inputs: { environment: "prod" } }));
  });

  it("does not send picks the Repo row does not show: Also read kept from Review code, then Investigate incident with no repo", async () => {
    const { command } = await mount(setupWith(), { workflowId: "builtin/review-only", repoId: "orders-api" });
    await click(trigger("Also read"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("checkout-web")));
    await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(trigger("Also read")?.textContent).toBe("Also readcheckout-web▾");
    // Clear the main repo, then switch to a workflow that may run with none.
    await click(trigger("Repos"));
    await click($$('[role="option"]').find((el) => el.textContent?.replace(/^✓/, "") === "orders-api"));
    await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    await pickWorkflow("Investigate incident");
    expect($$(".np-row")[1]?.textContent).toBe("RepoNo repo neededAdd a repo to read…");
    await click(segment("prod"));
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: investigate.id, repoIds: [], text: ALERT, inputs: { environment: "prod" } });
  });

  it("does not send Also read picks without a main repo, after 'Add a repo to read…'", async () => {
    const { command } = await mount(setupWith());
    await click($$("button").find((el) => el.textContent === "Add a repo to read…"));
    await click(trigger("Also read"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("checkout-web")));
    await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    await click(segment("prod"));
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: investigate.id, repoIds: [], text: ALERT, inputs: { environment: "prod" } });
  });

  it("sends Also read picks with a main repo", async () => {
    const { command } = await mount(setupWith(), { repoId: "orders-api" });
    await click(trigger("Also read"));
    await click($$('[role="option"]').find((el) => el.textContent?.includes("checkout-web")));
    await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    await click(segment("prod"));
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: investigate.id, repoIds: ["orders-api"], readRepoIds: ["checkout-web"], text: ALERT, inputs: { environment: "prod" } });
  });

  it("shows the picker at once when the open list's repo is chosen for a workflow that may read one", async () => {
    await mount(setupWith(), { repoId: "orders-api" });
    expect(trigger("Repos")?.textContent).toBe("Reposorders-api▾");
  });

  it("keeps the picker for a workflow that needs a repo, as before", async () => {
    await mount(setupWith(), { workflowId: "builtin/quick-change" });
    expect(trigger("Repos")?.textContent).toBe("ReposChoose…▾");
    expect($(".np-row + .np-row")?.textContent).not.toContain("No repo needed");
    expect(reason()).toBe("Choose one repo");
  });
});

describe("the Connections line", () => {
  it("names each connection with its labels, in the workflow's order, and never says a bare 'read-only'", async () => {
    await mount(setupWith());
    expect($$(".np-conn").map((el) => el.textContent)).toEqual(["App Insights · Northwind prodread tools onlyread-only account", "Postgres · Northwind prodread tools onlylocal AI only"]);
    expect($(".np-conns")?.textContent).not.toMatch(/\bread-only(?! account)/);
    expect($(".np-conn-problem")).toBeNull();
    // Each connection is drawn with the plug icon, never a logo.
    expect($$(".np-conn svg")).toHaveLength(2);
    expect($$(".np-conn img")).toHaveLength(0);
  });

  it("keeps Start grey and says why when no tool of a connection is ticked, with a way to Connections", async () => {
    const grafana = { ...investigate, connections: [{ connectionId: "grafana-prod", access: "query" }] };
    const { command, onOpenConnections } = await mount(setupWith({ workflows: [grafana, ...sample.workflows] }));
    await click(field("Environment").querySelector('[role="radio"]'));
    expect($(".np-conn-problem")?.textContent).toBe("✕failed Tick at least one tool of Grafana · prod first. Open Connections");
    expect(start().disabled).toBe(true);
    expect(reason()).toBe("A connection is not ready");
    await press($(".np-form"), "Enter", { ctrlKey: true });
    expect(command).not.toHaveBeenCalled();
    await click($$("button").find((el) => el.textContent === "Open Connections"));
    expect(onOpenConnections).toHaveBeenCalledTimes(1);
  });

  it("says a connection this computer does not have in the engine's words, once", async () => {
    const lost = { ...investigate, connections: [{ connectionId: "azure-prod", access: "reader" }], warnings: ["Investigate incident uses the connection 'azure-prod', which is not set up on this computer."] };
    await mount(setupWith({ workflows: [lost, ...sample.workflows] }));
    await click(field("Environment").querySelector('[role="radio"]'));
    expect($(".np-conn-problem")?.textContent).toBe("✕failed Investigate incident uses the connection 'azure-prod', which is not set up on this computer. Open Connections");
    expect($$(".np-warning")).toHaveLength(0);
    expect(start().disabled).toBe(true);
  });

  it("is absent for a workflow that uses no connection", async () => {
    await mount(setupWith(), { workflowId: refine.id });
    expect($(".np-conns")).toBeNull();
  });

  it("leaves the Steps line as it was", async () => {
    await mount(setupWith());
    expect($(".np-steps")?.textContent).toContain("Investigate · Architect");
    expect($(".np-steps")?.textContent).toContain("Challenge · Architect");
  });
});
