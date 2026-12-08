// @vitest-environment happy-dom
import type { ItemRecord, WorkflowSummary } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPulses } from "../ui/AnswerButton.js";
import { Card } from "./Card.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  forgetPulses();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const COMMIT = "a".repeat(40);
const workflow = { id: "builtin/quick-fix", name: "Quick fix" } as unknown as WorkflowSummary;
const check = { command: "pnpm test", passed: true, exitCode: 0 };
const done = (fields: Record<string, unknown> = {}): ItemRecord =>
  ({
    schemaVersion: 1,
    id: "item_1",
    kind: "task",
    workflowId: workflow.id,
    title: "Fix the null check",
    text: "",
    repoIds: ["orders-api"],
    privacy: "local_only",
    state: "done",
    createdAt: 0,
    cardLine: "commit 3f2a9c1 · tokama/00000011",
    steps: [{ name: "Run checks", state: "passed", stage: "verifying", data: "none", attempts: [{ attempt: 1, result: "passed", checks: [check] }] }],
    outcome: { kind: "done", commits: [{ repoId: "orders-api", commit: COMMIT }] },
    ...fields,
  }) as unknown as ItemRecord;

const line = (item: ItemRecord): string | undefined => {
  act(() => root.render(<Card item={item} agents={[]} selected={false} onSelect={() => undefined} now={60_000} />));
  return container.querySelector(".card-line")?.textContent ?? undefined;
};

describe("Card marks", () => {
  const draw = (item: ItemRecord, agents: unknown[] = []) => act(() => root.render(<Card item={item} agents={agents as never} selected={false} onSelect={() => undefined} now={60_000} />));

  it("shows no workflow icon and no agent dot, only the agent's name in grey", () => {
    const working = done({ state: "running", steps: [{ name: "Build", state: "running", stage: "working", data: "none", agentId: "builder" }] });
    draw(working, [{ id: "builder", name: "Builder", cliId: "claude-code", model: "sonnet", runsOn: "cloud" }]);
    expect(container.querySelector(".tpl-icon")).toBeNull();
    expect(container.querySelector(".agent-dot")).toBeNull();
    expect(container.querySelector(".card-agent .agent-name")?.textContent).toBe("Builder");
    expect(container.querySelector(".card-agent .agent-name")?.hasAttribute("data-agent")).toBe(false);
    // "working" keeps its breathing dot, because the word is beside it.
    expect(container.querySelector(".card-working")?.textContent).toBe("working");
    expect(container.querySelectorAll("[data-breathe]")).toHaveLength(0);
  });
});

describe("Card repo", () => {
  const repoOf = (item: ItemRecord): Element | null => {
    act(() => root.render(<Card item={item} agents={[]} selected={false} onSelect={() => undefined} now={60_000} />));
    return container.querySelector(".card-meta > span:first-child");
  };

  it("names the repos in the monospace font, and says 'No repo' for an item with none", () => {
    const withRepo = repoOf(done());
    expect(withRepo?.textContent).toBe("orders-api");
    expect(withRepo?.classList.contains("mono")).toBe(true);
    const without = repoOf(done({ repoIds: [], workFolder: "scratch" }));
    expect(without?.textContent).toBe("No repo");
    expect(without?.classList.contains("mono")).toBe(false);
  });
});

describe("Card top line", () => {
  const top = (item: ItemRecord): string | undefined => {
    act(() => root.render(<Card item={item} agents={[]} selected={false} onSelect={() => undefined} now={60_000} />));
    return container.querySelector(".card-privacy")?.textContent ?? undefined;
  };

  it("says that an item started with Commit by itself commits by itself, and says nothing for one that asks", () => {
    expect(top(done({ commitByItself: true }))).toContain("commits by itself");
    expect(top(done())).not.toContain("commits by itself");
  });
});

describe("Card line", () => {
  it("shows the facts, not the commit, on a done card before any finish action", () => {
    expect(line(done())).toBe("checks 1/1");
    expect(line(done({ finish: { worktreeRemoved: false } }))).toBe("checks 1/1");
  });

  it("keeps the facts while a merge runs or after one was refused, since nothing is merged", () => {
    expect(line(done({ finish: { worktreeRemoved: false, running: "merge" } }))).toBe("checks 1/1");
    expect(line(done({ finish: { worktreeRemoved: false, failed: { action: "merge", detail: "dirty", reason: "dirty_checkout" } } }))).toBe("checks 1/1");
  });

  it("goes back to the engine's line once the item is merged or discarded", () => {
    expect(line(done({ finish: { worktreeRemoved: true, merged: { baseBranch: "main", commit: COMMIT } } }))).toBe("commit 3f2a9c1 · tokama/00000011");
    expect(line(done({ finish: { worktreeRemoved: true } }))).toBe("commit 3f2a9c1 · tokama/00000011");
  });

  describe("Answer N", () => {
    const waiting = (unsure: number): ItemRecord =>
      done({
        state: "needs_you",
        decision: { id: "decision_aaaaaaaa-0000-4000-8000-000000000001", kind: "plan_approval", stepIndex: 0, question: "Build it this way?", choices: [{ id: "approve", label: "Approve" }] },
        steps: [
          {
            name: "Plan",
            state: "needs_you",
            stage: "working",
            data: "none",
            attempts: [
              { attempt: 1, result: "passed", checks: [], said: { source: "headline", headline: "Go.", points: [], morePoints: 0, bodyBytes: 10, plan: { choices: Array.from({ length: unsure }, (_, at) => ({ open: `Q${at}`, picked: "a", unsure: true as const })), moreChoices: 0, reach: [], risks: [], moreRisks: 0 } } },
            ],
          },
        ],
      });
    const drawn = (item: ItemRecord, onOpenFull: ((id: string, answer?: boolean) => void) | undefined, onSelect: (id: string) => void = () => undefined) =>
      act(() => root.render(<Card item={item} agents={[]} selected={false} onSelect={onSelect} onOpenFull={onOpenFull} now={60_000} />));

    it("sits beside the card's button, not inside it, and opens the questions", () => {
      const onOpenFull = vi.fn();
      drawn(waiting(2), onOpenFull);
      const button = container.querySelector<HTMLElement>(".card-wrap > .answer-btn")!;
      expect(button.textContent).toBe("Answer 2→");
      expect(container.querySelector(".card .answer-btn")).toBeNull();
      expect(button.getAttribute("data-ring")).toBe("once");
      act(() => button.click());
      expect(onOpenFull).toHaveBeenCalledExactlyOnceWith("item_1", true);
    });

    it("a card that waits for you opens the full view; any other card selects", () => {
      const onOpenFull = vi.fn();
      const onSelect = vi.fn();
      drawn(waiting(0), onOpenFull, onSelect);
      act(() => container.querySelector<HTMLElement>(".card")!.click());
      expect(onOpenFull).toHaveBeenCalledExactlyOnceWith("item_1");
      expect(onSelect).not.toHaveBeenCalled();
      drawn(done({}), onOpenFull, onSelect);
      act(() => container.querySelector<HTMLElement>(".card")!.click());
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("item_1");
      expect(onOpenFull).toHaveBeenCalledOnce();
    });

    it("a card with no open question has no button, and the button showing later keeps the card's element", () => {
      drawn(waiting(0), vi.fn());
      expect(container.querySelector(".answer-btn")).toBeNull();
      const before = container.querySelector(".card");
      drawn(waiting(2), vi.fn());
      expect(container.querySelector(".answer-btn")).not.toBeNull();
      expect(container.querySelector(".card")).toBe(before);
      drawn(waiting(2), undefined);
      expect(container.querySelector(".answer-btn")).toBeNull();
      expect(container.querySelector(".card-wrap")).toBeNull();
    });
  });

  it("says where the pull request stands, with a symbol and the word: ↗ open, ⊘ closed, ✓ merged", () => {
    for (const [state, symbol] of [["open", "↗"], ["closed", "⊘"], ["merged", "✓"]] as const) {
      expect(line(done({ finish: { worktreeRemoved: false, pullRequest: { url: "https://github.com/a/b/pull/12", state } } })), state).toBe(`${symbol} PR #12 ${state}`);
    }
  });
});
