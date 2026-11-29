// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentChip, AgentName, agentHue, BackendMark } from "./agent.js";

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

describe("agentHue", () => {
  it("gives the first three agents their colours, then neutral", () => {
    const agents = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    expect(["a", "b", "c", "d", "gone"].map((id) => agentHue(id, agents))).toEqual([1, 2, 3, "neutral", "neutral"]);
  });

  it("gives Tokama, which has no agent id, the neutral colour", () => {
    expect(agentHue(undefined, [{ id: "a" }])).toBe("neutral");
  });
});

describe("AgentName", () => {
  it("is the name as text only, grey until it is coloured", () => {
    act(() => root.render(<AgentName name="Builder" hue={2} />));
    const name = container.querySelector(".agent-name")!;
    expect(name.textContent).toBe("Builder");
    expect(name.hasAttribute("data-agent")).toBe(false);
    expect(name.children).toHaveLength(0);
    act(() => root.render(<AgentName name="Builder" hue={2} coloured />));
    expect(container.querySelector(".agent-name")?.getAttribute("data-agent")).toBe("2");
  });
});

describe("BackendMark", () => {
  it("is the tool's neutral monogram, named for assistive tech and as a hover title when it stands alone", () => {
    act(() => root.render(<BackendMark cliId="codex-cli" named />));
    expect(container.querySelector("img, svg")).toBeNull();
    const mono = container.querySelector(".backend-mono")!;
    expect(mono.textContent).toBe("CX");
    expect(mono.getAttribute("role")).toBe("img");
    expect(mono.getAttribute("aria-label")).toBe("Codex CLI");
    expect(mono.getAttribute("title")).toBe("Codex CLI");
  });

  it("hides from assistive tech, with no title, where the name is printed beside it", () => {
    act(() => root.render(<BackendMark cliId="claude-code" />));
    const mono = container.querySelector(".backend-mono")!;
    expect(mono.textContent).toBe("CC");
    expect(mono.getAttribute("aria-hidden")).toBe("true");
    expect(mono.hasAttribute("title")).toBe(false);
  });

  it("keeps its name but drops the title when asked, for a mark inside something with its own tooltip", () => {
    act(() => root.render(<BackendMark cliId="ollama" named hoverName={false} />));
    const mono = container.querySelector(".backend-mono")!;
    expect(mono.getAttribute("aria-label")).toBe("Ollama");
    expect(mono.hasAttribute("title")).toBe(false);
  });
});

describe("AgentChip", () => {
  it("shows the name, grey unless coloured, and what the screen adds, with the screen's class", () => {
    act(() =>
      root.render(
        <AgentChip agent={{ name: "Architect", hue: 1 }} className="nr-agent">
          <span className="mono">CC</span>
        </AgentChip>,
      ),
    );
    const chip = container.querySelector(".agent-chip")!;
    expect(chip.className).toBe("agent-chip nr-agent");
    expect(chip.querySelector(".agent-name")?.hasAttribute("data-agent")).toBe(false);
    expect(chip.querySelector(".agent-dot")).toBeNull();
    expect(chip.textContent).toBe("ArchitectCC");
    act(() => root.render(<AgentChip agent={{ name: "Architect", hue: 1 }} coloured />));
    expect(container.querySelector(".agent-name")?.getAttribute("data-agent")).toBe("1");
  });

  it("draws no tool mark of its own: an agent is its name", () => {
    act(() => root.render(<AgentChip agent={{ name: "Architect", hue: 1 }} />));
    expect(container.querySelector(".backend-mono")).toBeNull();
    expect(container.querySelector(".agent-chip")?.textContent).toBe("Architect");
  });

  it("cuts a long name with an ellipsis when asked", () => {
    act(() => root.render(<AgentChip agent={{ name: "Orders builder", hue: "neutral" }} ellipsis />));
    expect(container.querySelector(".agent-chip .ellipsis")?.textContent).toBe("Orders builder");
  });
});
