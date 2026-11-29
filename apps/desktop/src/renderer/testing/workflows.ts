// Test data for the Workflows page, shaped like the sample engine's workflow files: one that loads
// (Plan and build, with a retry and a review loop) and one with problems. Plain literals cast to the
// engine types; workflows/describe.test.ts checks them against the engine schemas.
import type { WorkflowDetail, WorkflowEntry, WorkflowStepView, WorkflowView } from "@tokama/core";

const step = (fields: { readonly id: string; readonly name: string; readonly agentId: string } & Record<string, unknown>): WorkflowStepView =>
  ({ doneWhen: "agent finishes", ifFailed: { action: "ask" }, maxAttempts: 1, data: "none", sees: [], connections: [], commands: [], ...fields }) as unknown as WorkflowStepView;

export const planAndBuild = {
  schemaVersion: 2,
  ref: "orders-api/plan-and-build",
  id: "plan-and-build",
  source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/plan-and-build.yaml" },
  name: "Plan and build",
  icon: "hammer",
  color: "sky",
  uses: { repos: { picked: "edit", named: [] }, connections: [], commands: [] },
  start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
  budget: { timeMinutes: 90 },
  finish: ["commit", "pull-request"],
  steps: [
    step({
      id: "plan",
      name: "Plan",
      agentId: "architect",
      doneWhen: "you approve",
      data: "repo-and-diff",
      instructionsFile: "instructions/plan.md",
      agentAccess: { name: "Architect", owner: "builtin", cliId: "claude-code", model: "opus", role: "You plan the change and name the files it touches.", edit: false, commands: [], web: false },
    }),
    step({
      id: "build",
      name: "Build",
      agentId: "local-builder",
      doneWhen: "checks pass",
      checks: { from: "repo" },
      ifFailed: { action: "retry" },
      maxAttempts: 3,
      sees: ["plan"],
      agentAccess: { name: "Local builder", owner: "builtin", cliId: "claude-code", model: "qwen3-coder:30b", edit: true, commands: ["pnpm test"], web: false },
    }),
    step({ id: "review", name: "Review", agentId: "reviewer", doneWhen: "reviewer approves", ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 2, data: "repo-and-diff" }),
  ],
} as unknown as WorkflowView;

export const planEntry = {
  origin: "orders-api",
  file: ".tokama/workflows/plan-and-build.yaml",
  ref: "orders-api/plan-and-build",
  name: "Plan and build",
  icon: "hammer",
  color: "sky",
  problemCount: 0,
  openable: true,
} as unknown as WorkflowEntry;

export const flakyEntry = {
  origin: "checkout-web",
  file: ".tokama/workflows/flaky-test-fix.yaml",
  ref: "checkout-web/flaky-test-fix",
  problemCount: 2,
  openable: false,
} as unknown as WorkflowEntry;

export const builtinEntry = { origin: "builtin", file: "builtin/quick-fix", ref: "builtin/quick-fix", name: "Quick fix", icon: "screwdriver-wrench", color: "sky", problemCount: 0, openable: false } as unknown as WorkflowEntry;

export const planDetail = {
  entry: planEntry,
  workflow: planAndBuild,
  problems: [],
  warnings: [],
  text: "format: 1\nname: Plan and build\n",
  textTooLarge: false,
  path: "/work/orders-api/.tokama/workflows/plan-and-build.yaml",
} as unknown as WorkflowDetail;

export const flakyDetail = {
  entry: flakyEntry,
  workflow: null,
  problems: [
    { line: 3, message: 'Step "review" uses agent "reviewr", which is not set up. Did you mean "reviewer"?' },
    { line: 5, message: 'Step "review": "if_changes_requested" goes back to "buld", which is not a step in this workflow. Did you mean "build"?' },
  ],
  warnings: [],
  text: "format: 1\nname: Flaky test fix\n    agent: reviewr\n  - id: x\n      back: buld\n",
  textTooLarge: false,
  path: null,
} as unknown as WorkflowDetail;
