// @vitest-environment happy-dom
import type { AgentsListResult } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { App } from "../App.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { NOW, setup } from "../testing/sample.js";
import { planReport } from "../testing/usage.js";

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

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const render = (bridge: TokamaBridge) => act(async () => root.render(<App bridge={bridge} retryDelayMs={10} now={NOW} />));
const railButton = (label: RegExp) => $$(".rail button").find((button) => label.test(button.getAttribute("aria-label") ?? ""))!;
const rowNames = () => $$(".agent-row-name").map((el) => el.textContent);
const row = (name: string) => $$(".agent-row").find((el) => el.querySelector(".agent-row-name")?.textContent?.includes(name))!;
const type = (input: Element, value: string) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const LIST = {
  agents: [
    { id: "architect", name: "Architect", cliId: "claude-code", model: "opus", runsOn: "cloud", limits: { edit: false, shell: true, web: true }, icon: "compass", role: "Plan the change.", roleCut: false, replacesBuiltin: false, owner: { kind: "builtin" }, source: "builtin/architect.md" },
    { id: "builder", name: "Builder", cliId: "claude-code", model: "sonnet", runsOn: "cloud", limits: { edit: true, shell: true, web: true }, role: "Build it.", roleCut: false, replacesBuiltin: false, owner: { kind: "builtin" }, source: "builtin/builder.md" },
    { id: "reviewer", name: "Reviewer", cliId: "codex-cli", model: "gpt-5", runsOn: "cloud", limits: { edit: false, shell: true, web: true }, role: "Review <b>strictly</b>.\nSecond line.", roleCut: true, replacesBuiltin: true, owner: { kind: "personal" }, source: "agents/reviewer.md" },
    { id: "local", name: "Local investigator", cliId: "ollama", drivenBy: "claude-code", model: "qwen3-coder:30b", runsOn: "local", limits: { edit: false, shell: false, web: false }, role: "Look.", roleCut: false, replacesBuiltin: false, owner: { kind: "repo", repoId: "orders-api" }, source: "orders-api/.tokama/agents/local.md" },
  ],
  broken: [{ id: "scribe", owner: { kind: "personal" }, source: "agents/scribe.md", replacesBuiltin: false, problems: ["agents/scribe.md line 4: runs_on 'claud-code' isn't known. Did you mean claude-code?"] }],
  problems: ["agents/Bad Name.md: \"Bad Name\" isn't a valid agent id: use lowercase letters, digits and hyphens (at most 64)"],
} as unknown as AgentsListResult;

const withAgents = (reply: (n: number) => Reply = () => ({ ok: true, data: LIST })) => {
  let calls = 0;
  // A new setup object on every load, as the bridge delivers it.
  const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "agents_list" ? reply(++calls) : query.type === "setup" ? { ok: true, data: structuredClone(setup) } : undefined) });
  return { ...fake, calls: () => calls };
};

const open = async (fake: { bridge: TokamaBridge }) => {
  await render(fake.bridge);
  await click(railButton(/^Settings/));
};
const back = () => click($$("nav button").find((el) => el.textContent === "← Back"));

describe("Settings > Agents", () => {
  it("opens from the rail in place of the rail and the sidebar, with Agents as the current page and the tool's icon per agent", async () => {
    const fake = withAgents();
    await open(fake);
    expect($("nav.rail")).toBeNull();
    expect($('nav[aria-label="Settings"] [aria-current="page"]')?.textContent).toBe("Agents");
    expect(rowNames()).toEqual(["Architect", "Builder", "Reviewer", "Local investigator", "✕ brokenscribe"]);
    // An agent is its own icon in the grey ring and its name; its tool is its icon alone (Ollama has none: monogram and name) and the model is text below.
    expect($$(".agent-row-line").map((el) => el.textContent?.trim())).toEqual([
      "· opus",
      "· sonnet",
      "· gpt-5",
      "OL Ollama · qwen3-coder:30b no shell no web",
      "agents/scribe.md",
    ]);
    expect($$(".agent-row-line img").map((img) => img.getAttribute("alt"))).toEqual(["Claude Code", "Claude Code", "Codex CLI"]);
    expect($$(".agent-row .ag-ring")).toHaveLength(4);
    expect($$(".agent-row .backend-mono")).toHaveLength(1);
    expect(fake.query).toHaveBeenCalledWith({ type: "agents_list" });
    expect($(".agents img:not(.backend-mark), .agents svg image")).toBeNull();
  });

  it("shows an agent's record per model under Model, only for an agent with enough runs, and asks for usage only while Agents is open", async () => {
    const usageReply = { ok: true as const, data: { ...planReport, agentModels: [{ agentId: "reviewer", models: planReport.agentModels![1]!.models }] } };
    const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "agents_list" ? { ok: true, data: LIST } : query.type === "usage" ? usageReply : query.type === "setup" ? { ok: true, data: structuredClone(setup) } : undefined) });
    await open(fake);
    const usageQueries = () => fake.query.mock.calls.filter(([q]) => q.type === "usage").length;
    // Architect has no record: nothing is drawn under its model.
    expect($(".agent-record")).toBeNull();
    await click(row("Reviewer"));
    expect($(".agent-record .agents-note")?.textContent).toBe("This agent's record · last 90 days · models with 5 or more runs");
    expect($$(".agent-record-list li").map((li) => [...li.children].map((cell) => cell.textContent))).toEqual([["gpt-5", "21 runs", "100% first try", "~0.7% of weekly limit per run"]]);
    expect(usageQueries()).toBeGreaterThan(0);
    // Another page of Settings reads no usage.
    await click($$("nav button").find((el) => el.textContent === "Notifications"));
    const before = usageQueries();
    await click($$("nav button").find((el) => el.textContent === "Agents"));
    expect(usageQueries()).toBe(before + 1);
  });

  it("lists only the pages that work, by group, with no disabled entries", async () => {
    await open(withAgents());
    const nav = $('nav[aria-label="Settings"]')!;
    expect($$('nav[aria-label="Settings"] [role="group"]').map((group) => [group.getAttribute("aria-label"), [...group.querySelectorAll("button")].map((el) => el.textContent)])).toEqual([
      ["Personal", ["Notifications", "Diagnostics", "Privacy"]],
      ["Setup", ["Connections", "Repos", "Workflows", "Agents"]],
      ["Engine", ["AI CLIs"]],
    ]);
    expect(nav.querySelector('[aria-disabled="true"]')).toBeNull();
  });

  it("lists General first, above every group and outside any, with the sliders icon", async () => {
    await open(withAgents());
    const nav = $('nav[aria-label="Settings"]')!;
    const general = nav.querySelector<HTMLElement>(".settings-entry")!;
    expect(general.textContent).toBe("General");
    expect(general.closest('[role="group"]')).toBeNull();
    expect(general.querySelector("svg")?.classList.contains("lucide-sliders-horizontal")).toBe(true);
    expect(general.compareDocumentPosition(nav.querySelector('[role="group"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect($$('nav[aria-label="Settings"] [role="group"]').map((group) => group.getAttribute("aria-label"))).not.toContain("General");
  });

  it("opens General from the nav: the heading, the line and the AI suggestions box once; AI CLIs has no box", async () => {
    const fake = fakeBridge(CONNECTED, {
      reply: (query) =>
        query.type === "helpers"
          ? { ok: true, data: { enabled: true, pick: { cliId: "claude-code", name: "Claude Code", model: "haiku", runsOn: "cloud" }, helpers: [] } }
          : query.type === "setup"
            ? { ok: true, data: structuredClone(setup) }
            : undefined,
    });
    await open(fake);
    await click($$("nav button").find((el) => el.textContent === "General"));
    expect($("nav [aria-current='page']")?.textContent).toBe("General");
    expect($("section[aria-labelledby='general-heading'] h1")?.textContent).toBe("General");
    expect($(".general-intro")?.textContent).toBe("Settings that apply to every AI tool.");
    expect($$("section[aria-label='AI suggestions']")).toHaveLength(1);
    expect($$("[role=switch]")).toHaveLength(1);
    await click($$("nav button").find((el) => el.textContent === "AI CLIs"));
    expect($(".ai-clis")).not.toBeNull();
    expect($("section[aria-label='AI suggestions']")).toBeNull();
  });

  it("keeps the Privacy entry, with the Shield, on every Settings page, and opens the page", async () => {
    await open(withAgents());
    const pages = ["General", "Notifications", "Diagnostics", "Repos", "Workflows", "Agents", "AI CLIs", "Privacy"];
    for (const name of pages) {
      await click($$("nav button").find((el) => el.textContent === name));
      const privacy = $$("nav[aria-label='Settings'] .settings-entry").find((el) => el.textContent === "Privacy")!;
      expect(privacy.querySelector("svg")?.classList.contains("lucide-shield")).toBe(true);
      expect(privacy.getAttribute("aria-current") === "page").toBe(name === "Privacy");
    }
    expect($("section[aria-label='Privacy'] h1")?.textContent).toBe("Privacy");
  });

  it("opens the page a Privacy link names, and leaves Settings for About and Insights", async () => {
    await open(withAgents());
    await click($$("nav button").find((el) => el.textContent === "Privacy"));
    await click($$("section[aria-label='Privacy'] button").find((el) => el.textContent === "Settings › Repos"));
    expect($("nav [aria-current='page']")?.textContent).toBe("Repos");
    await click($$("nav button").find((el) => el.textContent === "Privacy"));
    await click($$("section[aria-label='Privacy'] button").find((el) => el.textContent === "About › Updates"));
    expect($("nav[aria-label='Settings']")).toBeNull();
    expect($(".about, [aria-label='About']")).not.toBeNull();
  });

  it("shows a decorative icon before the label of every nav entry, and the label is the name", async () => {
    await open(withAgents());
    const entries = $$("nav[aria-label='Settings'] .settings-entry");
    expect(entries.map((el) => el.textContent)).toEqual(["General", "Notifications", "Diagnostics", "Privacy", "Connections", "Repos", "Workflows", "Agents", "AI CLIs"]);
    for (const entry of entries) {
      const icon = entry.firstElementChild!;
      expect(icon.tagName.toLowerCase()).toBe("svg");
      expect(icon.getAttribute("aria-hidden")).toBe("true");
      expect(entry.querySelectorAll("svg")).toHaveLength(1);
    }
    // Each entry has its own drawing.
    expect(new Set(entries.map((el) => el.querySelector("svg")!.innerHTML)).size).toBe(entries.length);
  });

  it("shows the first agent's role, runs on, model, limits and source, and another one when picked", async () => {
    await open(withAgents());
    const detail = () => $(".agent-detail")!.textContent ?? "";
    expect($(".agent-head-text h2")?.textContent).toBe("Architect");
    expect(detail()).toContain("builtin/architect.md");
    expect(detail()).toContain("Plan the change.");
    expect(detail()).toContain("Read-only");
    expect(detail()).toContain("Built-in");

    await click(row("Reviewer"));
    expect($$(".agent-row").find((el) => el.getAttribute("aria-pressed") === "true")?.textContent).toContain("Reviewer");
    expect($(".agent-head-text h2")?.textContent).toBe("Reviewer");
    expect($(".agent-head-line")?.textContent?.trim()).toBe("· gpt-5 · cloud");
    expect($(".agent-head-line img")?.getAttribute("alt")).toBe("Codex CLI");
    expect(detail()).toContain("gpt-5");
    expect(detail()).toContain("Runs commands with your access");
    expect(detail()).toContain("Searches and opens web pages");
    expect(detail()).toContain("Your plan at the provider (cloud)");
    expect(detail()).toContain("Personal, replaces the built-in");
    expect(detail()).toContain("agents/reviewer.md");
    expect(detail()).toContain("The role is longer; only the start is shown.");

    await click(row("Local investigator"));
    expect(detail()).toContain("This agent runs a local model");
    expect(detail()).toContain("This machine; nothing leaves it");
    expect(detail()).toContain("Shared in orders-api");
  });

  it("renders the role as text, never as HTML", async () => {
    await open(withAgents());
    await click(row("Reviewer"));
    expect($(".agent-role")?.textContent).toBe("Review <b>strictly</b>.\nSecond line.");
    expect($(".agent-role b")).toBeNull();
  });

  it("shows a broken file with its problems, marked with a symbol and a word, and the other problems", async () => {
    await open(withAgents());
    expect(row("scribe").textContent).toContain("✕ broken");
    expect($(".agents-problems")?.textContent).toContain("Files that did not load");
    expect($(".agents-problems")?.textContent).toContain("Bad Name");
    await click(row("scribe"));
    expect($(".agent-head-text h2")?.textContent).toBe("scribe");
    expect($(".agent-broken-title")?.textContent).toBe("✕This file does not load");
    expect($$(".agent-problems li").map((el) => el.textContent)).toEqual(["agents/scribe.md line 4: runs_on 'claud-code' isn't known. Did you mean claude-code?"]);
    expect($(".agent-detail")?.textContent).toContain("agents/scribe.md");
  });

  it("filters the list, says when nothing matches, and offers no edit controls", async () => {
    await open(withAgents());
    const filter = $('input[aria-label="Filter agents"]')!;
    await type(filter, "opus");
    expect(rowNames()).toEqual(["Architect"]);
    await type(filter, "nothing like this");
    expect(rowNames()).toEqual([]);
    expect($(".agents-list-pane .placeholder")?.textContent).toBe("No agent matches");
    expect($(".agent-detail .placeholder")?.textContent).toBe("Select an agent");
    expect($$(".agent-detail input, .agent-detail textarea, .agent-detail select")).toEqual([]);
    expect($$(".agents button").map((el) => el.textContent)).not.toContain("Save");
  });

  it("says when there are no agents at all", async () => {
    await open(withAgents(() => ({ ok: true, data: { agents: [], broken: [], problems: [] } })));
    expect($(".agents-list-pane .placeholder")?.textContent).toBe("No agents");
  });

  it("shows a failed load with Retry, and loads again", async () => {
    const fake = withAgents((n) => (n === 1 ? { ok: false, error: { code: "internal", message: "the engine failed" } } : { ok: true, data: LIST }));
    await open(fake);
    expect($(".failure")?.textContent).toContain("Could not load the agents");
    expect($(".failure .detail")?.textContent).toBe("the engine failed");
    await click($(".failure .retry"));
    expect(fake.calls()).toBe(2);
    expect($(".failure")).toBeNull();
    expect(rowNames()).toHaveLength(5);
  });

  it("reads the agents again after a setup change", async () => {
    const fake = withAgents();
    await open(fake);
    expect(fake.calls()).toBe(1);
    await fake.pushEvent({ type: "setup_changed" });
    expect(fake.calls()).toBe(2);
  });

  it("goes back to the board with Back", async () => {
    await open(withAgents());
    await back();
    expect($(".settings")).toBeNull();
    expect($("nav.rail")).not.toBeNull();
  });
});
