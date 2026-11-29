// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTarget } from "../settings/describe.js";
import { ToolProblemLine } from "./ToolProblem.js";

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

const architect: AgentTarget = { id: "architect", owner: "builtin", repoId: undefined };
const builder: AgentTarget = { id: "builder", owner: "repo", repoId: "orders-api" };
const buttons = () => [...container.querySelectorAll("button")];

describe("ToolProblemLine", () => {
  it("opens the one agent behind the line from a single change link", async () => {
    const open = vi.fn();
    await act(async () => root.render(<ToolProblemLine text="Builder runs on Claude Code, which is not installed." cliId="claude-code" state="not_installed" agents={[builder]} names={["Builder"]} onOpenAgent={open} />));
    expect(buttons().map((el) => el.textContent)).toEqual(["Change in Settings › Agents"]);
    await act(async () => buttons()[0]?.click());
    expect(open).toHaveBeenCalledExactlyOnceWith(builder);
  });

  it("gives each of several agents its own link, and each opens its own agent", async () => {
    const open = vi.fn();
    await act(async () => root.render(<ToolProblemLine text="Architect and Builder run on Claude Code, which is not installed." cliId="claude-code" state="not_installed" agents={[architect, builder]} names={["Architect", "Builder"]} onOpenAgent={open} />));
    expect(buttons().map((el) => el.textContent)).toEqual(["Architect", "Builder"]);
    await act(async () => buttons()[1]?.click());
    expect(open).toHaveBeenLastCalledWith(builder);
    await act(async () => buttons()[0]?.click());
    expect(open).toHaveBeenLastCalledWith(architect);
  });

  it("offers the update page for a tool that needs a fix, and the install page only for a missing one", async () => {
    const line = (state: "needs_fix" | "not_installed") => <ToolProblemLine text="Builder runs on Codex CLI 0.169.0, which is too old." cliId="codex-cli" state={state} agents={[builder]} names={["Builder"]} onOpenAgent={undefined} />;
    await act(async () => root.render(line("needs_fix")));
    expect(container.querySelector("a")?.textContent).toBe("How to update Codex CLI ↗");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://tokama.dev/docs/install-codex-cli");
    expect(container.querySelector("p")?.getAttribute("role")).toBe("status");
    await act(async () => root.render(line("not_installed")));
    expect(container.querySelector("a")?.textContent).toBe("How to install Codex CLI ↗");
  });

  it("has no change link without a way to open an agent", async () => {
    await act(async () => root.render(<ToolProblemLine text="Builder runs on Claude Code, which is not installed." cliId="claude-code" state="not_installed" agents={[builder]} names={["Builder"]} onOpenAgent={undefined} />));
    expect(buttons()).toEqual([]);
  });
});
