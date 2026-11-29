import type { UsageReport } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { NOW } from "../testing/sample.js";
import { noReading, payPerUse, planReport } from "../testing/usage.js";
import { LIST_ROWS, listsOf, type ToolList } from "./ranking-model.js";

const lists = (report: UsageReport, group: "workflow" | "item" = "workflow"): ToolList[] => listsOf(report.week!, report.clis, group, undefined, NOW);
const listFor = (report: UsageReport, cliId: string, group: "workflow" | "item" = "workflow") => lists(report, group).find((list) => list.cliId === cliId)!;
const step = (index: number) => planReport.week!.steps[index]!;

describe("ranking-model: the tree", () => {
  it("groups a tool's steps into workflows, with the steps under each, most used first at both levels", () => {
    const claude = listFor(planReport, "claude-code");
    expect(claude.workflows.map((node) => [node.templateId, node.text, node.facts])).toEqual([["builtin/plan-and-build", "~43%", "33 runs · 12 items"]]);
    expect(claude.workflows[0]?.steps.map((node) => [node.stepName, node.agentId, node.model, node.text, node.facts])).toEqual([
      ["Build", "local-builder", "sonnet", "~25%", "19 runs · 12 items"],
      ["Plan", "architect", "opus", "~19%", "14 runs · 12 items"],
    ]);
    // Plan and build on Codex CLI is a node of Codex CLI's tree: shares of two tools never add.
    expect(listFor(planReport, "codex-cli").workflows.map((node) => [node.templateId, node.text])).toEqual([["builtin/plan-and-build", "~15%"]]);
  });

  it("lists a step's items, then what the rest took together as the part of the step the items leave", () => {
    const build = listFor(planReport, "claude-code").workflows[0]!.steps[0]!;
    expect(build.items.map((item) => [item.title.length > 0, item.text, item.facts])).toEqual([[true, "~5.1%", "3 runs"], [true, "~3.9%", "2 runs"], [true, "~1.8%", "1 run"]]);
    expect(build.more).toEqual({ count: 9, text: "~14%" });
    const none = { ...planReport, week: { ...planReport.week!, steps: planReport.week!.steps.map((entry) => (entry.stepId === "build" ? { ...entry, itemCount: 3 } : entry)) } } as UsageReport;
    expect(listFor(none, "claude-code").workflows[0]!.steps[0]!.more).toBeUndefined();
  });

  it("makes the same step on two models two step nodes, and sorts a tie by key", () => {
    const twice = { ...planReport, week: { ...planReport.week!, steps: [step(1), { ...step(1), model: "opus" }, step(2)] } } as UsageReport;
    const node = listFor(twice, "claude-code").workflows[0]!;
    expect(node.steps.map((entry) => [entry.stepName, entry.model])).toEqual([["Build", "opus"], ["Build", "sonnet"], ["Plan", "opus"]]);
    expect(node.text).toBe("~68%");
  });

  it("counts a workflow's items once from the item rows, not as the most of its steps, and marks a count the report may have cut", () => {
    const base = planReport.week!;
    const rows = (count: number) => Array.from({ length: count }, (_, n) => ({ ...base.items[0]!, itemId: `item-${n}` }));
    // Build on two models and Plan: their item counts are 2, 1 and 3, but the workflow ran on five items.
    const split = { ...planReport, week: { ...base, steps: [{ ...step(1), itemCount: 2 }, { ...step(1), model: "opus", itemCount: 1 }, { ...step(2), itemCount: 3 }], items: [...rows(5), base.items.at(-1)!] } } as UsageReport;
    expect(listFor(split, "claude-code").workflows[0]?.facts).toBe("52 runs · 5 items");
    // At the report's cap of 50 item rows the count may be a lower bound.
    const capped = { ...planReport, week: { ...base, items: [...rows(49), base.items.at(-1)!] } } as UsageReport;
    expect(listFor(capped, "claude-code").workflows[0]?.facts).toBe("33 runs · 49+ items");
    expect(listFor({ ...capped, week: { ...capped.week!, items: capped.week!.items.slice(1) } } as UsageReport, "claude-code").workflows[0]?.facts).toBe("33 runs · 48 items");
  });

  it("sums a workflow's tokens, shares and cost, and keeps its cost an estimate when one step's is", () => {
    const priced = listFor(payPerUse, "claude-code").workflows[0]!;
    expect(priced.unit).toBe("cost");
    expect(priced.value).toBeCloseTo(30.2);
    expect(priced.text).toBe("≈ $30.20");
    expect(priced.steps.map((node) => node.text)).toEqual(["$16.10", "$11.40", "≈ $2.70"]);
    const part = listFor(noReading, "claude-code").workflows[0]!;
    expect([part.unit, part.text]).toEqual(["use", "70%"]);
    // A tool with no limit counts tokens.
    expect(listFor(planReport, "ollama").workflows[0]).toMatchObject({ unit: "tokens", text: "404k" });
  });

  it("keeps the helpers and Outside Tokama out of every workflow, as rows of their own on the list's scale", () => {
    const claude = listFor(planReport, "claude-code");
    expect(claude.rows.map((row) => [row.kind, row.name, row.model])).toEqual([["helpers", "Tokama helpers", "haiku"]]);
    expect(claude.outside).toMatchObject({ kind: "outside", name: "Outside Tokama", text: "~20%" });
    expect(claude.scale).toBeCloseTo(43.4);
    expect(claude.workflows.flatMap((node) => node.steps.map((entry) => entry.stepName))).not.toContain("Tokama helpers");
    expect(claude.header).toBe("Weekly limit");
  });

  it("counts the top 8 by workflow, whatever its steps", () => {
    const steps = Array.from({ length: LIST_ROWS + 2 }, (_, n) => ({ ...step(1), templateId: `flow-${n}`, sharePercent: 10 - n * 0.4 }));
    const many = { ...planReport, week: { ...planReport.week!, steps } } as UsageReport;
    expect(listFor(many, "claude-code").workflows).toHaveLength(LIST_ROWS + 2);
    expect(listFor(many, "claude-code").workflows.map((node) => node.templateId).slice(0, 2)).toEqual(["flow-0", "flow-1"]);
  });
});

describe("ranking-model: the Item view", () => {
  it("has no tree, and its rows carry their workflow and agents", () => {
    const claude = listFor(planReport, "claude-code", "item");
    expect(claude.workflows).toEqual([]);
    expect(claude.rows.filter((row) => row.kind === "item")).toHaveLength(12);
    expect(claude.rows[0]).toMatchObject({ templateId: "builtin/plan-and-build", agentIds: ["architect", "local-builder"] });
    expect(claude.rows.filter((row) => row.kind === "helpers").map((row) => [row.templateId, row.agentIds])).toEqual([[undefined, undefined]]);
  });
});
