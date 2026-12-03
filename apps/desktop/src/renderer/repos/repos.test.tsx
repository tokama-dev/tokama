// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.js";
import { RepoDialog } from "./RepoDialog.js";
import { CONNECTED, fakeBridge, type Reply } from "../testing/bridge.js";
import { needsYouCount } from "../model.js";
import { items, NOW, setup } from "../testing/sample.js";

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

const FOLDER = "/home/dev/code/billing-api";
const SUGGESTION = {
  path: FOLDER,
  displayPath: "~/code/billing-api",
  gitRepo: true,
  hasCommits: true,
  branch: "main",
  id: "billing-api",
  checks: ["pnpm test", "pnpm lint"],
  checksFrom: ["test", "lint"],
  defaultBranch: "main",
  branches: [
    { name: "main", group: "default" },
    { name: "develop", group: "usual" },
    { name: "feature/receipt-tax", group: "other" },
    { name: "fix/login-timeout", group: "other" },
  ],
  moreBranches: 0,
  fallbackCheck: null,
  fallbackFromPackage: false,
  firstCommit: null,
  problem: null,
};

async function mountWith(options: { suggestion?: Reply; repoBranches?: Reply; repoMcp?: Reply; picked?: string | null; commandReply?: (command: { type: string }) => Reply; setup?: () => Reply | undefined } = {}) {
  const fake = fakeBridge(CONNECTED, {
    pickFolder: async () => (options.picked === undefined ? FOLDER : options.picked),
    reply: (query) =>
      query.type === "suggest_repo"
        ? (options.suggestion ?? { ok: true, data: SUGGESTION })
        : query.type === "repo_branches"
          ? options.repoBranches
          : query.type === "repo_mcp_servers"
            ? options.repoMcp
            : query.type === "setup"
              ? options.setup?.()
              : undefined,
    commandReply: options.commandReply ?? (() => ({ ok: true, data: null })),
  });
  await act(async () => root.render(<App bridge={fake.bridge} retryDelayMs={10} now={NOW} />));
  return fake;
}

const $ = (selector: string) => document.querySelector(selector);
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const buttonByText = (text: string) => [...document.querySelectorAll("button")].find((el) => el.textContent === text);
const field = (label: string) => {
  const labelEl = [...document.querySelectorAll(".repo-field label")].find((el) => el.textContent?.startsWith(label));
  return document.getElementById(labelEl?.getAttribute("for") ?? "") as HTMLInputElement | HTMLTextAreaElement;
};
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const branchButton = () => field("Base branch") as unknown as HTMLButtonElement;
const branchSearch = () => $('[role="combobox"]') as HTMLInputElement;
const branchOptions = () => [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent);
const branchHeadings = () => [...document.querySelectorAll(".combobox-heading")].map((el) => el.textContent);
/** Opens the base branch list, types, and presses Enter on the active row. */
const chooseBranch = async (text: string) => {
  await click(branchButton());
  await type(branchSearch(), text);
  await key(branchSearch(), "Enter");
};
const menuItem = (name: string) => [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.startsWith(name));
const key = (el: Element | null, name: string) => act(async () => void el?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));

describe("+ Add repo", () => {
  it("picks a folder, shows the suggestions as fields with where they come from, and adds what the user edited", async () => {
    const fake = await mountWith();
    await click(buttonByText("+ Add repo"));
    expect(fake.bridge.pickFolder).toHaveBeenCalledOnce();
    expect(fake.query).toHaveBeenCalledWith({ type: "suggest_repo", path: FOLDER });
    expect($("dialog.modal h2")?.textContent).toBe("Add repo");
    expect($(".dlg-sub")?.textContent).toBe("~/code/billing-api");
    expect(field("Id").value).toBe("billing-api");
    expect(field("Id").placeholder).toBe("orders-api");
    expect(document.activeElement).toBe(field("Id"));
    expect(branchButton().textContent).toBe("main default▾");
    expect(field("Checks").value).toBe("pnpm test\npnpm lint");
    expect(field("Checks").placeholder).toBe("npm test\nnode --check src/main.js");
    const text = $("dialog.modal")?.textContent ?? "";
    expect(text).toContain("From the folder name.");
    expect(text).toContain("Preselected: the repo's default branch. Pick another or type a name.");
    expect(text).not.toContain("Found:");
    expect(text).toContain("✓ suggested");
    expect(text).toContain("Found in package.json scripts: test, lint.");
    // Both help texts name what Tokama does with a process a command leaves running.
    expect(text).toContain("A workflow's own setup command replaces it. Tokama stops what it leaves running, a build daemon too.");
    expect(text).toContain("No &&, | or redirects. Tokama stops what a check leaves running, a build daemon too: start a service you want to keep outside Tokama. Check commands and their output can go to a cloud agent");

    await type(field("Id"), "billing");
    await type(field("Checks"), "pnpm test\n\n");
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith({ type: "add_repo", path: FOLDER, id: "billing", baseBranch: "main", checks: ["pnpm test"] });
    expect($("dialog.modal")).toBeNull();
  });

  it("preselects the repo's default branch, not the current one", async () => {
    await mountWith({ suggestion: { ok: true, data: { ...SUGGESTION, branch: "feature/receipt-tax", defaultBranch: "develop" } } });
    await click(buttonByText("+ Add repo"));
    expect(branchButton().textContent).toBe("develop default▾");
    expect(branchButton().getAttribute("aria-labelledby")?.split(" ").map((id) => document.getElementById(id)?.textContent).join(" ")).toBe("Base branch develop default");
  });

  it("lists the default and usual branches first, the others under a heading, and filters as the user types", async () => {
    await mountWith();
    await click(buttonByText("+ Add repo"));
    await click(branchButton());
    expect(branchOptions()).toEqual(["✓main· default", "develop", "feature/receipt-tax", "fix/login-timeout"]);
    expect(branchHeadings()).toEqual(["Other branches"]);
    expect($("dialog.modal")?.textContent).toContain("Type a branch name to use one that isn't listed.");
    expect($("dialog.modal")?.textContent).toContain("↑ ↓ move · Enter choose · Esc close");
    expect($("dialog.modal")?.textContent).not.toContain("Showing the first");
    await type(branchSearch(), "fix");
    expect(branchOptions()).toEqual(["fix/login-timeout", "Use ‘fix’"]);
  });

  it("picks a listed branch with the keyboard", async () => {
    const fake = await mountWith();
    await click(buttonByText("+ Add repo"));
    await chooseBranch("receipt");
    expect(branchButton().textContent).toBe("feature/receipt-tax▾");
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "add_repo", baseBranch: "feature/receipt-tax" }));
  });

  it("uses a typed branch name that is not listed", async () => {
    const fake = await mountWith();
    await click(buttonByText("+ Add repo"));
    await chooseBranch("release/3.0");
    expect($("dialog.modal")).not.toBeNull();
    expect(branchButton().textContent).toBe("release/3.0▾");
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "add_repo", baseBranch: "release/3.0" }));
  });

  it("says when the list was cut", async () => {
    await mountWith({ suggestion: { ok: true, data: { ...SUGGESTION, moreBranches: 54 } } });
    await click(buttonByText("+ Add repo"));
    await click(branchButton());
    expect($(".combobox-foot p")?.textContent).toBe("Showing the first 4 of 58 branches.");
  });

  it("explains a repo with one branch only", async () => {
    await mountWith({ suggestion: { ok: true, data: { ...SUGGESTION, branches: [{ name: "main", group: "default" }] } } });
    await click(buttonByText("+ Add repo"));
    expect($("dialog.modal")?.textContent).toContain("The only branch here, so it is the default.");
    await click(branchButton());
    expect(branchHeadings()).toEqual([]);
  });

  it("loads the setup again when the engine says it changed", async () => {
    const fake = await mountWith();
    const setupQueries = () => fake.query.mock.calls.filter(([query]) => (query as { type: string }).type === "setup").length;
    const before = setupQueries();
    await fake.pushEvent({ type: "setup_changed" });
    expect(setupQueries()).toBe(before + 1);
  });

  it("opens nothing when the picker is cancelled", async () => {
    const fake = await mountWith({ picked: null });
    await click(buttonByText("+ Add repo"));
    expect(fake.query).not.toHaveBeenCalledWith(expect.objectContaining({ type: "suggest_repo" }));
    expect($("dialog.modal")).toBeNull();
  });

  it("shows why a folder can't be added, and offers no Add", async () => {
    await mountWith({ suggestion: { ok: true, data: { ...SUGGESTION, gitRepo: false, branch: null, checks: [], problem: "This folder is inside a git repo. Pick the repo's top folder." } } });
    await click(buttonByText("+ Add repo"));
    expect($(".repo-problem")?.textContent).toBe("✕ This folder is inside a git repo. Pick the repo's top folder.");
    expect(document.querySelector(".repo-field")).toBeNull();
    expect((buttonByText("Add repo") as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the dialog open with the engine's words when it refuses", async () => {
    const fake = await mountWith({ commandReply: () => ({ ok: false, error: { code: "invalid_request", message: "The check 'pnpm a && b' must be one command, with no &&, ||, ; or |." } }) });
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledOnce();
    expect($('[role="alert"]')?.textContent).toBe("✕ Could not add it: The check 'pnpm a && b' must be one command, with no &&, ||, ; or |.");
    expect($("dialog.modal")).not.toBeNull();
  });

  it("renders engine text as text, never as markup", async () => {
    await mountWith({ suggestion: { ok: true, data: { ...SUGGESTION, displayPath: "/x/<img src=x onerror=alert(1)>", defaultBranch: "<b>main</b>", branches: [{ name: "<b>main</b>", group: "default" }, { name: "<i>x</i>", group: "other" }] } } });
    await click(buttonByText("+ Add repo"));
    expect($(".dlg-sub")?.textContent).toBe("/x/<img src=x onerror=alert(1)>");
    expect(branchButton().textContent).toBe("<b>main</b> default▾");
    await click(branchButton());
    expect(branchOptions()).toEqual(["✓<b>main</b>· default", "<i>x</i>"]);
    expect($("dialog img, dialog b, dialog i")).toBeNull();
  });

  it("closes with Escape, with the ✕ and with Cancel", async () => {
    await mountWith();
    await click(buttonByText("+ Add repo"));
    await key(field("Id"), "Escape");
    expect($("dialog.modal")).toBeNull();
    await click(buttonByText("+ Add repo"));
    await click($('button[aria-label="Close"]'));
    expect($("dialog.modal")).toBeNull();
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Cancel"));
    expect($("dialog.modal")).toBeNull();
  });
});

describe("Add repo warnings", () => {
  const NONE = { ...SUGGESTION, checks: [], checksFrom: [], branches: [{ name: "main", group: "default" }] };

  it("explains checks when none are found, and offers the fallback that fills them in", async () => {
    const fake = await mountWith({ suggestion: { ok: true, data: { ...NONE, fallbackCheck: "node --check src/main.js", fallbackFromPackage: true } } });
    await click(buttonByText("+ Add repo"));
    const text = $("dialog.modal")?.textContent ?? "";
    expect(text).toContain("none found");
    expect($(".repo-note")?.textContent).toContain("No checks found in this folder.");
    expect($(".repo-note")?.textContent).toContain("Tokama runs these after each change. Plan and build needs at least one. Quick change works without checks: you approve the change, or it commits right after the builder.");
    expect($(".repo-note")?.textContent).toContain('src/main.js is the "main" in package.json');
    await click(buttonByText("Use node --check src/main.js"));
    expect(field("Checks").value).toBe("node --check src/main.js");
    expect($(".repo-note")).toBeNull();
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "add_repo", checks: ["node --check src/main.js"] }));
  });

  it("shows that git has no author yet, and still lets the repo be added", async () => {
    const warning = `git doesn't know who you are. Run git config --global user.name "Your Name" and git config --global user.email "you@example.com" before you start work that commits.`;
    const fake = await mountWith({ suggestion: { ok: true, data: { ...NONE, warning } } });
    await click(buttonByText("+ Add repo"));
    expect($(".repo-problem")?.textContent).toContain(warning);
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "add_repo" }));
  });

  it("explains checks without a fallback button when none fits, and not when checks are set", async () => {
    await mountWith({ suggestion: { ok: true, data: NONE } });
    await click(buttonByText("+ Add repo"));
    expect($(".repo-note")?.textContent).toContain("No checks found in this folder.");
    expect($(".repo-note button")).toBeNull();
    await type(field("Checks"), "make test");
    expect($(".repo-note")).toBeNull();
  });

  it("shows no note when checks were found", async () => {
    await mountWith();
    await click(buttonByText("+ Add repo"));
    expect($(".repo-note")).toBeNull();
  });
});

describe("Set up git", () => {
  const preview = {
    files: 14,
    bytes: 131072,
    sample: [
      { path: "README.md", bytes: 2048 },
      { path: "src/main.js", bytes: 6144 },
    ],
    more: [],
    addsGitignore: true,
    leftOut: [
      { name: ".DS_Store", files: 1 },
      { name: "node_modules/", files: 1832 },
      { name: ".env", files: 1 },
    ],
    refusal: null,
  };
  const NOT_REPO = { ...SUGGESTION, gitRepo: false, hasCommits: false, branch: null, checks: [], checksFrom: [], defaultBranch: null, branches: [], problem: "This folder isn't a git repo yet.", firstCommit: preview };
  const COMMIT_REPLY = (command: { type: string }): Reply =>
    command.type === "init_repo" ? { ok: true, data: { gitInit: true, ignoreRules: 5 } } : command.type === "first_commit" ? { ok: true, data: { commit: "3f9c2e1", files: 14 } } : { ok: true, data: null };

  it("shows what Set up git and add does and what the first commit holds, then sets up and adds", async () => {
    const fake = await mountWith({ suggestion: { ok: true, data: NOT_REPO }, commandReply: COMMIT_REPLY });
    await click(buttonByText("+ Add repo"));
    const text = $("dialog.modal")?.textContent ?? "";
    expect(text).toContain("This folder isn't a git repo yet.");
    expect(text).toContain("Set up git and add does three things in this folder, then adds the repo:");
    expect(text).toContain("git init on branch main");
    expect(text).toContain("writes a .gitignore for Node and macOS");
    expect(text).toContain("makes a first commit, Initial commit");
    expect(text).toContain("First commit14 files · 128 KB");
    expect(text).toContain("README.md2 KB");
    expect(text).toContain("and 12 more");
    expect(text).toContain("Left out by the new .gitignore");
    expect(text).toContain(".DS_Store · node_modules/ (1,832 files) · .env");
    expect(text).toContain(".env stays on disk and is never committed.");
    expect(field("Id").value).toBe("billing-api");
    expect($("dialog.modal")?.textContent).not.toContain("Base branch");
    expect(buttonByText("Add repo")).toBeUndefined();

    await click(buttonByText("Set up git and add"));
    expect(fake.command.mock.calls.map(([command]) => (command as { type: string }).type)).toEqual(["init_repo", "first_commit", "add_repo"]);
    expect(fake.command).toHaveBeenNthCalledWith(1, { type: "init_repo", path: FOLDER, baseBranch: "main" });
    expect(fake.command).toHaveBeenNthCalledWith(2, { type: "first_commit", path: FOLDER });
    expect(fake.command).toHaveBeenNthCalledWith(3, expect.objectContaining({ type: "add_repo", id: "billing-api", baseBranch: "main" }));
    expect($("dialog.modal")).toBeNull();
    // The note stays on the board, with a way to start a task there.
    expect($(".repo-setup-note")?.textContent).toContain("Added billing-api");
    expect($(".repo-setup-note")?.textContent).toContain("3f9c2e1");
    expect($(".repo-setup-note")?.textContent).toContain("14 files");
    await click(buttonByText("Start a quick task"));
    expect($("textarea.np-text")).not.toBeNull();
    await click($('.repo-setup-note button[aria-label="Dismiss"]'));
    expect($(".repo-setup-note")).toBeNull();
  });

  it("shows each step as it runs", async () => {
    let release: (reply: Reply) => void = () => undefined;
    await mountWith({
      suggestion: { ok: true, data: NOT_REPO },
      commandReply: (command) => (command.type === "first_commit" ? (new Promise<Reply>((resolve) => (release = resolve)) as unknown as Reply) : COMMIT_REPLY(command)),
    });
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Set up git and add"));
    expect($("dialog.modal h2")?.textContent).toBe("Setting up git");
    const marks = () => [...document.querySelectorAll(".rd-steps li")].map((li) => `${li.getAttribute("data-state")}:${li.textContent}`);
    expect(marks()).toEqual(["done:✓done git init · branch main", "done:✓done Wrote .gitignore · 5 rules", "active:●running First commit · 14 files", "todo:○waiting Add repo"]);
    expect(buttonByText("Working…")).not.toBeUndefined();
    await act(async () => release({ ok: true, data: { commit: "abc1234", files: 14 } }));
    expect($("dialog.modal")).toBeNull();
  });

  it("says Make a first commit and add for a repo without commits, and shows the existing .gitignore", async () => {
    const fake = await mountWith({
      suggestion: { ok: true, data: { ...NOT_REPO, gitRepo: true, branch: "trunk", problem: "This repo has no commits yet.", firstCommit: { ...preview, files: 6, bytes: 13312, addsGitignore: false, leftOut: [] } } },
      commandReply: COMMIT_REPLY,
    });
    await click(buttonByText("+ Add repo"));
    const text = $("dialog.modal")?.textContent ?? "";
    expect(text).toContain("This repo has no commits yet. Tokama starts each piece of work on a branch from a commit. Make a first commit of what is here now, on branch trunk.");
    expect(text).toContain("6 files · 13 KB · uses your existing .gitignore");
    await click(buttonByText("Make a first commit and add"));
    expect(fake.command).toHaveBeenNthCalledWith(1, { type: "init_repo", path: FOLDER });
    expect(fake.command).toHaveBeenNthCalledWith(3, expect.objectContaining({ type: "add_repo", baseBranch: "trunk" }));
  });

  it("goes back to the form with the engine's words when only the add fails, and a retry adds", async () => {
    let refuse = true;
    const fake = await mountWith({
      suggestion: { ok: true, data: NOT_REPO },
      commandReply: (command) => (command.type === "add_repo" && refuse ? { ok: false, error: { code: "invalid_request", message: "The id 'Orders API' must be lowercase letters, digits and hyphens." } } : COMMIT_REPLY(command)),
    });
    await click(buttonByText("+ Add repo"));
    await type(field("Id"), "Orders API");
    await click(buttonByText("Set up git and add"));
    expect($("dialog.modal h2")?.textContent).toBe("Add repo");
    expect($('[role="alert"]')?.textContent).toBe("✕ Could not add it: The id 'Orders API' must be lowercase letters, digits and hyphens.");
    refuse = false;
    await type(field("Id"), "orders-api");
    await click(buttonByText("Set up git and add"));
    expect($("dialog.modal")).toBeNull();
    expect(fake.command).toHaveBeenLastCalledWith(expect.objectContaining({ type: "add_repo", id: "orders-api" }));
  });

  it("keeps what the first run did when Try again fails the commit a second time", async () => {
    let inits = 0;
    await mountWith({
      suggestion: { ok: true, data: NOT_REPO },
      commandReply: (command) =>
        command.type === "init_repo"
          ? { ok: true, data: ++inits === 1 ? { gitInit: true, ignoreRules: 5 } : { gitInit: false, ignoreRules: null } }
          : command.type === "first_commit"
            ? { ok: false, error: { code: "invalid_request", message: "no identity" } }
            : { ok: true, data: null },
    });
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Set up git and add"));
    await click(buttonByText("Try again"));
    expect($('[role="alert"]')?.textContent).toContain("The folder now has a .git folder and a .gitignore; nothing else changed.");
    expect($(".rd-steps")?.textContent).toContain("5 rules");
  });

  it("keeps the dialog open while git is being set up", async () => {
    await mountWith({ suggestion: { ok: true, data: NOT_REPO }, commandReply: (command) => (command.type === "first_commit" ? (new Promise<Reply>(() => undefined) as unknown as Reply) : COMMIT_REPLY(command)) });
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Set up git and add"));
    await click($('button[aria-label="Close"]'));
    await key($("dialog.modal"), "Escape");
    expect($("dialog.modal")).not.toBeNull();
  });

  it("explains a refusal, offers Pick another folder, and keeps the primary button off", async () => {
    const fake = await mountWith({ suggestion: { ok: true, data: { ...NOT_REPO, firstCommit: { ...preview, refusal: "This is your home folder. Pick a project folder inside it." } } } });
    await click(buttonByText("+ Add repo"));
    expect($(".rd-refusal")?.textContent).toBe("! This is your home folder. Pick a project folder inside it.");
    const primary = buttonByText("Set up git and add") as HTMLButtonElement;
    expect(primary.getAttribute("aria-disabled")).toBe("true");
    expect(primary.disabled).toBe(true);
    await click(buttonByText("Pick another folder"));
    // The picker opens again (the fake returns the same folder, so the dialog follows).
    expect(fake.bridge.pickFolder).toHaveBeenCalledTimes(2);
  });

  it("names the failed step, what the folder holds now, and tries again", async () => {
    let failCommit = true;
    const fake = await mountWith({
      suggestion: { ok: true, data: NOT_REPO },
      commandReply: (command) => (command.type === "first_commit" && failCommit ? { ok: false, error: { code: "invalid_request", message: "git doesn't know who you are. Set user.name and user.email in your git config." } } : COMMIT_REPLY(command)),
    });
    await click(buttonByText("+ Add repo"));
    await click(buttonByText("Set up git and add"));
    const alert = $('[role="alert"]')?.textContent ?? "";
    expect(alert).toContain("✕ The first commit failed.");
    expect(alert).toContain("git doesn't know who you are.");
    expect(alert).toContain("The folder now has a .git folder and a .gitignore; nothing else changed.");
    expect($('.rd-steps li[data-state="failed"]')?.textContent).toContain("First commit");
    expect(fake.command.mock.calls.map(([command]) => (command as { type: string }).type)).toEqual(["init_repo", "first_commit"]);
    failCommit = false;
    await click(buttonByText("Try again"));
    expect($("dialog.modal")).toBeNull();
    expect(fake.command.mock.calls.map(([command]) => (command as { type: string }).type).slice(-1)).toEqual(["add_repo"]);
  });
});

describe("Edit repo", () => {
  const menuButton = () => $('button[aria-label="Actions for orders-api"]') as HTMLButtonElement;
  const openEdit = async () => {
    await click(menuButton());
    await click(menuItem("Edit…"));
  };
  const orders = setup.repos.find((repo) => repo.id === "orders-api")!;

  it("opens the dialog pre-filled with the id read-only, and saves the base branch and checks", async () => {
    const fake = await mountWith();
    await openEdit();
    expect($('[role="menu"]')).toBeNull();
    expect($("dialog.modal h2")?.textContent).toBe("Edit repo");
    expect(fake.query).not.toHaveBeenCalledWith(expect.objectContaining({ type: "suggest_repo" }));
    expect(fake.query).toHaveBeenCalledWith({ type: "repo_branches", repoId: "orders-api" });
    expect(($(".rd-fixed") as HTMLInputElement).value).toBe("orders-api");
    expect(($(".rd-fixed") as HTMLInputElement).readOnly).toBe(true);
    expect($("dialog.modal")?.textContent).toContain("read-only");
    expect($("dialog.modal")?.textContent).toContain("Items and worktrees use the id. To rename, remove the repo and add it again.");
    expect($("dialog.modal")?.textContent).toContain("New work branches start from it. Running items keep their branch.");
    expect(branchButton().textContent).toBe(`${orders.baseBranch}▾`);
    expect(field("Checks").value).toBe(orders.checks.join("\n"));
    expect($("dialog.modal")?.textContent).toContain("Tokama stops what a check leaves running, a build daemon too: start a service you want to keep outside Tokama.");
    expect(document.activeElement).toBe(branchButton());

    // The reply failed (the fake bridge has no answer): typed text still works.
    await chooseBranch(" develop ");
    await type(field("Checks"), "pnpm test\n\npnpm lint");
    await click(buttonByText("Save"));
    expect(fake.command).toHaveBeenCalledWith({ type: "update_repo", repoId: "orders-api", baseBranch: "develop", checks: ["pnpm test", "pnpm lint"] });
    expect($("dialog.modal")).toBeNull();
  });

  it("offers the repo's branches, and keeps its base branch even when the default differs", async () => {
    const fake = await mountWith({
      repoBranches: { ok: true, data: { defaultBranch: "develop", branches: [{ name: "develop", group: "default" }, { name: "main", group: "usual" }, { name: "fix/login-timeout", group: "other" }], moreBranches: 0 } },
    });
    await openEdit();
    expect(branchButton().textContent).toBe(`${orders.baseBranch}▾`);
    await click(branchButton());
    expect(branchOptions()).toEqual(["develop· default", "✓main", "fix/login-timeout"]);
    expect(branchHeadings()).toEqual(["Other branches"]);
    await key(branchSearch(), "Escape");
    expect($("dialog.modal")).not.toBeNull();
    await chooseBranch("develop");
    expect(branchButton().textContent).toBe("develop default▾");
    await click(buttonByText("Save"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "update_repo", baseBranch: "develop" }));
    expect(fake.query).not.toHaveBeenCalledWith(expect.objectContaining({ type: "suggest_repo" }));
  });

  it("tags the base branch as default only when it is the repo's default", async () => {
    await mountWith({ repoBranches: { ok: true, data: { defaultBranch: orders.baseBranch, branches: [{ name: orders.baseBranch, group: "default" }], moreBranches: 0 } } });
    await openEdit();
    expect(branchButton().textContent).toBe(`${orders.baseBranch} default▾`);
  });

  it("works with typed text when the engine cannot list the branches", async () => {
    const fake = await mountWith({ repoBranches: { ok: false, error: { code: "not_found", message: "No repo has the id 'orders-api'." } } });
    await openEdit();
    expect($('[role="alert"]')).toBeNull();
    await chooseBranch("release/2.4");
    await click(buttonByText("Save"));
    expect(fake.command).toHaveBeenCalledWith(expect.objectContaining({ type: "update_repo", baseBranch: "release/2.4" }));
  });

  it("keeps the dialog open with the engine's words when it refuses", async () => {
    await mountWith({ commandReply: () => ({ ok: false, error: { code: "invalid_request", message: "The base branch 'a b' must be a branch name, such as main." } }) });
    await openEdit();
    await click(buttonByText("Save"));
    expect($('[role="alert"]')?.textContent).toBe("✕ Could not save it: The base branch 'a b' must be a branch name, such as main.");
    expect($("dialog.modal")).not.toBeNull();
  });

  it("explains checks when the repo has none, without a fallback button", async () => {
    await mountWith({ setup: () => ({ ok: true, data: { ...setup, repos: setup.repos.map((repo) => (repo.id === "orders-api" ? { ...repo, checks: [] } : repo)) } }) });
    await openEdit();
    expect($(".repo-note")?.textContent).toContain("No checks found in this folder.");
    expect($(".repo-note button")).toBeNull();
  });

  it("closes with Cancel and sends nothing", async () => {
    const fake = await mountWith();
    await openEdit();
    await click(buttonByText("Cancel"));
    expect($("dialog.modal")).toBeNull();
    expect(fake.command).not.toHaveBeenCalled();
  });
});

describe("repo row menu", () => {
  const menuButton = () => $('button[aria-label="Actions for orders-api"]') as HTMLButtonElement;

  it("opens with the keyboard, moves with the arrows, confirms in the app, then removes the repo", async () => {
    const fake = await mountWith();
    await key(menuButton(), "ArrowDown");
    expect(menuButton().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(menuItem("Edit…"));
    expect(menuItem("Edit…")?.textContent).toBe("Edit…base branch, checks");
    await key(menuItem("Edit…") ?? null, "ArrowDown");
    expect(document.activeElement).toBe(menuItem("Remove…"));
    await key(menuItem("Remove…") ?? null, "ArrowDown");
    expect(document.activeElement).toBe(menuItem("Edit…"));
    await key(menuItem("Edit…") ?? null, "ArrowUp");
    const item = menuItem("Remove…");
    expect(document.activeElement).toBe(item);

    await click(item);
    expect($('[role="menu"]')).toBeNull();
    expect($("dialog.modal h2")?.textContent).toBe("Remove orders-api?");
    expect($("dialog.modal .dlg-body")?.textContent).toContain("Its items and worktrees are kept");
    // The safe choice has focus.
    expect(document.activeElement?.textContent).toBe("Keep");

    await click(buttonByText("Remove repo"));
    expect(fake.command).toHaveBeenCalledWith({ type: "remove_repo", repoId: "orders-api" });
    expect($("dialog.modal")).toBeNull();
  });

  it("names how many items of the repo wait for the user", async () => {
    await mountWith();
    await click(menuButton());
    await click(menuItem("Remove…"));
    const waiting = needsYouCount(items.filter((item) => (item.repoIds as readonly string[]).includes("orders-api")));
    const text = $("dialog.modal .dlg-body")?.textContent ?? "";
    expect(waiting).toBeGreaterThan(0);
    expect(text).toContain(`${waiting} ${waiting === 1 ? "item waits" : "items wait"} for you in it.`);
  });

  it("starts on Keep even where showModal() puts focus on the ✕ first, as the real dialog does", async () => {
    const showModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      showModal.call(this);
      this.querySelector<HTMLElement>(".dlg-close")?.focus();
    };
    try {
      await mountWith();
      await click(menuButton());
      await click(menuItem("Remove…"));
      expect(document.activeElement?.textContent).toBe("Keep");
    } finally {
      HTMLDialogElement.prototype.showModal = showModal;
    }
  });

  it("moves focus to + Add repo once the removed repo's row is gone", async () => {
    let removed = false;
    const fake = await mountWith({ setup: () => (removed ? { ok: true, data: { ...setup, repos: setup.repos.filter((repo) => repo.id !== "orders-api") } } : undefined) });
    await click(menuButton());
    await click(menuItem("Remove…"));
    await click(buttonByText("Remove repo"));
    removed = true;
    await fake.pushEvent({ type: "setup_changed" });
    expect(menuButton()).toBeNull();
    expect(document.activeElement).toBe(buttonByText("+ Add repo"));
  });

  it("offers no menu on a sample repo, which isn't in repos.yaml", async () => {
    await mountWith({ setup: () => ({ ok: true, data: { ...setup, repos: setup.repos.map((repo) => (repo.id === "orders-api" ? { ...repo, sample: true } : repo)) } }) });
    expect(menuButton()).toBeNull();
    expect($('button[aria-label="Actions for checkout-web"]')).not.toBeNull();
  });

  it("keeps the repo when Keep or Escape is chosen, and shows a refusal", async () => {
    const fake = await mountWith({ commandReply: () => ({ ok: false, error: { code: "not_found", message: "No repo has the id 'orders-api'." } }) });
    await click(menuButton());
    await click(menuItem("Remove…"));
    await click(buttonByText("Keep"));
    expect($("dialog.modal")).toBeNull();
    expect(fake.command).not.toHaveBeenCalled();

    await click(menuButton());
    await key(menuItem("Remove…") ?? null, "Escape");
    expect($('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(menuButton());

    await click(menuButton());
    await click(menuItem("Remove…"));
    await click(buttonByText("Remove repo"));
    expect($('[role="alert"]')?.textContent).toBe("✕ Could not remove it: No repo has the id 'orders-api'.");
  });
});

describe("the repo's own MCP servers", () => {
  const MCP = { names: ["sql", "logs"], more: 0, files: [".mcp.json"], start: false, changed: [] as string[] };
  const withMcp = (mcpServers: object): Reply => ({ ok: true, data: { ...SUGGESTION, mcpServers } });
  const block = () => $(".rd-mcp");
  const line = () => block()?.querySelector(".rd-mcp-line")?.textContent;
  const mcpSwitch = () => block()?.querySelector<HTMLButtonElement>("[role=switch]");

  it("shows no block for a repo that defines no server", async () => {
    await mountWith({ suggestion: withMcp({ names: [], more: 0, files: [], start: false, changed: [] }) });
    await click(buttonByText("+ Add repo"));
    expect(field("Id")).not.toBeNull();
    expect(block()).toBeNull();
    expect($("dialog.modal")?.textContent).not.toContain("MCP");
  });

  it("names the servers and the file in Add repo, with the switch Off, and adds without starting them", async () => {
    const fake = await mountWith({ suggestion: withMcp(MCP) });
    await click(buttonByText("+ Add repo"));
    expect(block()?.getAttribute("role")).toBe("group");
    expect(block()?.querySelector(".rd-label")?.textContent).toBe("MCP servers");
    expect(line()).toBe("This repo defines 2 MCP servers: sql, logs · in .mcp.json");
    expect(mcpSwitch()?.getAttribute("aria-checked")).toBe("false");
    expect(mcpSwitch()?.textContent).toContain("Off");
    expect(block()?.textContent).toContain("Start them for this repo");
    expect(block()?.textContent).toContain("Off: steps in this repo start only your own MCP servers.");
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith({ type: "add_repo", path: FOLDER, id: "billing-api", baseBranch: "main", checks: ["pnpm test", "pnpm lint"] });
  });

  it("sends the choice with Add repo only when the switch is turned on, and says what On means", async () => {
    const fake = await mountWith({ suggestion: withMcp(MCP) });
    await click(buttonByText("+ Add repo"));
    await click(mcpSwitch());
    expect(mcpSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(block()?.textContent).toContain("On: a step in this repo also starts these servers, when its agent has MCP servers on (Settings › Agents).");
    // Nothing is sent until Add repo.
    expect(fake.command).not.toHaveBeenCalled();
    await click(buttonByText("Add repo"));
    expect(fake.command).toHaveBeenCalledWith({ type: "add_repo", path: FOLDER, id: "billing-api", baseBranch: "main", checks: ["pnpm test", "pnpm lint"], startMcpServers: true });
  });

  it("says 1 MCP server and Start it, names only four of many, and names both files", async () => {
    await mountWith({ suggestion: withMcp({ ...MCP, names: ["sql"] }) });
    await click(buttonByText("+ Add repo"));
    expect(line()).toBe("This repo defines 1 MCP server: sql · in .mcp.json");
    expect(block()?.textContent).toContain("Start it for this repo");

    await act(async () => root.unmount());
    root = createRoot(container);
    await mountWith({ suggestion: withMcp({ names: ["sql", "logs", "metrics", "tickets", "search"], more: 4, files: [".mcp.json", ".codex/config.toml"], start: false, changed: [] }) });
    await click(buttonByText("+ Add repo"));
    expect(line()).toBe("This repo defines 9 MCP servers: sql, logs, metrics, tickets and 5 more · in .mcp.json and .codex/config.toml");
  });

  it("shows a name as text, cut after 24 characters with the whole name on hover and for a screen reader", async () => {
    await mountWith({ suggestion: withMcp({ ...MCP, names: ["orders-reporting-warehouse-sync", "<b>logs</b>", "x".repeat(24)] }) });
    await click(buttonByText("+ Add repo"));
    const [cut, markup, exact] = [...block()!.querySelectorAll<HTMLElement>(".rd-mcp-line .mono")].slice(0, 3);
    expect(cut?.title).toBe("orders-reporting-warehouse-sync");
    expect(cut?.querySelector("[aria-hidden]")?.textContent).toBe("orders-reporting-warehou…");
    expect(cut?.querySelector(".visually-hidden")?.textContent).toBe("orders-reporting-warehouse-sync");
    expect(markup?.textContent).toBe("<b>logs</b>");
    expect(exact?.textContent).toBe("x".repeat(24));
    expect(exact?.title).toBe("");
    expect(block()?.querySelector("b")).toBeNull();
  });

  it("keeps the block off when the engine cannot list the servers of an added repo", async () => {
    const fake = await mountWith({ repoMcp: { ok: false, error: { code: "not_implemented", message: "repo_mcp_servers" } } });
    await click($('button[aria-label="Actions for orders-api"]'));
    await click(menuItem("Edit…"));
    expect(fake.query).toHaveBeenCalledWith({ type: "repo_mcp_servers", repoId: "orders-api" });
    expect(block()).toBeNull();
    await click(buttonByText("Save"));
    expect(fake.command).toHaveBeenCalledWith({ type: "update_repo", repoId: "orders-api", baseBranch: setup.repos.find((repo) => repo.id === "orders-api")!.baseBranch, checks: setup.repos.find((repo) => repo.id === "orders-api")!.checks });
  });

  describe("in Edit repo", () => {
    const openEdit = async () => {
      await click($('button[aria-label="Actions for orders-api"]'));
      await click(menuItem("Edit…"));
    };
    const saved = (extra: object) => {
      const orders = setup.repos.find((repo) => repo.id === "orders-api")!;
      return { type: "update_repo", repoId: "orders-api", baseBranch: orders.baseBranch, checks: orders.checks, ...extra };
    };

    it("reads the servers and the switch of the repo, and a save that leaves the switch alone sends no choice", async () => {
      const fake = await mountWith({ repoMcp: { ok: true, data: { ...MCP, start: true } } });
      await openEdit();
      expect(line()).toBe("This repo defines 2 MCP servers: sql, logs · in .mcp.json");
      expect(mcpSwitch()?.getAttribute("aria-checked")).toBe("true");
      expect(block()?.querySelector(".rd-mcp-point")).toBeNull();
      await click(buttonByText("Save"));
      expect(fake.command).toHaveBeenCalledWith(saved({}));
    });

    it("turns the servers on and off with the form: the choice is sent with Save and never before", async () => {
      const fake = await mountWith({ repoMcp: { ok: true, data: MCP } });
      await openEdit();
      expect(mcpSwitch()?.getAttribute("aria-checked")).toBe("false");
      await click(mcpSwitch());
      expect(fake.command).not.toHaveBeenCalled();
      await click(buttonByText("Save"));
      expect(fake.command).toHaveBeenCalledWith(saved({ startMcpServers: true }));
    });

    it("sends Off when the servers were on", async () => {
      const fake = await mountWith({ repoMcp: { ok: true, data: { ...MCP, start: true } } });
      await openEdit();
      await click(mcpSwitch());
      await click(buttonByText("Save"));
      expect(fake.command).toHaveBeenCalledWith(saved({ startMcpServers: false }));
    });

    it("says which servers are new or changed since the switch was turned on, and starts one only after Start it too and Save", async () => {
      const fake = await mountWith({ repoMcp: { ok: true, data: { names: ["sql", "logs", "metrics"], more: 0, files: [".mcp.json"], start: true, changed: ["metrics"] } } });
      await openEdit();
      const point = () => block()?.querySelector(".rd-mcp-point")?.textContent;
      expect(point()).toBe("!warning New or changed since you turned this on: metrics · not started · Start it too");
      expect(block()?.textContent).toContain("On for sql and logs. Save after “Start it too” to start metrics as well.");
      await click([...block()!.querySelectorAll("button")].find((button) => button.textContent === "Start it too"));
      expect(point()).toBe("Will start when you save: metrics");
      expect(fake.command).not.toHaveBeenCalled();
      await click(buttonByText("Save"));
      expect(fake.command).toHaveBeenCalledWith(saved({ approveMcpServers: ["metrics"] }));
    });

    it("drops the new-or-changed point and the approval when the switch is turned off", async () => {
      const fake = await mountWith({ repoMcp: { ok: true, data: { names: ["sql", "metrics"], more: 0, files: [".mcp.json"], start: true, changed: ["metrics"] } } });
      await openEdit();
      await click([...block()!.querySelectorAll("button")].find((button) => button.textContent === "Start it too"));
      await click(mcpSwitch());
      expect(block()?.querySelector(".rd-mcp-point")).toBeNull();
      await click(buttonByText("Save"));
      expect(fake.command).toHaveBeenCalledWith(saved({ startMcpServers: false }));
    });

    it("shows no new-or-changed point while the switch is Off, and says Start them too for several", async () => {
      await mountWith({ repoMcp: { ok: true, data: { ...MCP, changed: ["sql"] } } });
      await openEdit();
      expect(block()?.querySelector(".rd-mcp-point")).toBeNull();

      await click(buttonByText("Cancel"));
      await act(async () => root.unmount());
      root = createRoot(container);
      await mountWith({ repoMcp: { ok: true, data: { names: ["sql", "logs", "metrics"], more: 0, files: [".mcp.json"], start: true, changed: ["logs", "metrics"] } } });
      await openEdit();
      expect(block()?.querySelector(".rd-mcp-point")?.textContent).toBe("!warning New or changed since you turned this on: logs, metrics · not started · Start them too");
    });

    it("takes the focus to the switch when the dialog is opened from a result card", async () => {
      const fake = fakeBridge(CONNECTED, { reply: (query) => (query.type === "repo_mcp_servers" ? { ok: true, data: MCP } : undefined) });
      const orders = setup.repos.find((repo) => repo.id === "orders-api")!;
      await act(async () => root.render(<RepoDialog bridge={fake.bridge} repo={orders} focusMcp onClose={() => undefined} />));
      expect(document.activeElement).toBe(mcpSwitch());
    });
  });
});
