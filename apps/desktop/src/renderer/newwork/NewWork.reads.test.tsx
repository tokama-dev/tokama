// @vitest-environment happy-dom
// "Also read" in New work: the field and its states, the line per repo, and what Start sends.
import type { Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokamaBridge } from "../../shared/bridge.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { setup as sample } from "../testing/sample.js";
import { NewWork, type NewWorkDraft, type NewWorkHandle, type NewWorkPrefill } from "./NewWork.js";
import { createRef } from "react";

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

const ask = { id: "builtin/ask", name: "Ask", icon: "circle-question", color: "sand", kind: "investigation", start: { needs: ["text", "repo"], askBeforeCloud: false, readsRepos: true }, warnings: [], connections: [], steps: [{ name: "Answer", stage: "working", agentId: "architect", data: "repo-and-diff" }] };
const repos = [
  { id: "orders-api", baseBranch: "main", checks: [], path: "~/code/orders-api" },
  { id: "payments-api", baseBranch: "main", checks: [] },
  { id: "inventory-service", baseBranch: "develop", checks: [] },
  { id: "billing-web", baseBranch: "main", checks: [] },
  { id: "ledger-core", baseBranch: "main", checks: [], localOnly: true },
  { id: "old-reports", baseBranch: "main", checks: [], path: "~/src/old-reports", folder: "missing" },
];
const setupWith = (over: Record<string, unknown> = {}) => ({ ...sample, repos, workflows: [ask, ...sample.workflows], ...over }) as unknown as Setup;
const QUESTION = "Why does the customer name get cut at 40 characters?";

interface Mounted {
  readonly bridge: TokamaBridge;
  readonly command: ReturnType<typeof vi.fn>;
  readonly render: (setup: Setup) => Promise<void>;
  readonly onOpenRepos: ReturnType<typeof vi.fn>;
  readonly open: (prefill: NewWorkPrefill) => Promise<void>;
}
const mount = async (initial: Setup, commandReply?: (command: { type: string }) => Reply): Promise<Mounted> => {
  const fake = fakeBridge(CONNECTED, { commandReply: commandReply ?? (() => ({ ok: true, data: { itemId: "item_1a2b3c4d-0099-4a1b-8c1d-000000000099" } })), reply: (q) => (q.type === "suggest_workflow" ? { ok: true, data: { workflowId: null } } : undefined) });
  const handle = createRef<NewWorkHandle>();
  const onOpenRepos = vi.fn();
  const render = (setup: Setup) => act(async () => root.render(<NewWork ref={handle} bridge={fake.bridge} setup={setup} repoId="orders-api" onOpenRepos={onOpenRepos} onStarted={vi.fn()} />));
  await render(initial);
  await act(async () => handle.current?.open({ workflowId: "builtin/ask", text: QUESTION, sample: false }));
  const open = (prefill: NewWorkPrefill) => act(async () => handle.current?.open(prefill));
  return { bridge: fake.bridge, command: fake.bridge.command as unknown as ReturnType<typeof vi.fn>, render, onOpenRepos, open };
};

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const trigger = (label: string) => $$(".np-trigger").find((el) => el.querySelector(".np-trigger-label")?.textContent === label) as HTMLButtonElement;
const option = (name: string) => $$('[role="option"]').find((el) => el.querySelector(".ellipsis")?.textContent === name)!;
const start = () => $(".np-start") as HTMLButtonElement;
const reason = () => $(".np-reason")?.textContent;
const lines = () => $$(".np-read").map((el) => el.textContent);
const choose = async (...names: string[]) => {
  await click(trigger("Also read"));
  for (const name of names) await click(option(name));
  await act(async () => void document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
};
const pickWorkflow = async (name: string) => {
  await click(trigger("Workflow"));
  await click($$('[role="option"]').find((el) => el.textContent?.replace(/^✓/, "").startsWith(name)));
};

describe("Also read", () => {
  it("is empty for Ask, and sends nothing extra when nothing is picked", async () => {
    const { command } = await mount(setupWith());
    expect(trigger("Also read").textContent).toBe("Also readnone▾");
    expect(trigger("Also read").disabled).toBe(false);
    expect($(".np-reads")).toBeNull();
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: QUESTION });
  });

  it("lists the other repos with up to 2 picks, and says each one that cannot be picked and why", async () => {
    await mount(setupWith());
    await click(trigger("Also read"));
    expect($(".np-popup-head")?.textContent).toBe("Also read · up to 2" + "0 of 2 picked");
    expect($$('[role="option"]').map((el) => el.querySelector(".ellipsis")?.textContent)).toEqual(["payments-api", "inventory-service", "billing-web", "ledger-core", "old-reports"]);
    expect($(".np-popup-foot")?.textContent).toBe("The main repo, orders-api, is not in this list.");
    const why = (name: string) => option(name).querySelector(".np-why")?.textContent;
    expect(why("ledger-core")).toBe("refused: Repo set to Local AI only. Architect runs on Claude Code, so its code cannot be sent.");
    expect(why("old-reports")).toBe("warning: Folder not found: ~/src/old-reports. Fix in Settings › Repos");
    expect(option("ledger-core").getAttribute("aria-disabled")).toBe("true");
    // A repo that cannot be picked stays unpicked when clicked.
    await click(option("ledger-core"));
    expect(trigger("Also read").textContent).toBe("Also readnone▾");
  });

  it("picks 2, keeps the third in the list with 'remove one first', and shows a line per repo and what changes", async () => {
    await mount(setupWith());
    await choose("payments-api", "inventory-service");
    expect(trigger("Also read").textContent).toBe("Also read2 repos▾");
    expect(lines()).toEqual(["orders-apimain repocode the agent reads → Claude Code", "payments-apialso readcode the agent reads → Claude Code✕","inventory-servicealso readcode the agent reads → Claude Code✕"]);
    expect($(".np-read-changes")?.textContent).toBe("Changes nothing · Ask is read-only in all 3 repos");
    expect(reason()).toBe("");
    await click(trigger("Also read"));
    expect($(".np-popup-head")?.textContent).toContain("2 of 2 picked");
    expect(option("billing-web").querySelector(".np-why")?.textContent).toBe("full: 2 picked · remove one first");
    expect(option("payments-api").getAttribute("aria-selected")).toBe("true");
  });

  it("removes a pick with the ✕ on its line", async () => {
    await mount(setupWith());
    await choose("payments-api", "inventory-service");
    await click($('[aria-label="Remove payments-api"]'));
    expect(trigger("Also read").textContent).toBe("Also readinventory-service▾");
    expect(lines()).toHaveLength(2);
  });

  it("sends the picks with Start", async () => {
    const { command } = await mount(setupWith());
    await choose("payments-api", "inventory-service");
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], readRepoIds: ["payments-api", "inventory-service"], text: QUESTION });
  });

  it("is off for a workflow that changes code, says why, keeps the picks and does not send them; Ask brings them back", async () => {
    const { command } = await mount(setupWith());
    await choose("payments-api", "inventory-service");
    await pickWorkflow("Plan and build");
    expect(trigger("Also read").disabled).toBe(true);
    expect(trigger("Also read").textContent).toBe("Also readoff▾");
    expect($(".np-reads-off")?.textContent).toBe("Also read is for workflows that only read. Plan and build changes code, and works in one repo. payments-api and inventory-service will not be read. Switching back to a workflow that only reads brings them back.");
    expect($(".np-reads")).toBeNull();
    await pickWorkflow("Ask");
    expect(trigger("Also read").textContent).toBe("Also read2 repos▾");
    expect(lines()).toHaveLength(3);
    await pickWorkflow("Plan and build");
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/plan-and-build", repoIds: ["orders-api"], text: QUESTION });
  });

  it("offers Also read for a read-only workflow other than Ask, and sends the picks", async () => {
    // The sample's Review code runs on a reviewer that is not on Claude Code, which refuses reads for its own reason; this one runs on Claude Code.
    const review = { ...ask, id: "builtin/review-only", name: "Review code" };
    const { command } = await mount(setupWith({ workflows: [ask, review, ...sample.workflows.filter((workflow) => workflow.id !== review.id)] }));
    await pickWorkflow("Review code");
    expect($(".np-reads-off")).toBeNull();
    expect(trigger("Also read").disabled).toBe(false);
    await choose("payments-api");
    await click(start());
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/review-only", repoIds: ["orders-api"], readRepoIds: ["payments-api"], text: QUESTION });
  });

  it("says a workflow that does not mark itself as only reading works in one repo, without 'changes code' for a read-only kind", async () => {
    const noReads = { ...ask, id: "orders-api/notes", name: "Notes", start: { needs: ["text", "repo"], askBeforeCloud: false } };
    await mount(setupWith({ workflows: [ask, noReads, ...sample.workflows] }));
    await pickWorkflow("Notes");
    expect(trigger("Also read").disabled).toBe(true);
    expect($(".np-reads-off")?.textContent).toBe("Also read is for workflows that only read. Notes works in one repo.");
  });

  it("drops a pick when the same repo is chosen as Repo", async () => {
    await mount(setupWith());
    await choose("payments-api");
    await click(trigger("Repos"));
    await click(option("orders-api"));
    await click(option("payments-api"));
    expect($$(".np-trigger-label").map((el) => el.nextElementSibling?.textContent)).toContain("payments-api");
    expect(trigger("Also read").textContent).toBe("Also readnone▾");
    expect($(".np-reads")).toBeNull();
  });

  it("refuses Start for a picked repo whose folder is gone, with the way out, and starts with the rest after Remove", async () => {
    const { command, render } = await mount(setupWith());
    await choose("payments-api", "inventory-service");
    // The folder of a picked repo goes while the form is open.
    await render(setupWith({ repos: repos.map((repo) => (repo.id === "inventory-service" ? { ...repo, path: "~/src/inventory-service", folder: "missing" } : repo)) }));
    expect(start().disabled).toBe(true);
    expect(reason()).toBe("Fix or remove inventory-service to start.");
    expect($$(".np-read")[2]?.textContent).toContain("!warning Folder not found: ~/src/inventory-service.");
    expect($(".np-way")?.textContent).toBe("Remove inventory-service, or set its new folder in Settings › Repos");
    const remove = $(".np-remove-start") as HTMLButtonElement;
    expect(remove.textContent).toBe("Remove and start with 2 repos");
    await click(remove);
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], readRepoIds: ["payments-api"], text: QUESTION });
  });

  it("refuses a repo that stays on this computer, and 'Remove and start with 1 repo' sends no read repo", async () => {
    const { command, render } = await mount(setupWith());
    await choose("payments-api");
    await render(setupWith({ repos: repos.map((repo) => (repo.id === "payments-api" ? { ...repo, localOnly: true } : repo)) }));
    expect($$(".np-read")[1]?.textContent).toContain("✕refused Local AI only: its code may not go to Claude Code");
    expect($(".np-way")?.textContent).toBe("Architect runs on Claude Code, in the cloud. Remove payments-api, or give Ask an agent that runs on this computer.");
    await click($(".np-remove-start"));
    expect(command).toHaveBeenCalledWith({ type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], text: QUESTION });
  });

  it("offers no 'Remove and start' while the agent is not on Claude Code, also when a picked folder is gone", async () => {
    const codex = setupWith({ agents: sample.agents.map((agent) => (agent.id === "architect" ? { ...agent, cliId: "codex-cli" } : agent)) });
    const { command, render } = await mount(codex);
    await choose("payments-api", "inventory-service");
    await render({ ...codex, repos: repos.map((repo) => (repo.id === "inventory-service" ? { ...repo, folder: "missing" } : repo)) } as unknown as Setup);
    expect(reason()).toBe("Ask reads other repos only on Claude Code for now: Architect runs on Codex CLI.");
    expect($(".np-remove-start")).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps what was typed and picked when the form goes away, as it does for 'Fix in Settings › Repos'", async () => {
    let held: NewWorkDraft | undefined;
    const fake = fakeBridge(CONNECTED, { reply: (q) => (q.type === "suggest_workflow" ? { ok: true, data: { workflowId: null } } : undefined) });
    // A form that held nothing hands over nothing.
    await act(async () => root.render(<NewWork bridge={fake.bridge} setup={setupWith()} repoId="orders-api" onStarted={vi.fn()} onDraft={(draft) => void (held = draft)} />));
    await act(async () => root.render(<div />));
    expect(held).toBeUndefined();
    // A form with text and picks hands them over and opens with them again.
    const draft: NewWorkDraft = { text: QUESTION, sample: undefined, picked: "builtin/ask", picks: ["orders-api"], reads: ["payments-api"] };
    await act(async () => root.render(<NewWork bridge={fake.bridge} setup={setupWith()} repoId="orders-api" onStarted={vi.fn()} draft={draft} onDraft={(next) => void (held = next)} />));
    expect((container.querySelector(".np-text") as HTMLTextAreaElement).value).toBe(QUESTION);
    expect(trigger("Also read").textContent).toBe("Also readpayments-api▾");
    await act(async () => root.render(<div />));
    expect(held).toEqual(draft);
  });

  it("refuses an agent that is not on Claude Code with no repo to remove", async () => {
    await mount(setupWith({ agents: sample.agents.map((agent) => (agent.id === "architect" ? { ...agent, cliId: "codex-cli" } : agent)) }));
    await choose("payments-api");
    expect(reason()).toBe("Ask reads other repos only on Claude Code for now: Architect runs on Codex CLI.");
    expect($(".np-remove-start")).toBeNull();
    expect(start().disabled).toBe(true);
  });

  it("shows the engine's refusal of a repo, and Remove starts with the repos it did not name", async () => {
    const replies: Reply[] = [{ ok: false, error: { code: "read_repo_unusable", message: "inventory-service cannot be read now: its base branch has no commit." } }, { ok: true, data: { itemId: "item_1a2b3c4d-0099-4a1b-8c1d-000000000099" } }];
    const { command } = await mount(setupWith(), () => replies.shift()!);
    await choose("payments-api", "inventory-service");
    await click(start());
    expect($(".np-reads[role=alert]")?.textContent).toBe("✕failed inventory-service cannot be read now: its base branch has no commit.Remove and start with 2 repos");
    expect($(".np-error")).toBeNull();
    await click($(".np-reads[role=alert] .np-remove-start"));
    expect(command).toHaveBeenLastCalledWith({ type: "start_item", workflowId: "builtin/ask", repoIds: ["orders-api"], readRepoIds: ["payments-api"], text: QUESTION });
  });

  it("drops the engine's refusal once the picks change", async () => {
    const { command } = await mount(setupWith(), () => ({ ok: false, error: { code: "read_repo_local_only", message: "payments-api keeps its code on this machine." } }));
    await choose("payments-api");
    await click(start());
    expect($(".np-reads[role=alert]")).not.toBeNull();
    await click($('[aria-label="Remove payments-api"]'));
    expect($(".np-reads[role=alert]")).toBeNull();
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("shows other engine errors as the one error line", async () => {
    await mount(setupWith(), () => ({ ok: false, error: { code: "too_many_reads", message: "An item reads at most 2 more repos; 3 were given." } }));
    await choose("payments-api");
    await click(start());
    expect($(".np-error")?.textContent).toBe("✕Could not start the work: An item reads at most 2 more repos; 3 were given.");
    expect($(".np-reads[role=alert]")).toBeNull();
  });

  it("leaves Repo empty, clears Also read and focuses Repo when work starts from an answer that read several repos", async () => {
    const { open } = await mount(setupWith());
    await choose("payments-api");
    expect(trigger("Repos").textContent).toBe("Reposorders-api▾");
    await open({ text: "Fix it", sample: false, noRepo: true });
    expect(trigger("Repos").textContent).toBe("ReposChoose…▾");
    expect(trigger("Also read").textContent).toBe("Also readnone▾");
    expect(reason()).toBe("Choose one repo");
    expect(document.activeElement).toBe(trigger("Repos"));
  });

  it("runs the Settings link of a blocked repo with Enter in the search field", async () => {
    const { onOpenRepos } = await mount(setupWith());
    await click(trigger("Also read"));
    const search = $(".np-search") as HTMLInputElement;
    await act(async () => void search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    expect(onOpenRepos).not.toHaveBeenCalled();
    // old-reports is the fifth option; Enter on the others picks, on this one it follows the link.
    for (let step = 0; step < 3; step++) await act(async () => void search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    await act(async () => void search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onOpenRepos).toHaveBeenCalledTimes(1);
  });

  it("offers a link to Settings › Repos for a missing folder", async () => {
    const { onOpenRepos } = await mount(setupWith());
    await click(trigger("Also read"));
    await click(option("old-reports").querySelector("button"));
    expect(onOpenRepos).toHaveBeenCalledTimes(1);
  });

  it("renders repo names as text", async () => {
    await mount(setupWith({ repos: [...repos, { id: "x", baseBranch: "main", checks: [], path: "<img src=x onerror=alert(1)>", folder: "missing" }] }));
    await click(trigger("Also read"));
    expect($(".np-popup img")).toBeNull();
    expect(option("x").querySelector(".np-why")?.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});
