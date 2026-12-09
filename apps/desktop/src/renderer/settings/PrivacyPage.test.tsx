// @vitest-environment happy-dom
import type { DiagnosticsSettings, Setup } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SharingAnswerResult, SharingInfo } from "../../shared/bridge.js";
import type { UpdateState } from "../../shared/update.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { NOW, setup as sampleSetup } from "../testing/sample.js";
import { PrivacyPage } from "./PrivacyPage.js";
import { GROUPS } from "./privacyFacts.js";
import type { Target } from "./privacyState.js";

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
  document.querySelectorAll("dialog").forEach((dialog) => dialog.remove());
});

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (name: string | RegExp) => [...document.querySelectorAll("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent ?? ""))) as HTMLButtonElement | undefined;
const ID = "support_3f9a2c1e-7b40-4d18-9e55-0c6d1a82f4b7";
const WITH_TOOL = { ...sampleSetup, health: { ...sampleSetup.health, clis: [{ cliId: "claude-code", installed: true, loggedIn: true }] } } as unknown as Setup;
const SHARING_ON: Partial<DiagnosticsSettings> = { sharing: { answer: "share", listVersion: 1, answeredAt: new Date(2026, 10, 28, 9, 0).getTime(), asked: 0 }, supportId: ID as never, sharingSince: 1 };

interface Options {
  readonly settings?: Partial<DiagnosticsSettings>;
  readonly setup?: Setup | undefined;
  readonly update?: UpdateState;
  readonly info?: SharingInfo;
  readonly setSharing?: (answer: "share" | "dont_share", options?: { readonly forget?: boolean }) => Promise<SharingAnswerResult>;
  readonly resetSupportId?: () => Promise<SharingAnswerResult>;
}

function render(options: Options = {}) {
  let settings: DiagnosticsSettings = { collect: true, crashWaiting: false, sharing: { answer: null, listVersion: null, answeredAt: null, asked: 0 }, supportId: null, sharingSince: null, canIncludeEarlier: false, pendingForget: [], ...options.settings };
  const opened: Target[] = [];
  const review = vi.fn();
  const fake = fakeBridge(CONNECTED, {
    reply: (query): Reply | undefined => (query.type === "diagnostics_settings" ? { ok: true, data: settings } : undefined),
    ...(options.update !== undefined && { update: options.update }),
    ...(options.info !== undefined && { sharing: options.info }),
    ...(options.setSharing !== undefined && { setSharing: options.setSharing }),
    ...(options.resetSupportId !== undefined && { resetSupportId: options.resetSupportId }),
  });
  const show = () =>
    act(async () => root.render(<PrivacyPage bridge={fake.bridge} connection={CONNECTED} setup={"setup" in options ? options.setup : WITH_TOOL} onOpen={(target) => opened.push(target)} onReviewSharing={review} now={NOW} />));
  return { ...fake, opened, review, show, change: (next: Partial<DiagnosticsSettings>) => (settings = { ...settings, ...next }) };
}

describe("PrivacyPage", () => {
  it("shows four groups in a fixed order and every row, then what is never sent", async () => {
    const page = render();
    await page.show();
    expect($$(".pv-group-title").map((el) => el.textContent)).toEqual([...GROUPS.map((group) => group.title), "Never sent to Tokama"]);
    // Each group heading has a line icon before its words, and none of them is a status.
    for (const heading of $$(".pv-group-title")) expect(heading.querySelector("svg")).not.toBeNull();
    expect($$(".pv-name").map((el) => el.textContent)).toEqual(GROUPS.flatMap((group) => group.rows.map((row) => row.name)));
    expect($$(".pv-never li").map((el) => el.textContent)).toHaveLength(5);
    expect($(".pv-local-title")?.textContent).toBe("Local AI only");
    expect($(".pv-local-text")?.textContent).toBe("Your code and results go only to AI models on this machine. Git, GitHub and other services you connect still work.");
    expect($(".pv-local")?.textContent).toContain("Cannot be turned on in this version: no local AI can run steps yet.");
  });

  it("sends and starts nothing when it opens", async () => {
    const page = render({ settings: SHARING_ON });
    await page.show();
    expect(page.command).not.toHaveBeenCalled();
    expect(page.checkForUpdates).not.toHaveBeenCalled();
    expect(page.bridge.sendDiagnostics).not.toHaveBeenCalled();
    expect(page.bridge.sendSharingNow).not.toHaveBeenCalled();
    expect(page.bridge.setSharing).not.toHaveBeenCalled();
    expect(page.bridge.resetSupportId).not.toHaveBeenCalled();
    expect(page.bridge.includeEarlier).not.toHaveBeenCalled();
    expect(page.query.mock.calls.map(([query]) => query.type)).toEqual(["diagnostics_settings"]);
  });

  it("names hosts in the code font and no OS-only words", async () => {
    const page = render();
    await page.show();
    expect($$(".pv-host").map((el) => el.textContent)).toEqual(expect.arrayContaining(["updates.tokama.dev", "api.tokama.dev", "github.com"]));
    const decidedLine = "Your code and results go only to AI models on this machine.";
    expect((container.textContent ?? "").replace(decidedLine, "")).not.toMatch(/\bon (a|your) Mac\b|this Mac\b|this machine\b/);
    expect(container.textContent).toContain("workflow");
    expect(container.querySelector("img, svg image")).toBeNull();
  });

  it("folds the AI tool group into one line when no tool is set up, and opens Get started", async () => {
    const page = render({ setup: sampleSetup });
    await page.show();
    expect($("#pv-group-ai_tool")?.textContent).toBe("Sent to the AI tool you set up");
    expect($(".pv-fold")?.textContent).toContain("No AI tool is set up, so nothing is sent.");
    expect($$(".pv-name").map((el) => el.textContent)).not.toContain("Agent calls");
    await click(button("Open Get started"));
    expect(page.opened).toEqual(["get-started"]);
  });

  it("keeps the rows while the setup is not read", async () => {
    const page = render({ setup: undefined });
    await page.show();
    expect($$(".pv-name").map((el) => el.textContent)).toContain("Agent calls");
  });

  it("shows the update state in words and follows its changes", async () => {
    const page = render({ update: { status: "error", stage: "check", at: NOW } });
    await page.show();
    const row = () => $$(".pv-row").find((el) => el.querySelector(".pv-name")?.textContent === "Update checks")!;
    expect(row().textContent).toContain("Last check failed");
    expect(row().textContent).toContain("updates.tokama.dev did not answer. Tokama tries again in 6 hours.");
    await act(async () => page.setUpdate({ status: "idle", checkedAt: NOW - 60_000 }));
    expect(row().textContent).toContain("Last check today 14:59 · up to date");
  });

  it("links a state to the page that owns it", async () => {
    const page = render();
    await page.show();
    for (const label of ["About › Updates", "Settings › Diagnostics", "Insights › Usage", "Settings › AI CLIs", "Settings › Repos"]) await click(button(label));
    expect(page.opened).toEqual(["about", "diagnostics", "insights", "ai-clis", "repos"]);
  });

  it("says that commands and web lookups of an agent reach any address, with the user's access, and names no registry", async () => {
    const page = render();
    await page.show();
    const row = (name: string) => $$(".pv-row").find((el) => el.querySelector(".pv-name")?.textContent === name)!;
    const commands = row("Commands an agent runs");
    expect(commands.querySelector(".pv-goes")?.textContent).toContain("Any address, with your access.");
    expect(commands.querySelector(".pv-sent")?.textContent).toContain("Tokama does not limit it and does not record it.");
    expect(commands.querySelector(".pv-state")?.textContent).toContain("! Not limited by Tokama");
    expect(commands.querySelectorAll(".pv-host")).toHaveLength(0);
    const web = row("Web lookups by an agent");
    expect(web.querySelector(".pv-when")?.textContent).toContain("web: false");
    expect(web.querySelector(".pv-goes")?.textContent).toContain("any page the agent opens");
    expect(web.querySelector(".pv-state")?.textContent).toContain("! Not limited by Tokama");
    expect(commands.textContent).not.toMatch(/registr/i);
    expect(web.textContent).not.toMatch(/registr/i);
  });

  it("says what an agent can read, under what is never sent", async () => {
    const page = render();
    await page.show();
    expect($(".pv-agent-read")?.textContent).toBe("What an agent can read. An agent runs with your access. It can read any file you can read, not only the repo. Tokama does not promise that it cannot. Claude's file tools and plain commands are refused in Tokama's own folder, ~/.tokama. A script can get around that. Tokama itself merges, pushes and opens pull requests only when you click: its engine refuses these commands unless the Tokama app signed them. Agents' plain commit, push and pull-request commands are refused, and pushes from an item's folder fail. A script that runs git itself, edits Tokama's files on disk (repos.yaml, agent and workflow files) or starts its own engine is not stopped.");
  });

  describe("usage and diagnostics", () => {
    it("is off with no support id and no Send, with the words of a user who does not share", async () => {
      const page = render();
      await page.show();
      const sw = $("[role=switch]") as HTMLButtonElement;
      expect(sw.getAttribute("aria-checked")).toBe("false");
      expect($(".pv-id")?.textContent).toContain("There is no support id while sharing is off.");
      expect($(".pv-id-text")?.textContent).toContain("send the report id it shows to hello@tokama.dev ↗. Do not post it in a public issue.");
      expect($(".pv-id-text a")?.getAttribute("href")).toBe("mailto:hello@tokama.dev");
      expect($(".pv-id-none")?.textContent).toBe("None");
      expect($(".pv-id-code")).toBeNull();
      expect(container.textContent).toContain("Nothing is sent by itself.");
      expect(container.textContent).not.toContain("and your support id");
      expect(container.textContent).toContain("Sharing is off. Entries go only when you press Send all on Diagnostics.");
      expect(container.textContent).not.toContain("By itself while sharing is on");
    });

    it("shows the support id in full with Copy and Reset id…, and since when it is on", async () => {
      const page = render({ settings: SHARING_ON });
      await page.show();
      expect(($("[role=switch]") as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
      expect($(".pv-id-code")?.textContent).toBe(ID);
      expect($(".pv-id-text")?.textContent).toContain("Send this id to hello@tokama.dev ↗ when you report a problem. Do not post it in a public issue.");
      expect($(".pv-id-text a")?.getAttribute("href")).toBe("mailto:hello@tokama.dev");
      expect(container.textContent).toContain("On since 28 Nov 2026");
      expect(container.textContent).toContain("and your support id");
      expect(container.textContent).toContain("Every entry is on the Diagnostics page, exactly as sent.");
      expect(button("Copy")).toBeDefined();
      expect(button("Reset id…")).toBeDefined();
    });

    it("copies the id to the clipboard and says Copied", async () => {
      const write = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
      const page = render({ settings: SHARING_ON });
      await page.show();
      await click(button("Copy"));
      expect(write).toHaveBeenCalledWith(ID);
      expect(button(/Copied/)).toBeDefined();
    });

    it("turns on at once, without a dialog", async () => {
      const page = render();
      await page.show();
      await click($("[role=switch]"));
      expect(page.bridge.setSharing).toHaveBeenCalledWith("share");
      expect(document.querySelector("dialog")).toBeNull();
    });

    it("asks before it turns off, with two outlined ways and a Cancel that changes nothing", async () => {
      const page = render({ settings: SHARING_ON });
      await page.show();
      await click($("[role=switch]"));
      const dialog = document.querySelector("dialog")!;
      expect(dialog.textContent).toContain("Turn sharing off?");
      expect(dialog.textContent).toContain("What was already sent stays on Tokama’s server for up to 90 days");
      expect([...dialog.querySelectorAll(".dlg-foot .btn")].map((el) => el.textContent)).toEqual(["Cancel", "Turn off", "Turn off and delete what was sent"]);
      expect([...dialog.querySelectorAll(".dlg-foot .btn")].every((el) => el.classList.contains("btn-secondary"))).toBe(true);
      await click(button("Cancel"));
      expect(page.bridge.setSharing).not.toHaveBeenCalled();
      expect(document.querySelector("dialog")).toBeNull();
    });

    it("turns off and keeps what was sent", async () => {
      const page = render({ settings: SHARING_ON });
      await page.show();
      await click($("[role=switch]"));
      page.change({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 2, asked: 0 }, supportId: null, sharingSince: null });
      await click(button("Turn off"));
      expect(page.bridge.setSharing).toHaveBeenCalledWith("dont_share", { forget: false });
      expect($(".pv-id-none")?.textContent).toBe("None");
    });

    it("turns off and deletes, then says it is deleted once the server confirmed", async () => {
      const page = render({ settings: SHARING_ON, setSharing: async () => ({ ok: true, forget: "done" }) });
      await page.show();
      await click($("[role=switch]"));
      page.change({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 2, asked: 0 }, supportId: null, sharingSince: null });
      await click(button("Turn off and delete what was sent"));
      expect(page.bridge.setSharing).toHaveBeenCalledWith("dont_share", { forget: true });
      expect(container.textContent).toContain("Off · what was sent is deleted");
    });

    it("says that deleting waits when the server could not be reached", async () => {
      const page = render({ settings: SHARING_ON, setSharing: async () => ({ ok: true, forget: "pending" }) });
      await page.show();
      await click($("[role=switch]"));
      page.change({ sharing: { answer: "dont_share", listVersion: null, answeredAt: 2, asked: 0 }, supportId: null, sharingSince: null, pendingForget: [ID as never] });
      await click(button("Turn off and delete what was sent"));
      expect(container.textContent).toContain("Off · deleting what was sent is waiting");
      expect(container.textContent).not.toContain("what was sent is deleted");
    });

    it("explains a reset before it happens, and changes nothing on Cancel", async () => {
      const page = render({ settings: SHARING_ON });
      await page.show();
      await click(button("Reset id…"));
      const dialog = document.querySelector("dialog")!;
      expect(dialog.textContent).toContain("Reset the support id?");
      expect(dialog.textContent).toContain("Entries already sent keep the old id, and are deleted after 90 days.");
      await click(button("Cancel"));
      expect(page.bridge.resetSupportId).not.toHaveBeenCalled();
      await click(button("Reset id…"));
      await click(button("Reset id"));
      expect(page.bridge.resetSupportId).toHaveBeenCalledTimes(1);
    });

    it("says in a line when a change did not work, and leaves the switch as it was", async () => {
      const page = render({ settings: SHARING_ON, setSharing: async () => ({ ok: false, reason: "failed" }) });
      await page.show();
      await click($("[role=switch]"));
      await click(button("Turn off"));
      expect($("[role=alert]")?.textContent).toContain("Could not change that.");
      expect(($("[role=switch]") as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
    });

    it("pauses for a changed list: the switch waits and Review and answer asks the question", async () => {
      const page = render({ settings: SHARING_ON, info: { available: true, listVersion: 2 } });
      await page.show();
      expect(($("[role=switch]") as HTMLButtonElement).disabled).toBe(true);
      expect(container.textContent).toContain("Off · the list of what is shared changed");
      expect($(".pv-id-code")).toBeNull();
      await click(button("Review and answer"));
      expect(page.review).toHaveBeenCalledTimes(1);
    });

    it("has no switch and no id where this build sends nothing", async () => {
      const page = render({ info: { available: false, listVersion: 1 } });
      await page.show();
      expect($("[role=switch]")).toBeNull();
      expect($(".pv-id")).toBeNull();
      expect(container.textContent).toContain("Not in this build");
    });

    it("opens the full list in place, with the privacy notice as an external link", async () => {
      const page = render({ settings: SHARING_ON });
      await page.show();
      expect($(".pv-full")).toBeNull();
      await click(button("The full list"));
      expect($(".pv-full")?.textContent).toContain("Your support id, and which version of this list you agreed to.");
      expect($(".pv-full")?.textContent).toContain("A model you named yourself on a local AI is sent as “custom”.");
      expect($(".pv-full a")?.getAttribute("href")).toBe("https://tokama.dev/privacy/");
      expect($(".pv-full code")?.textContent).toBe("<path>");
      // Each line is one grid item next to its bullet, so code pieces cannot wrap into the bullet column.
      const lines = [...container.querySelectorAll(".pv-full-list li")];
      expect(lines.length).toBeGreaterThan(3);
      expect(lines.filter((li) => li.children.length !== 1 || li.firstElementChild?.tagName !== "SPAN")).toEqual([]);
      await click(button("Hide the full list"));
      expect($(".pv-full")).toBeNull();
    });
  });
});
