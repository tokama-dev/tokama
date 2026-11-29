import type { WorkflowStepView, WorkflowView } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { planAndBuild } from "../testing/workflows.js";
import { BOX_HEIGHT, COMPACT_BOX_HEIGHT, DEFAULT_WIDTH, flowOf, MIN_BOX } from "./flow.js";

const [plan, build, review] = planAndBuild.steps as [WorkflowStepView, WorkflowStepView, WorkflowStepView];
const withSteps = (...steps: WorkflowStepView[]) => ({ steps }) as Pick<WorkflowView, "steps">;

describe("flowOf", () => {
  const flow = flowOf(planAndBuild);

  it("puts Start, the steps and Finish in one row, with an arrow between neighbours", () => {
    expect(flow.nodes.map((node) => [node.kind, node.label])).toEqual([
      ["start", "Start"],
      ["step", "Plan"],
      ["step", "Build"],
      ["step", "Review"],
      ["finish", "Finish"],
    ]);
    expect(flow.width).toBeLessThanOrEqual(DEFAULT_WIDTH);
    expect(flow.arrows).toHaveLength(4);
    for (const [i, arrow] of flow.arrows.entries()) {
      expect(arrow.x1).toBe(flow.nodes[i]!.x + flow.nodes[i]!.width);
      expect(arrow.x2).toBe(flow.nodes[i + 1]!.x);
    }
  });

  it("makes Start and Finish small pills and the steps equal boxes that share the width", () => {
    const [start, ...rest] = flow.nodes;
    const boxes = rest.filter((node) => node.kind === "step");
    expect(start!.width).toBeLessThan(boxes[0]!.width);
    expect(new Set(boxes.map((box) => box.width)).size).toBe(1);
    expect(boxes.map((box) => box.stepId)).toEqual(["plan", "build", "review"]);
    expect(boxes.every((box) => box.height === flow.boxHeight && box.y === flow.top)).toBe(true);
    // The last node ends within the width asked for.
    const last = flow.nodes.at(-1)!;
    expect(last.x + last.width).toBe(flow.width);
  });

  it("lays the boxes out to the width it is given, down to a minimum, then grows wider", () => {
    const wide = flowOf(planAndBuild, 1100);
    expect(wide.width).toBeGreaterThan(1000);
    expect(wide.compact).toBe(false);
    expect(wide.boxHeight).toBe(BOX_HEIGHT);
    const narrow = flowOf(planAndBuild, 300);
    const box = narrow.nodes.find((node) => node.kind === "step")!;
    expect(box.width).toBe(MIN_BOX);
    expect(narrow.width).toBeGreaterThan(300);
    expect(narrow.compact).toBe(true);
    expect(narrow.boxHeight).toBe(COMPACT_BOX_HEIGHT);
  });

  it("draws a retry over its own step and a review loop back to Build", () => {
    expect(flow.loops.map((loop) => [loop.kind, loop.from, loop.to, loop.label])).toEqual([
      ["self", 2, 2, "checks fail · retry, up to 3"],
      ["back", 3, 2, "changes asked · back to Build, up to 3"],
    ]);
    const [self, back] = flow.loops;
    expect(self!.path.startsWith(`M${flow.nodes[2]!.x + flow.nodes[2]!.width / 2 + 16} ${flow.top}`)).toBe(true);
    // The back line leaves Review's bottom and ends on Build's bottom.
    const bottom = flow.top + flow.boxHeight;
    expect(back!.path).toMatch(new RegExp(`^M${flow.nodes[3]!.x + flow.nodes[3]!.width / 2} ${bottom} C.* ${flow.nodes[2]!.x + flow.nodes[2]!.width / 2} ${bottom}$`));
    expect(back!.labelY).toBeGreaterThan(bottom);
    expect(flow.height).toBeGreaterThan(back!.labelY);
  });

  it("says the whole flow in words", () => {
    expect(flow.description).toBe(
      "Start → Plan → Build → Review → Finish. Loops: Build tries again when its checks fail, up to 3 attempts; Review sends the work back to Build when it asks for changes and checks again after each fix, up to 3 round trips, then asks you.",
    );
  });

  it("draws a failed step's back: below, deeper for each further loop", () => {
    const twoBacks = flowOf(withSteps(plan, { ...build, ifFailed: { action: "back", stepId: "plan" } } as WorkflowStepView, review));
    expect(twoBacks.loops.map((loop) => [loop.kind, loop.from, loop.to, loop.label])).toEqual([
      ["back", 2, 1, "checks fail · back to Plan, up to 3"],
      ["back", 3, 2, "changes asked · back to Build, up to 3"],
    ]);
    expect(twoBacks.loops[1]!.labelY).toBeGreaterThan(twoBacks.loops[0]!.labelY);
    // No self loop: the row starts near the top.
    expect(twoBacks.top).toBeLessThan(flow.top);
    expect(twoBacks.description).toContain("Build sends the work back to Plan when its checks fail and runs again after it, up to 3 round trips, then asks you");
  });

  it("puts a shorter back line nearer the row than a longer one that comes first, so they do not cross", () => {
    const again = { ...build, id: "build-again", name: "Build again", ifFailed: { action: "back", stepId: "plan" } } as WorkflowStepView;
    const last = { ...review, ifChangesRequested: { action: "back", stepId: "build-again" } } as WorkflowStepView;
    const crossing = flowOf(withSteps(plan, build, again, last));
    const backs = crossing.loops.filter((loop) => loop.kind === "back");
    // In step order the longer line comes first: Build again → Plan (span 2), then Review → Build again (span 1).
    expect(backs.map((loop) => [loop.from, loop.to])).toEqual([
      [3, 1],
      [4, 3],
    ]);
    expect(backs[1]!.labelY).toBeLessThan(backs[0]!.labelY);
  });

  it("draws no failure loop for a reviewer step, only its changes loop", () => {
    const onlyFailed = flowOf(withSteps(plan, { ...review, ifFailed: { action: "back", stepId: "plan" }, ifChangesRequested: { action: "ask" } } as WorkflowStepView));
    expect(onlyFailed.loops).toEqual([]);
    expect(onlyFailed.description).not.toContain("when it fails");
    const both = flowOf(withSteps(plan, build, { ...review, ifFailed: { action: "back", stepId: "plan" }, ifChangesRequested: { action: "back", stepId: "build" } } as WorkflowStepView));
    expect(both.loops.filter((loop) => loop.from === 3).map((loop) => loop.label)).toEqual(["changes asked · back to Build, up to 3"]);
  });

  it("draws a back: to the same step as a self loop", () => {
    const same = flowOf(withSteps({ ...build, ifFailed: { action: "back", stepId: "build" } } as WorkflowStepView));
    expect(same.loops.map((loop) => [loop.kind, loop.label])).toEqual([["self", "checks fail · retry, up to 3"]]);
    expect(same.description).toContain("tries again when its checks fail, up to 3 attempts");
  });

  it("draws a review step's changes back to its own step as a retry", () => {
    const same = flowOf(withSteps({ ...review, id: build.id, ifChangesRequested: { action: "back", stepId: build.id }, maxAttempts: 2 } as WorkflowStepView));
    expect(same.loops.map((loop) => [loop.kind, loop.from, loop.to, loop.label])).toEqual([["self", 1, 1, "changes asked · retry, up to 2"]]);
    expect(same.description).toContain("Review tries again when it asks for changes, up to 2 attempts");
  });

  it("says 1 attempt, not 1 attempts", () => {
    const once = flowOf(withSteps({ ...build, ifFailed: { action: "retry" }, maxAttempts: 1 } as WorkflowStepView));
    expect(once.description).toContain("up to 1 attempt.");
  });

  it("has no loops for a straight workflow", () => {
    const straight = flowOf(withSteps(plan));
    expect(straight.loops).toEqual([]);
    expect(straight.description).toBe("Start → Plan → Finish. No loops.");
  });
});
