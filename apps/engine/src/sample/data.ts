// The sample data set of the fake engine mode: one set of repos, connections, agents and workflows, and items in
// every board stage, of both kinds and both privacy modes, one of them waiting for a decision.
// Plain JSON shapes; sample.ts parses them with the engine's schemas when it loads them.
// The "working" investigation is the one the tick moves (and loops); the others stay put.
import { randomUUID } from "node:crypto";
import type { AgentAccess, CliHealth, DecisionId, EvidenceNote, FlagKind } from "@tokama/core";
import { agentTool } from "../real/clis.js";
import { NO_REPO_MCP, type RepoMcpFound } from "../repo-mcp.js";
import { sampleConnections } from "./connections.js";

/** The MCP servers the sample repos' files define: orders-api has two, and the switch for them is Off (nothing is stored, as for every sample repo). */
export function sampleRepoMcp(repoId: string): RepoMcpFound {
  return repoId === "orders-api" ? { files: [".mcp.json"], servers: { sql: "sample", logs: "sample" } } : NO_REPO_MCP;
}

/**
 * The files of the sample diffs that a flag counts, for a diff query that asks for one flag; a flag
 * not listed counts none. A line flag lists the numbers of its flagged lines in each file, a file flag `null`.
 */
export const sampleFlagFiles: Partial<Record<FlagKind, Readonly<Record<string, readonly number[] | null>>>> = {
  checks_off: { "src/sync/worker.ts": [45] },
  tests_skipped: { "src/sync/worker.test.ts": [94] },
  tests_edited: { "src/sync/worker.test.ts": null },
  deps: { "package.json": null, "pnpm-lock.yaml": null },
  outside_plan: { "docs/sync-dashboard.png": null, "fixtures/warehouses.json": null },
};

/** What the Quick change item's waiting change comes to: four flags, on the files of `sampleDiff`. */
export const quickChangeSummary = {
  files: 4,
  added: 1214,
  removed: 311,
  touches: [{ kind: "tests_edited", files: 1 }],
  flags: [
    { kind: "checks_off", count: 1, paths: ["src/sync/worker.ts"], more: 0 },
    { kind: "tests_skipped", count: 1, paths: ["src/sync/worker.test.ts"], more: 0 },
    { kind: "tests_edited", count: 1, paths: ["src/sync/worker.test.ts"], more: 0 },
    { kind: "outside_plan", count: 2, paths: ["docs/sync-dashboard.png", "fixtures/warehouses.json"], more: 0 },
  ],
};

export const DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b6c";
/** The Quick change item's question: approve the diff it shows. */
export const DIFF_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b6d";

/** The Plan approval item's question: approve the plan its Plan step wrote, which changed no files. */
export const PLAN_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b6e";

/** The plan item without choice, reach and risk lines: its question. */
export const PLAN_NO_LINES_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b70";

/** The Review limit item's question: Review asked for changes, Build fixed them, and Review may not run again. */
export const LIMIT_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b6f";

/** The Setup failed item's question: the setup command failed before the checks, so they did not run. */
export const SETUP_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b70";

/** The change with a Builder's doubt: its "Commit this change?" question. */
export const DOUBTS_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b81";

/** The plan with the agent's own questions: its question. */
export const STRUCTURED_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b80";

/** The Agent question item's question: its Fix step asked which export to rename and changed no file. */
export const QUESTION_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b71";

/** The Nothing changed item's question: its Change step ended with no file changed, so no check ran. */
export const NOTHING_CHANGED_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b72";

/** The Findings ready item's question: "Done with these findings?" */
export const FINDINGS_DECISION_ID = "decision_5e1c9a7b-3f2d-4c8e-9a6b-1d2e3f4a5b73";

/** The row text of an investigation that waits on its findings. */
export function findingsLine(next: string | undefined): string {
  return next === undefined ? "Findings are ready" : `Findings are ready · Next: ${next}`;
}

/** "Done with these findings?" as the engine asks it, again after each follow-up: Done, Ask a follow-up… and Stop. */
export function findingsDecision(now: number, stepIndex: number, id: string = `decision_${randomUUID()}`) {
  return {
    id: id as DecisionId,
    askedAt: now,
    kind: "findings_ready" as const,
    stepIndex,
    question: "Done with these findings?",
    session: "same" as const,
    choices: [
      { id: "findings_done", label: "Done" },
      { id: "reply", label: "Ask a follow-up…" },
      { id: "stop", label: "Stop" },
    ],
  };
}

/** What the sample agent answers to a follow-up, one after the other: a headline and the one piece of evidence it adds. */
export const FOLLOW_UP_ANSWERS: readonly { readonly headline: string; readonly evidence: EvidenceNote }[] = [
  { headline: "No: the same query for the day before the deploy shows no payment timeouts.", evidence: { where: "error log, the 24 hours before 14:02", what: "no payment timeouts", check: "checked" } },
  { headline: "Only card payments are affected: orders paid by invoice went through.", evidence: { where: "orders-api/src/payments/invoice.ts:21", what: "invoice orders do not call the payments client", check: "checked" } },
];

export const ITEM_IDS = {
  /** An Investigate incident item whose last step waits on its findings: Done, Ask a follow-up… or Stop. */
  findingsReady: "item_1a2b3c4d-0021-4a1b-8c1d-000000000021",
  /** A Quick change task whose agent declined and changed no file: it waits for your note, with no Approve. */
  nothingChanged: "item_1a2b3c4d-001f-4a1b-8c1d-00000000001f",
  /** A Quick change task that you ended after its agent changed nothing: stopped, its empty worktree removed. */
  nothingChangedEnded: "item_1a2b3c4d-0020-4a1b-8c1d-000000000020",
  /** A Quick change task whose agent asked which export to rename: it waits for your reply, with two suggested answers. */
  agentQuestion: "item_1a2b3c4d-001d-4a1b-8c1d-00000000001d",
  /** A Quick change task whose agent asked a question that you ended without answering: stopped, nothing changed. */
  agentQuestionStopped: "item_1a2b3c4d-001e-4a1b-8c1d-00000000001e",
  /** A Quick change task whose agent asked, got an answer, and ran: a script it ran committed on the item branch, so the item stopped. */
  answeredThenStopped: "item_1a2b3c4d-0022-4a1b-8c1d-000000000022",
  /** A Quick change task (Commit by itself on) whose setup command failed before its checks: the checks did not run, and it waits for you. */
  setupFailed: "item_1a2b3c4d-0017-4a1b-8c1d-000000000017",
  queued: "item_1a2b3c4d-0001-4a1b-8c1d-000000000001",
  working: "item_1a2b3c4d-0002-4a1b-8c1d-000000000002",
  needsYou: "item_1a2b3c4d-0003-4a1b-8c1d-000000000003",
  verifying: "item_1a2b3c4d-0004-4a1b-8c1d-000000000004",
  review: "item_1a2b3c4d-0005-4a1b-8c1d-000000000005",
  done: "item_1a2b3c4d-0006-4a1b-8c1d-000000000006",
  flaky: "item_1a2b3c4d-0007-4a1b-8c1d-000000000007",
  building: "item_1a2b3c4d-0008-4a1b-8c1d-000000000008",
  failed: "item_1a2b3c4d-0009-4a1b-8c1d-000000000009",
  quickChange: "item_1a2b3c4d-0010-4a1b-8c1d-000000000010",
  /** A done task with a commit on its branch: Finish offers Merge, Open PR and Discard. */
  finished: "item_1a2b3c4d-0011-4a1b-8c1d-000000000011",
  /** A Plan and build task whose Plan step waits for your approval of the plan. */
  planApproval: "item_1a2b3c4d-0012-4a1b-8c1d-000000000012",
  /** A Plan and build task whose Review step stopped at its limit after Build fixed what it asked for. */
  reviewLimit: "item_1a2b3c4d-0013-4a1b-8c1d-000000000013",
  /** An Ask item that ended done: the answer is the result, nothing was committed and its worktree is gone. */
  ask: "item_1a2b3c4d-0014-4a1b-8c1d-000000000014",
  /** A done task that changed dependencies and no second agent reviewed: its risk is high. */
  dependencyUpgrade: "item_1a2b3c4d-0015-4a1b-8c1d-000000000015",
  /** A done task that changed binary files only: its risk is not rated. */
  imageSwap: "item_1a2b3c4d-0016-4a1b-8c1d-000000000016",
  /** A Quick change task whose change waits for approval with a doubt of its Builder on the same card. */
  builderDoubts: "item_1a2b3c4d-0033-4a1b-8c1d-000000000033",
  /** A Plan and build task whose plan carries the agent's own questions: pick one, yes or no, pick several, free text and a line that could not be read. */
  structuredQuestions: "item_1a2b3c4d-0032-4a1b-8c1d-000000000032",
  /** A Plan and build task whose Plan step waits for approval, and whose agent wrote no choice, reach and risk lines. */
  planNoLines: "item_1a2b3c4d-0018-4a1b-8c1d-000000000018",
  /** An Ask item that read two more repos and ended done: its answer names the repo the cause is in. */
  askRepos: "item_1a2b3c4d-0019-4a1b-8c1d-000000000019",
  /** An Ask item that reads two more repos and is still running. */
  askReposRunning: "item_1a2b3c4d-001a-4a1b-8c1d-00000000001a",
  /** An Ask item over three repos that you stopped: its worktree is left, and the read copy of payments-api, which the agent changed. */
  askReposStopped: "item_1a2b3c4d-001b-4a1b-8c1d-00000000001b",
  /** A done task whose pull request was merged on GitHub: its card and drawer say "PR #131 merged". */
  mergedPr: "item_1a2b3c4d-0023-4a1b-8c1d-000000000023",
  /** A done Plan and build task whose Build ran three times and Review twice: the card sums up the whole item, and the attempts show how it got there. */
  wholeItem: "item_1a2b3c4d-001c-4a1b-8c1d-00000000001c",
  /** A done Plan and build task with a note of yours that the Builder and the Reviewer both say was kept, with real places: its risk is low. */
  noteKept: "item_1a2b3c4d-0025-4a1b-8c1d-000000000025",
  /** A done Plan and build task with a note of yours that the Builder says was not kept and the Reviewer says was kept: its risk is high. */
  noteNotKept: "item_1a2b3c4d-0024-4a1b-8c1d-000000000024",
} as const;

const agents = {
  /** The built-in Analyst of Ask. */
  analyst: { id: "analyst", name: "Analyst", cliId: "claude-code", model: "opus", runsOn: "cloud", icon: "circle-question" },
  architect: { id: "architect", name: "Architect", cliId: "claude-code", model: "opus", runsOn: "cloud", icon: "compass" },
  investigator: { id: "local-investigator", name: "Local investigator", cliId: "claude-code", model: "qwen3-coder:30b", runsOn: "local", icon: "magnifying-glass" },
  reviewer: { id: "reviewer", name: "Reviewer", cliId: "codex-cli", model: "gpt-5-codex", runsOn: "cloud", icon: "eye" },
  /** The built-in Investigator of Investigate incident. */
  incidentInvestigator: { id: "investigator", name: "Investigator", cliId: "claude-code", model: "opus", runsOn: "cloud", icon: "magnifying-glass" },
  builder: { id: "local-builder", name: "Local builder", cliId: "claude-code", model: "qwen3-coder:30b", runsOn: "local", icon: "hammer" },
  /** Shared by the orders-api repo. */
  repoBuilder: { id: "orders-builder", name: "Orders builder", cliId: "claude-code", model: "qwen3-coder:30b", runsOn: "local", icon: "hammer" },
  /** Edits on Codex CLI. */
  codexBuilder: { id: "codex-builder", name: "Codex builder", cliId: "codex-cli", model: "gpt-6.2-sol", runsOn: "cloud", icon: "hammer" },
};

/**
 * What each sample agent may do and who owns it, as the engine resolves it for a workflow step:
 * a built-in, a personal agent, and a repo's agent with more power than the built-ins have.
 */
const access = {
  analyst: { name: "Analyst", owner: "builtin", cliId: "claude-code", model: "opus", role: "You answer a question about the code and change nothing.", edit: false, shell: true, web: false },
  architect: { name: "Architect", owner: "builtin", cliId: "claude-code", model: "opus", role: "You plan the change and name the files it touches.", edit: false, shell: true, web: false },
  investigator: { name: "Investigator", owner: "builtin", cliId: "claude-code", model: "opus", role: "You find the cause of an incident from evidence and change nothing.", edit: false, shell: true, web: true },
  "local-investigator": { name: "Local investigator", owner: "personal", cliId: "claude-code", model: "qwen3-coder:30b", role: "You find the cause from logs and queries, and change nothing.", edit: false, shell: false, web: false },
  reviewer: { name: "Reviewer", owner: "builtin", cliId: "codex-cli", model: "gpt-5-codex", role: "You review a diff you did not write.", edit: false, shell: true, web: false },
  "local-builder": { name: "Local builder", owner: "builtin", cliId: "claude-code", model: "qwen3-coder:30b", role: "You make the change the plan describes, in the worktree.", edit: true, shell: true, web: false },
  "codex-builder": { name: "Codex builder", owner: "personal", cliId: "codex-cli", model: "gpt-6.2-sol", role: "You make the change in the worktree, on Codex CLI.", edit: true, shell: true, web: false },
  /** A repo's own agent: it may use the web too, which the list shows in amber. */
  "orders-builder": {
    name: "Orders builder",
    owner: "repo",
    repoId: "orders-api",
    cliId: "claude-code",
    model: "qwen3-coder:30b",
    role: "You change orders-api and keep its migrations reversible.",
    edit: true,
    shell: true,
    web: true,
  },
} as const;

/** What the sample agent `id` may do, as the Workflows page shows it for a step; undefined for an unknown agent. The setup reply parses these same objects, so their shape is checked there. */
export function sampleAgentAccess(id: string): AgentAccess | undefined {
  const found: unknown = (access as Readonly<Record<string, unknown>>)[id];
  return found as AgentAccess | undefined;
}

const workflows = {
  emergency: {
    id: "builtin/emergency-investigator",
    name: "Emergency investigator",
    kind: "investigation",
    icon: "fire",
    color: "rose",
    connections: [
      { connectionId: "app-insights-prod", access: "query" },
      { connectionId: "postgres-prod", access: "read-only" },
      { connectionId: "azure-prod", access: "reader" },
    ],
    start: { needs: ["text"], askBeforeCloud: false },
    warnings: [],
    steps: [
      { name: "Triage", stage: "working", agentId: "local-investigator", data: "none" },
      {
        name: "Query logs, metrics and slow traces",
        stage: "working",
        agentId: "local-investigator",
        data: "none",
        uses: [
          { connectionId: "app-insights-prod", access: "query" },
          { connectionId: "postgres-prod", access: "read-only" },
        ],
      },
      { name: "Find the cause", stage: "working", agentId: "local-investigator", data: "none" },
      { name: "Propose a fix", stage: "review", agentId: "architect", data: "summary-after-approval" },
    ],
  },
  slowQuery: {
    id: "builtin/db-slow-query",
    name: "DB slow query check",
    kind: "investigation",
    icon: "database",
    color: "clay",
    connections: [{ connectionId: "postgres-prod", access: "read-only" }],
    start: { needs: ["text"], askBeforeCloud: false },
    warnings: [],
    steps: [
      {
        name: "Collect slow queries",
        stage: "working",
        agentId: "local-investigator",
        data: "none",
        uses: [{ connectionId: "postgres-prod", access: "read-only" }],
      },
      { name: "Explain plans", stage: "working", agentId: "local-investigator", data: "none" },
      { name: "Summarize", stage: "review", agentId: "local-investigator", data: "none" },
    ],
  },
  planAndBuild: {
    id: "builtin/plan-and-build",
    name: "Plan and build",
    kind: "task",
    icon: "hammer",
    color: "sky",
    connections: [],
    start: { needs: ["text", "repo"], askBeforeCloud: false },
    warnings: [],
    steps: [
      { name: "Plan", stage: "working", agentId: "architect", data: "repo-and-diff" },
      { name: "Build", stage: "working", agentId: "orders-builder", data: "none" },
      { name: "Run checks", stage: "verifying", data: "none", checks: { from: "repo" } },
      { name: "Review", stage: "review", agentId: "reviewer", data: "repo-and-diff" },
    ],
  },
  quickChange: {
    id: "builtin/quick-change",
    name: "Quick change",
    kind: "task",
    icon: "bolt",
    color: "rose",
    connections: [],
    start: { needs: ["text", "repo"], askBeforeCloud: false, commitByItself: true },
    warnings: [],
    steps: [{ name: "Change", stage: "review", agentId: "local-builder", data: "none" }],
  },
  reviewOnly: {
    id: "builtin/review-only",
    name: "Review code",
    kind: "investigation",
    icon: "eye",
    color: "slate",
    connections: [],
    start: { needs: ["text", "repo"], askBeforeCloud: false, readsRepos: true },
    warnings: [],
    steps: [{ name: "Review", stage: "review", agentId: "reviewer", data: "repo-and-diff" }],
  },
  ask: {
    id: "builtin/ask",
    name: "Ask",
    kind: "investigation",
    icon: "circle-question",
    color: "sand",
    connections: [],
    start: { needs: ["text", "repo"], askBeforeCloud: false, readsRepos: true },
    warnings: [],
    steps: [{ name: "Answer", stage: "review", agentId: "analyst", data: "repo-and-diff" }],
  },
  investigate: {
    id: "builtin/investigate-incident",
    name: "Investigate incident",
    kind: "investigation",
    icon: "magnifying-glass",
    color: "clay",
    connections: [],
    start: { needs: ["text", "repo"], askBeforeCloud: false },
    // All three types, none required: New work has no fields for them yet, so a required one would block the sample.
    inputs: [
      { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: false },
      { id: "ticket", label: "Ticket id", type: "line", required: false },
      { id: "alert", label: "Alert", type: "text", required: false },
    ],
    warnings: [],
    steps: [
      { name: "Investigate", stage: "working", agentId: "investigator", data: "repo-and-diff" },
      { name: "Challenge", stage: "review", agentId: "investigator", data: "repo-and-diff" },
    ],
  },
  /**
   * A cloud step that starts: the other three states of the line "Results from X go to Y" next to the
   * blocked one of "Orders slow path". The first send to an AI service, one the connection has used
   * before (quiet), and a call that its environment can route elsewhere than the company's own service.
   * The step ids in the lines are the step names in kebab case.
   */
  latencyReview: {
    id: "builtin/orders-latency-review",
    name: "Orders latency review",
    kind: "investigation",
    icon: "magnifying-glass",
    color: "sand",
    connections: [
      { connectionId: "app-insights-prod", access: "query" },
      { connectionId: "azure-prod", access: "read-only" },
      { connectionId: "grafana-prod", access: "read-only" },
    ],
    connectionLines: [
      { connectionId: "app-insights-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["review"] },
      { connectionId: "azure-prod", cliId: "claude-code", provider: "Anthropic", firstTime: false, stepIds: ["review"] },
      { connectionId: "grafana-prod", cliId: "claude-code", provider: "Anthropic", routed: true, firstTime: true, stepIds: ["review"] },
    ],
    start: { needs: ["text"], askBeforeCloud: false },
    warnings: [],
    steps: [
      {
        name: "Review",
        stage: "working",
        agentId: "architect",
        data: "results",
        uses: [
          { connectionId: "app-insights-prod", access: "query" },
          { connectionId: "azure-prod", access: "read-only" },
          { connectionId: "grafana-prod", access: "read-only" },
        ],
      },
    ],
  },
  /**
   * Cloud steps that name connections: the lines "Results from X go to Y", one for a connection whose
   * results would go out for the first time and one for the sample connection set to Local AI only,
   * which blocks the start. The step ids in the lines are the step names in kebab case.
   */
  cloudInvestigation: {
    id: "builtin/orders-slow-path",
    name: "Orders slow path",
    kind: "investigation",
    icon: "magnifying-glass",
    color: "teal",
    connections: [
      { connectionId: "app-insights-prod", access: "query" },
      { connectionId: "postgres-prod", access: "read-only" },
    ],
    connectionLines: [
      { connectionId: "app-insights-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["query-logs"] },
      { connectionId: "postgres-prod", cliId: "claude-code", provider: "Anthropic", firstTime: true, stepIds: ["check-orders"], blocked: { reason: "local_ai_only", stepId: "check-orders" } },
    ],
    start: { needs: ["text"], askBeforeCloud: false },
    warnings: [],
    steps: [
      { name: "Query logs", stage: "working", agentId: "architect", data: "results", uses: [{ connectionId: "app-insights-prod", access: "query" }] },
      { name: "Check orders", stage: "working", agentId: "architect", data: "results", uses: [{ connectionId: "postgres-prod", access: "read-only" }] },
    ],
  },
};

/** The workflow with what each step's agent may do and the tool it runs on, as the engine's setup reply carries them. */
function withAccess<T extends { steps: readonly { agentId?: string }[] }>(workflow: T, clis: readonly CliHealth[]) {
  return {
    ...workflow,
    steps: workflow.steps.map((step) => {
      const agentAccess = step.agentId === undefined ? undefined : access[step.agentId as keyof typeof access];
      if (agentAccess === undefined) return step;
      const tool = agentTool({ name: agentAccess.name, cliId: agentAccess.cliId }, clis);
      return { ...step, agentAccess, ...(tool !== undefined && { agentTool: tool }) };
    }),
  };
}

/** The AI CLIs of the sample machine: both installed and logged in, except `missingCli` (sample mode for trying a step whose tool is missing). */
function sampleClis(missingCli: string | undefined): CliHealth[] {
  const claude: CliHealth = { cliId: "claude-code", installed: true, loggedIn: true, version: "2.1.331" };
  const codex: CliHealth = { cliId: "codex-cli", installed: true, loggedIn: true, version: "0.172.0" };
  const gone = (health: CliHealth): CliHealth => ({ cliId: health.cliId, installed: false, loggedIn: false, message: `${health.cliId === "codex-cli" ? "Codex CLI" : "Claude Code"} is not installed.` });
  return [claude, codex].map((health) => (health.cliId === missingCli ? gone(health) : health));
}

/** The sample setup. `missingCli`: the id of an AI CLI to show as not installed. */
export function sampleSetupFor(missingCli?: string) {
  const clis = sampleClis(missingCli);
  return {
    repos: [
      { id: "orders-api", baseBranch: "main", checks: ["pnpm test", "pnpm lint"], setup: "pnpm install --frozen-lockfile", path: "~/code/orders-api" },
      { id: "checkout-web", baseBranch: "main", checks: ["npm test"] },
      { id: "inventory-service", baseBranch: "develop", checks: [] },
      { id: "payments-api", baseBranch: "main", checks: [], path: "~/code/payments-api" },
      // Kept on this machine: no cloud agent may read it, also as a repo an Ask only reads.
      { id: "ledger", baseBranch: "main", checks: [], path: "~/code/ledger", localOnly: true },
      // Its folder is not there now.
      { id: "archive-api", baseBranch: "main", checks: [], path: "~/code/archive-api", folder: "missing" },
    ],
    connections: sampleConnections.map((connection) => ({
      id: connection.id,
      name: connection.name,
      type: connection.type,
      ...(connection.account === undefined ? {} : { account: connection.account }),
      ...(connection.localAiOnly === true ? { localAiOnly: true as const } : {}),
      ...(connection.ticked.length > 0 ? { ticked: [...connection.ticked] } : {}),
    })),
    agents: [agents.analyst, agents.architect, agents.investigator, agents.reviewer, agents.incidentInvestigator, agents.builder, agents.repoBuilder, agents.codexBuilder],
    workflows: [workflows.emergency, workflows.slowQuery, workflows.planAndBuild, workflows.quickChange, workflows.reviewOnly, workflows.ask, workflows.investigate, workflows.cloudInvestigation, workflows.latencyReview].map((workflow) => withAccess(workflow, clis)),
    health: { git: { ok: true, version: "git version 2.54.0" }, clis, gh: { installed: true, loggedIn: true }, secrets: { ok: true }, config: [] },
  };
}

export const sampleSetup = sampleSetupFor();

type StepState = "pending" | "running" | "needs_you" | "passed" | "failed";

/** What ends each step of a sample workflow, as the engine records it on an item's steps (the workflow summary does not carry it). */
const DONE_WHEN: Readonly<Record<string, readonly string[]>> = {
  [workflows.emergency.id]: ["agent finishes", "agent finishes", "agent finishes", "you approve"],
  [workflows.slowQuery.id]: ["agent finishes", "agent finishes", "you approve"],
  [workflows.planAndBuild.id]: ["you approve", "agent finishes", "checks pass", "reviewer approves"],
  [workflows.quickChange.id]: ["you approve"],
  [workflows.reviewOnly.id]: ["reviewer approves"],
  [workflows.ask.id]: ["agent finishes"],
  [workflows.investigate.id]: ["agent finishes", "you approve"],
  [workflows.cloudInvestigation.id]: ["agent finishes", "agent finishes"],
  [workflows.latencyReview.id]: ["agent finishes"],
};

/** The workflow's steps with these states and detail lines (a passed step without one says "passed"). */
function steps(workflow: { id: string; steps: readonly object[] }, states: readonly StepState[], details: Record<number, string> = {}) {
  return workflow.steps.map((workflowStep: { checks?: unknown }, index) => {
    // Item steps carry no checks; the workflow summary does.
    const step = { ...workflowStep };
    delete step.checks;
    const state = states[index] ?? "pending";
    const detail = details[index] ?? (state === "passed" ? "passed" : undefined);
    const doneWhen = DONE_WHEN[workflow.id]?.[index];
    return { ...step, ...(doneWhen !== undefined && { doneWhen }), state, ...(detail ? { detail } : {}) };
  });
}

/** The steps of a Quick change item started with "Commit by itself when the checks pass" on: its one step waits for checks, not for you. */
function autoSteps(states: readonly StepState[], details: Record<number, string> = {}) {
  return steps(workflows.quickChange, states, details).map((step) => ({ ...step, doneWhen: "checks pass" }));
}

const MINUTE = 60_000;
/**
 * The time `minutes` before `now`: a fixed offset, at any hour. Just after midnight the older sample
 * items fall into yesterday, as they would for real work; the sample never bends its ages to the
 * day, so it holds the same shape whenever the app starts.
 */
export function ago(now: number, minutes: number): number {
  return now - minutes * MINUTE;
}

/** How long each sample attempt worked, by step and attempt: a few minutes each. */
const ATTEMPT_MS = [252_000, 185_000, 431_000, 96_000, 318_000];
/** A running sample attempt started this long ago. */
const RUNNING_FOR_MS = 192_000;
/** The done sample item's first step waited this long for your approval. */
export const SAMPLE_WAIT_MS = 6 * MINUTE;

interface RawAttempt {
  readonly attempt: number;
  readonly [field: string]: unknown;
}
interface RawStep {
  readonly state: string;
  readonly attempts?: readonly RawAttempt[] | undefined;
  readonly [field: string]: unknown;
}
interface RawItem {
  readonly id: string;
  readonly state: string;
  readonly createdAt: number;
  readonly steps: readonly RawStep[];
  readonly [field: string]: unknown;
}

/**
 * The item with attempt times as the engine derives them from the log: each attempt one after the
 * other from shortly after the item was created, a running attempt started a few minutes ago, and
 * the working time of ended steps and of the ended item. Squeezed to fit before `now` when an item is too young for its attempts.
 */
function withTimes(item: RawItem, now: number, waits: Readonly<Record<number, number>> = {}): RawItem {
  const ended = item.state === "done" || item.state === "failed";
  const plan = item.steps.map((step, index) => {
    const attempts = step.attempts ?? (step.state === "passed" ? [{ attempt: 1, result: "passed", checks: [] }] : []);
    return attempts.map((attempt, n) => ATTEMPT_MS[(index + n) % ATTEMPT_MS.length]!);
  });
  const total = plan.flat().reduce((sum, ms) => sum + ms, 0) + Object.values(waits).reduce((sum, ms) => sum + ms, 0);
  const room = now - item.createdAt - 2 * 20_000 - (ended ? 0 : RUNNING_FOR_MS);
  const scale = total > 0 ? Math.max(0, Math.min(1, room / total)) : 1;
  let at = item.createdAt + 20_000;
  let first: number | undefined;
  const steps = item.steps.map((step, index) => {
    const attempts: RawAttempt[] = (step.attempts ?? (step.state === "passed" ? [{ attempt: 1, result: "passed", checks: [] }] : [])).map((attempt, n) => {
      const durationMs = Math.round(plan[index]![n]! * scale);
      // An attempt that has its own times keeps them: an item that went round a review loop ran its steps in turns.
      const timed = typeof attempt["startedAt"] === "number" ? attempt : { ...attempt, startedAt: at, endedAt: at + durationMs, durationMs };
      first ??= at;
      at += durationMs + 5_000;
      return timed;
    });
    const waitedMs = waits[index];
    if (waitedMs !== undefined) at += Math.round(waitedMs * scale);
    if (step.state === "running") {
      const startedAt = Math.min(now, Math.max(at, now - RUNNING_FOR_MS));
      attempts.push({ attempt: attempts.length + 1, startedAt, checks: [] });
    }
    const worked = attempts.reduce((sum, attempt) => sum + (typeof attempt["durationMs"] === "number" ? attempt["durationMs"] : 0), 0);
    return {
      ...step,
      ...(attempts.length > 0 && { attempts }),
      ...((step.state === "passed" || step.state === "failed") && attempts.length > 0 && { durationMs: worked }),
      ...(waitedMs !== undefined && { waitedMs: Math.round(waitedMs * scale) }),
    };
  });
  const waited = Object.values(waits).reduce((sum, ms) => sum + Math.round(ms * scale), 0);
  return { ...item, steps, ...(ended && first !== undefined && { durationMs: at - 5_000 - first - waited }) };
}

/**
 * The attempts of the whole-item sample, by step, with their own times: Build ran three times (the
 * first failed its checks, the third followed the reviewer's change) and Review twice, so the
 * attempts are not in the order of the steps. Run checks ran after each Build attempt.
 */
function wholeItemAttempts(now: number) {
  // Tokama runs the checks itself: the attempt counted no command of an agent.
  const NOTHING_RAN = { commands: 0, files: 0, questions: 0, errors: 0 };
  const said = (headline: string, extra: Record<string, unknown> = {}) => ({ source: "headline", headline, points: [], morePoints: 0, bodyBytes: 120, ...extra });
  const check = (command: string, passed: boolean) => ({ command, passed, exitCode: passed ? 0 : 1 });
  const passing = ["pnpm typecheck", "pnpm lint", "pnpm test"].map((command) => check(command, true));
  const timed = (startedAgo: number, minutes: number) => ({ startedAt: ago(now, startedAgo), endedAt: ago(now, startedAgo - minutes), durationMs: minutes * MINUTE });
  return [
    [{ attempt: 1, result: "passed", why: "first", checks: [], ownSetup: false, launch: { cliId: "claude-code", model: "sonnet", shell: false, web: false }, reportedModel: "claude-sonnet-5-5", ...timed(238, 4), ran: { commands: 3, files: 0, questions: 1, errors: 0 }, servers: ["sql", "logs"], said: said("A plan with 2 choices: the state mark on the Finish line, and the write-up button filled.") }],
    [
      { attempt: 1, result: "passed", why: "first", checks: [], ...timed(232, 6), ran: { commands: 7, files: 3, questions: 0, errors: 1 }, said: said("Added the state mark to the Finish line, with tests."), delta: { files: 5, added: 48, removed: 10 } },
      {
        attempt: 2,
        result: "passed",
        why: "checks_failed",
        checks: [],
        ...timed(216, 3),
        ran: { commands: 4, files: 1, questions: 0, errors: 0 },
        // Four servers over the step's attempts: its row names the first three and "+1 more".
        servers: ["sql", "logs", "tickets", "metrics"],
        said: said("The Finish line shows its state mark, with tests.", { since: "Fixed the type error in finish-view.test.ts." }),
        delta: { files: 1, added: 3, removed: 2 },
      },
      {
        attempt: 3,
        result: "passed",
        why: "changes_requested",
        checks: [],
        ...timed(200, 3),
        ran: { commands: 3, files: 1, questions: 0, errors: 0 },
        said: said("The Finish line shows its state mark, and the write-up button keeps its fill.", { since: "Kept the write-up button filled; one test added." }),
        delta: { files: 2, added: 7, removed: 3 },
      },
    ],
    [
      { attempt: 1, result: "failed", detail: "`pnpm typecheck` exited 1.", checks: [check("pnpm typecheck", false), check("pnpm lint", true)], ...timed(226, 1), ran: NOTHING_RAN },
      { attempt: 2, result: "passed", checks: passing, ...timed(213, 1), ran: NOTHING_RAN },
      { attempt: 3, result: "passed", checks: passing, ...timed(196, 1), ran: NOTHING_RAN },
    ],
    [
      {
        attempt: 1,
        result: "failed",
        detail: "The reviewer asked for changes.",
        checks: [],
        ...timed(210, 2),
        ran: { commands: 2, files: 0, questions: 0, errors: 1 },
        said: said("One change is needed: the write-up button loses its fill.", { review: { mustFix: [{ where: "apps/desktop/src/renderer/drawer/ResultCard.tsx", what: "the write-up button loses its fill when there is no commit" }], moreMustFix: 0 } }),
      },
      { attempt: 2, result: "passed", checks: [], ...timed(193, 2), ran: { commands: 2, files: 0, questions: 0, errors: 0 }, said: said("The change is complete and approved, with two follow-ups.", { points: ["The write-up button keeps its fill when an item has no commit.", "No test covers an item that has two commits."], bodyBytes: 420, review: { mustFix: [], moreMustFix: 0 } }) },
    ],
  ];
}

/** What the agent of the done Quick change item said: a headline and three points. */
const SAID_WITH_POINTS = {
  source: "headline",
  headline: "Fixed the null check in cart totals: a line without a price now counts as 0.",
  points: ["Added a test for a line with no price.", "Did not change how discounts round.", "Not run against the staging catalog."],
  morePoints: 0,
  // Less than the output's size on the Output tab: the block is not counted.
  bodyBytes: 180,
};

/** What the slow query item's agent said: a write-up to read, so a headline and a read time. */
const SAID_MUST_READ = {
  source: "headline",
  headline: "A missing index on order_items(order_id) is the cause; adding it cuts the query from 900 ms to 4 ms.",
  points: ["Unsure: whether finance relied on the old report numbers since the change."],
  morePoints: 0,
  bodyBytes: 3_480,
  readMinutes: 4,
  findings: {
    evidence: [
      { where: "db/schema.sql:212", what: "order_items has no index on order_id, only on its own id" },
      { where: "EXPLAIN on prod, 25 Nov 09:40", what: "sequential scan over 3.1 million rows, 900 ms" },
      { where: "the same query on staging with the index", what: "index scan, 4 ms" },
    ],
    moreEvidence: 0,
    next: "Add the index with CREATE INDEX CONCURRENTLY and re-run the query plan.",
  },
};

/** What the Reviewer said when Review asked for changes after Build: two must-fix lines with their place in the code. */
const SAID_REVIEW_MUST = {
  source: "headline",
  headline: "The change follows the plan, but the start card still changes layout while it fades and nothing tests it.",
  points: [],
  morePoints: 0,
  bodyBytes: 1_320,
  review: {
    mustFix: [
      { where: "src/start-card.css:31", what: "the start card changes layout while it fades out, so its two lines jump onto one" },
      { where: "src/start-card.test.tsx", what: "no test checks that the card keeps its height while it fades" },
    ],
    moreMustFix: 0,
  },
};

/** What the Architect said of the stock reservation plan: a must-read with two points, and its choices, reach and risks. */
const SAID_PLAN = {
  source: "headline",
  headline: "Reserve stock at checkout and release it when an order is cancelled: 6 files, one reversible migration.",
  points: ["The reserve call adds a network hop to checkout; it times out after 2 s and checkout then fails safe.", "Nothing is changed until Build runs."],
  morePoints: 0,
  bodyBytes: 1_480,
  readMinutes: 2,
  plan: {
    choices: [
      { open: "Hold time", picked: "30 minutes, then released", means: "an abandoned cart blocks stock for half an hour" },
      { open: "When to reserve", picked: "at checkout, before the payment step", means: "an unpaid order holds stock until it expires" },
      { open: "Inventory service down", picked: "checkout fails with \"out of stock\"", means: "no order is taken without a reservation" },
      { open: "Cancelled order", picked: "release at once", unsure: true },
    ],
    moreChoices: 0,
    reach: [
      { kind: "files", value: "6 files: 4 in inventory-service, 2 in orders-api" },
      { kind: "deps", none: true },
      { kind: "services", value: "inventory-service POST /reservations", note: "called by orders-api when an order is placed" },
      { kind: "secrets", none: true, note: "the call uses the existing service token" },
    ],
    risks: ["The reserve call adds a network hop to checkout.", "The migration adds a table; DROP TABLE undoes it."],
    moreRisks: 0,
  },
};

/** What the Architect said of the weather plan: one Unsure choice with the risk that belongs to it, and four questions, one of each answer type and one line that could not be read. */
const SAID_STRUCTURED = {
  source: "headline",
  headline: "Fetch the weather from Open-Meteo and draw it on the night sky: 3 files, nothing new to install.",
  points: ["The page calls the weather service itself when it loads."],
  morePoints: 0,
  bodyBytes: 900,
  readMinutes: 1,
  plan: {
    choices: [{ open: "Weather source", picked: "Open-Meteo, called by the page", means: "decides who talks to an outside service", unsure: true }, { open: "Refresh", picked: "every 15 min" }],
    moreChoices: 0,
    reach: [
      { kind: "files", value: "3 files in lobby-display" },
      { kind: "deps", none: true },
      { kind: "services", value: "api.open-meteo.com", note: "called by the page when it runs" },
      { kind: "secrets", none: true },
    ],
    risks: ["Each visitor's browser sends its IP address to Open-Meteo.", "A free service with no uptime promise."],
    moreRisks: 0,
    riskLinks: [{ risk: 0, choice: 0 }],
  },
  asks: {
    questions: [
      { title: "Use the real sunrise and sunset?", type: "pick", options: ["Yes", "No"], picks: [1], why: "With fixed hours the sun shows in the dark on winter mornings." },
      { title: "What should the sky show?", type: "multi", options: ["Sun or moon", "Clouds", "Rain", "Snow", "Wind"], picks: [0, 1, 2], why: "Each one is a drawing to build and test." },
      { title: "Where is the display?", type: "text", options: ["Rotterdam"], picks: [0], why: "The weather is fetched for this place." },
      { title: "Should the page keep the last weather when it reloads, maybe for an hour or so?", type: "text", options: [], picks: [], unread: true },
    ],
    moreQuestions: 0,
  },
};

/** What the Architect says of the note the engineer sent the first plan back with: the plan does not keep the second part of it. */
const PLAN_NOTE_ANSWER = { note: 1, kept: false, where: "src/orders/cancel.ts:57", what: "the plan adds a reserved flag to the cancel response", place: "found" } as const;

/** The Architect's first plan for the same item: it held stock for 60 minutes, so the second plan marks that row as changed. */
const SAID_PLAN_FIRST = {
  ...SAID_PLAN,
  plan: {
    ...SAID_PLAN.plan,
    choices: [{ open: "Hold time", picked: "60 minutes, then released", means: "an abandoned cart blocks stock for an hour" }, ...SAID_PLAN.plan.choices.slice(1)],
  },
};

/** The headline of the plan that waits without choice, reach and risk lines, with its read time. */
const SAID_PLAN_NO_LINES_PENDING = {
  source: "headline",
  headline: "Set document.title from the cart count in one effect in src/CartBadge.tsx.",
  points: ["One file changes; the title falls back to the shop name when the cart is empty."],
  morePoints: 0,
  bodyBytes: 620,
  readMinutes: 1,
  plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 },
};

/** What the Architect said of a plan without the choice, reach and risk lines: only the headline, so the cards show the fallback. */
const SAID_PLAN_NO_LINES = {
  source: "headline",
  headline: "Keep the start card's layout while it fades by moving the fade to opacity only.",
  points: [],
  morePoints: 0,
  bodyBytes: 420,
  plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 },
};

/** What the Architect answered to a question: a must-read answer with two points. */
const SAID_ANSWER = {
  source: "headline",
  headline: "About half a day: the list query already streams, so export is one new endpoint and one test file.",
  points: ["4 files in orders-api would change, no database change.", "Main risk: memory on ranges over 31 days."],
  morePoints: 0,
  bodyBytes: 1_020,
  readMinutes: 1,
  // Two pieces of evidence and no next step: the card says so.
  findings: {
    evidence: [
      { where: "src/orders/query.ts:30", what: "the list query already returns a cursor" },
      { where: "src/orders/routes.ts", what: "4 routes, none writes a file yet" },
    ],
    moreEvidence: 0,
  },
};

/** A one-line headline: no points, a small reply. */
export const SAID_ONE_LINE = { source: "headline", headline: "Added a /healthz route that returns 200 once the database answers.", points: [], morePoints: 0, bodyBytes: 90 };

/** A reply that had no headline block: its first lines stand in. */
export const SAID_FIRST_LINES = {
  source: "first_lines",
  headline: "Renamed the status enum values to match the API docs.",
  points: ["Updated the two call sites in the orders service.", "Left the old names in the migration history."],
  morePoints: 0,
  bodyBytes: 310,
};

/** The sample items, created minutes before `now`. */
export function sampleItems(now: number) {
  return rawItems(now).map((item) => withTimes(item, now, item.id === ITEM_IDS.finished ? { 0: SAMPLE_WAIT_MS } : {}));
}

/**
 * A Quick change task (Commit by itself on) whose setup command failed before its checks, apart from `sampleItems`: the
 * checks did not run, and it waits for you to run setup again, send its output to the agent or stop.
 */
export function sampleSetupItems(now: number): RawItem[] {
  return [
    withTimes(
      {
        schemaVersion: 1,
        id: ITEM_IDS.setupFailed,
        kind: "task",
        workflowId: workflows.quickChange.id,
        commitByItself: true,
        title: "Add order export endpoint",
        text: "Add GET /orders/export.csv to orders-api.",
        repoIds: ["orders-api"],
        privacy: "local_only",
        state: "needs_you",
        createdAt: ago(now, 8),
        cardLine: "Setup failed, checks not run: pnpm install --frozen-lockfile · exit 1",
        decision: {
          id: SETUP_DECISION_ID,
          askedAt: ago(now, 6),
          kind: "run_failure",
          stepIndex: 0,
          question: "Setup failed, so the checks did not run. Run them again?",
          setupFailed: {
            when: "checks",
            command: "pnpm install --frozen-lockfile",
            ended: "failed",
            exitCode: 1,
            durationMs: 12_000,
            lastLine: 'ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json',
            checksNotRun: 3,
          },
          choices: [
            { id: "rerun_setup", label: "Run setup and checks again" },
            { id: "send_to_agent", label: "Send the output to Local builder" },
            { id: "stop", label: "Stop" },
          ],
        },
        steps: autoSteps(["needs_you"], { 0: "waits for you" }).map((step) => ({
          ...step,
          runs: 1,
          maxAttempts: 3,
          attempts: [{ attempt: 1, checks: [], setup: { command: "pnpm install --frozen-lockfile", passed: false, exitCode: 1 } }],
        })),
      },
      now,
    ),
  ];
}

/** A done Quick change task (Commit by itself on) with a commit on its branch, its checks passed, and the change and risk the engine would rate for it. */
function changedItem(now: number, n: number, id: string, repo: string, minutesAgo: number, fields: { title: string; text: string; headline: string; change: object; risk: object; finish?: object }): RawItem {
  const commit = `${n}${"f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39"}`.slice(0, 40);
  return withTimes(
    {
      schemaVersion: 1,
      id,
      kind: "task",
      workflowId: workflows.quickChange.id,
      commitByItself: true,
      title: fields.title,
      text: fields.text,
      repoIds: [repo],
      privacy: "local_only",
      state: "done",
      createdAt: ago(now, minutesAgo),
      cardLine: `commit ${commit.slice(0, 7)} · tokama/000000${n}`,
      steps: autoSteps(["passed"]).map((step) => ({
        ...step,
        attempts: [
          {
            attempt: 1,
            result: "passed",
            checks: ["pnpm typecheck", "pnpm lint", "pnpm test"].map((command) => ({ command, passed: true, exitCode: 0 })),
            said: { source: "headline", headline: fields.headline, points: [], morePoints: 0, bodyBytes: 90 },
          },
        ],
      })),
      outcome: { kind: "done", detail: `Committed ${commit.slice(0, 12)} on tokama/000000${n}.`, commits: [{ repoId: repo, commit, branch: `tokama/000000${n}` }] },
      change: fields.change,
      risk: fields.risk,
      finish: fields.finish ?? { worktreeRemoved: false },
    },
    now,
  );
}

const SAMPLE_PUSH_TARGET = "github.com/northwind/orders-api";

/**
 * More done tasks, apart from `sampleItems`: one that changes dependencies and no second agent
 * reviewed (high), one that replaces binary files, whose lines Tokama cannot count (not rated),
 * one whose pull request was merged on the code host (low), and two that carry a note of yours.
 */
export function sampleChangedItems(now: number): RawItem[] {
  return [
    changedItem(now, 15, ITEM_IDS.dependencyUpgrade, "orders-api", 210, {
      title: "Upgrade the HTTP client in orders-api",
      text: "Upgrade the HTTP client library in orders-api to its latest minor version.",
      headline: "HTTP client 4.2 to 4.7; the retry option was renamed in 2 files.",
      change: { files: 5, added: 61, removed: 40, touches: [{ kind: "dependencies", files: 2 }], flags: [{ kind: "deps", count: 2, paths: ["package.json", "pnpm-lock.yaml"], more: 0 }] },
      risk: { level: "high", reasons: ["no_review_sensitive"] },
    }),
    changedItem(now, 16, ITEM_IDS.imageSwap, "checkout-web", 240, {
      title: "Replace the product images in checkout-web",
      text: "Convert the product images in checkout-web to WebP.",
      headline: "All 212 product images are now WebP.",
      change: { files: 212, unreadable: "binary_only", flags: [] },
      risk: { level: "not_rated", reasons: ["unreadable_change"] },
    }),
    // Opened as a pull request, then merged on GitHub: the drawer's read of its state found that out.
    changedItem(now, 17, ITEM_IDS.mergedPr, "orders-api", 300, {
      title: "Add the missing index on order_items",
      text: "Add an index on order_items(order_id) in orders-api.",
      headline: "Added the index on order_items(order_id) with a migration.",
      change: { files: 2, added: 14, removed: 3, touches: [{ kind: "tests_added", files: 1 }] },
      risk: { level: "low", reasons: ["small_checked"] },
      finish: { worktreeRemoved: false, pushTarget: SAMPLE_PUSH_TARGET, pushed: true, pullRequest: { url: `https://${SAMPLE_PUSH_TARGET}/pull/131`, state: "merged" } },
    }),
    ...notedItems(now),
  ];
}

/** What one agent said about a note: the claim, and Tokama's check of the place it named. */
interface SampleNoteAnswer {
  readonly note: number;
  readonly kept: boolean;
  readonly where: string;
  readonly what: string;
  readonly place: "in_change" | "outside_change" | "not_found";
}

/**
 * A done Plan and build task that has one note of yours (given at Plan) and a Reviewer that approved:
 * the Builder's and the Reviewer's answers to the note sit on the attempts that gave them and on the item.
 */
function notedItem(
  now: number,
  n: number,
  id: string,
  minutesAgo: number,
  fields: { title: string; text: string; note: string; builder: SampleNoteAnswer; reviewer: SampleNoteAnswer; headline: string; change: object; risk: object },
): RawItem {
  const commit = `${n}${"c4e7a9b1d2f3a5b6c7d8e9f0a1b2c3d4e5f6a7b"}`.slice(0, 40);
  const said = (headline: string, extra: Record<string, unknown> = {}) => ({ source: "headline", headline, points: [], morePoints: 0, bodyBytes: 150, ...extra });
  const attemptsOf = [
    [{ attempt: 1, result: "passed", checks: [], said: said("A plan with 1 choice, as you asked.") }],
    [{ attempt: 1, result: "passed", why: "first", checks: [], said: said(fields.headline, { notes: [fields.builder] }) }],
    [{ attempt: 1, result: "passed", checks: ["pnpm typecheck", "pnpm lint", "pnpm test"].map((command) => ({ command, passed: true, exitCode: 0 })) }],
    [{ attempt: 1, result: "passed", checks: [], said: said("The change is complete and approved.", { review: { mustFix: [], moreMustFix: 0 }, notes: [fields.reviewer] }) }],
  ];
  return withTimes(
    {
      schemaVersion: 1,
      id,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: fields.title,
      text: fields.text,
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "done",
      createdAt: ago(now, minutesAgo),
      cardLine: `commit ${commit.slice(0, 7)} · tokama/000000${n}`,
      steps: steps(workflows.planAndBuild, ["passed", "passed", "passed", "passed"]).map((step, index) => ({ ...step, attempts: attemptsOf[index] })),
      outcome: { kind: "done", detail: `Committed ${commit.slice(0, 12)} on tokama/000000${n}.`, commits: [{ repoId: "orders-api", commit, branch: `tokama/000000${n}` }] },
      notes: [
        {
          number: 1,
          text: fields.note,
          givenAt: "Plan",
          source: "request_changes",
          answers: [
            { by: "author", step: "Build", agentId: "orders-builder", answer: fields.builder },
            { by: "reviewer", step: "Review", agentId: "reviewer", answer: fields.reviewer },
          ],
        },
      ],
      change: fields.change,
      risk: fields.risk,
      finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api" },
    },
    now,
  );
}

/**
 * Two done tasks that carry a note of yours, for the "Your notes" block: both agents say it was kept,
 * at places Tokama found (low), and the Builder says it was not kept while the Reviewer says it was (high).
 */
function notedItems(now: number): RawItem[] {
  return [
    notedItem(now, 18, ITEM_IDS.noteKept, 270, {
      title: "Add a currency column to the orders CSV export",
      text: "Add a currency column to the orders CSV export in orders-api.",
      note: "Change only the orders CSV export. Leave the JSON export as it is.",
      headline: "The orders CSV export has a currency column; the JSON export is as it was.",
      builder: { note: 1, kept: true, where: "src/export/orders-csv.ts:41", what: "only the CSV writer gets the new column", place: "in_change" },
      reviewer: { note: 1, kept: true, where: "src/export/orders-json.test.ts:58", what: "the JSON export test passes unchanged", place: "outside_change" },
      change: { files: 3, added: 30, removed: 12, touches: [{ kind: "tests_added", files: 1 }] },
      risk: { level: "low", reasons: ["small_checked_reviewed"] },
    }),
    notedItem(now, 19, ITEM_IDS.noteNotKept, 300, {
      title: "Include tax in the receipt total",
      text: "Include tax in the receipt total in orders-api.",
      note: "Change only the receipt total. Leave the CSV export as it is.",
      headline: "The receipt total now includes tax; tests, typecheck and lint pass.",
      builder: { note: 1, kept: false, where: "src/export/csv.ts:88", what: "the export reads the new total", place: "in_change" },
      reviewer: { note: 1, kept: true, where: "src/receipt/total.ts:41", what: "only the total is changed", place: "in_change" },
      change: { files: 4, added: 34, removed: 8, touches: [{ kind: "tests_edited", files: 2 }], flags: [{ kind: "tests_edited", count: 2, paths: ["src/receipt/total.test.ts", "src/export/csv.test.ts"], more: 0 }] },
      risk: { level: "high", reasons: ["note_not_kept"] },
    }),
  ];
}

function rawItems(now: number): RawItem[] {
  const base = { schemaVersion: 1, workFolder: "worktree" as const };
  return [
    {
      ...base,
      id: ITEM_IDS.queued,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Add retry with backoff to the payment client",
      text: "Add retry with backoff to the payment client in orders-api. Retry 5xx and timeouts, at most 3 times.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "queued",
      createdAt: ago(now, 2),
      cardLine: "waiting for a free agent",
      steps: steps(workflows.planAndBuild, []),
    },
    {
      ...base,
      id: ITEM_IDS.working,
      kind: "investigation",
      workflowId: workflows.emergency.id,
      title: "Checkout latency spike",
      text: "Alert: checkout p95 latency above 1.5 s for 10 minutes (orders-api, prod).",
      repoIds: [],
      // Started with no repo: its agents work in a scratch folder of their own.
      workFolder: "scratch" as const,
      privacy: "local_and_cloud",
      state: "running",
      createdAt: ago(now, 14),
      cardLine: "p95 1.8s · 3 of 10 queries",
      steps: steps(workflows.emergency, ["passed", "running"], { 0: "scope: checkout, last 30 min", 1: "waits for App Insights query results" }),
    },
    {
      ...base,
      id: ITEM_IDS.building,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Paginate the orders list",
      text: "The orders list loads every order at once. Add cursor pagination to the API and the list.",
      repoIds: ["orders-api", "checkout-web"],
      privacy: "local_and_cloud",
      state: "running",
      createdAt: ago(now, 33),
      cardLine: "turn 18 of 40",
      steps: steps(workflows.planAndBuild, ["passed", "running"], { 0: "plan approved", 1: "waits for Orders builder on Ollama" }),
    },
    {
      ...base,
      id: ITEM_IDS.needsYou,
      kind: "investigation",
      workflowId: workflows.emergency.id,
      title: "Orders API returns 500 after deploy",
      text: "Alert: orders-api 5xx rate at 4% since the 14:02 deploy.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 41),
      cardLine: "cause found · null customer region",
      decision: {
        id: DECISION_ID,
        askedAt: ago(now, 38),
        stepIndex: 3,
        question: "Send this summary to Claude Code?",
        why: "Propose a fix runs on a cloud agent; its data rule sends a summary after your approval.",
        summaryText:
          "orders-api returns 500 on POST /orders since the 14:02 deploy. Cause: customers without a region " +
          "(about 3% of requests) hit a null reference in TaxCalculator. Evidence: 6 queries, error rate 4.1%. " +
          "Customer names and ids are redacted.",
        choices: [
          { id: "approve", label: "Approve and send" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: steps(workflows.emergency, ["passed", "passed", "passed", "needs_you"], { 0: "scope: orders-api, last 2 h", 1: "6 queries · 41 rows", 2: "null customer region in TaxCalculator", 3: "waits for your approval of the cloud step" }),
    },
    {
      ...base,
      id: ITEM_IDS.verifying,
      kind: "task",
      workflowId: workflows.quickChange.id,
      commitByItself: true,
      title: "Fix rounding in invoice totals",
      text: "Invoice totals are off by one cent for some multi-currency orders.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "running",
      createdAt: ago(now, 23),
      cardLine: "pnpm test · 212 of 340",
      // The agent finished and Tokama runs the checks: no agent works on the step now.
      steps: autoSteps(["running"], { 0: "runs pnpm test" }).map((step) => ({ ...step, agentId: undefined })),
    },
    {
      ...base,
      id: ITEM_IDS.review,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Add order export endpoint",
      text: "Add GET /orders/export that streams orders as CSV, filtered by date range.",
      repoIds: ["orders-api", "checkout-web"],
      privacy: "local_and_cloud",
      state: "running",
      createdAt: ago(now, 95),
      cardLine: "+184 −21 · 6 files",
      steps: steps(workflows.planAndBuild, ["passed", "passed", "passed", "running"], { 1: "+184 −21 · 6 files", 2: "pnpm test · 340 passed", 3: "waits for the Reviewer verdict" }),
    },
    {
      ...base,
      id: ITEM_IDS.done,
      kind: "investigation",
      workflowId: workflows.slowQuery.id,
      title: "Slow query on order_items",
      text: "order_items lookups take 900 ms at peak.",
      repoIds: [],
      workFolder: "scratch" as const,
      privacy: "local_only",
      state: "done",
      createdAt: ago(now, 180),
      cardLine: "missing index on order_items(order_id)",
      outcome: { kind: "done", at: ago(now, 110) },
      // The write-up is the thing to read: its headline comes with a read time.
      steps: steps(workflows.slowQuery, ["passed", "passed", "passed"]).map((step, index) =>
        index === 2 ? { ...step, attempts: [{ attempt: 1, result: "passed", checks: [], said: SAID_MUST_READ }] } : step,
      ),
    },
    {
      ...base,
      id: ITEM_IDS.finished,
      kind: "task",
      workflowId: workflows.quickChange.id,
      commitByItself: true,
      title: "Fix the null check in cart totals",
      text: "Cart totals crash when a line has no price. Fix the null check.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "done",
      createdAt: ago(now, 150),
      cardLine: "commit 3f2a9c1 · tokama/00000011",
      steps: autoSteps(["passed"]).map((step) => ({
        ...step,
        // This item's step ran on a cloud agent with the repo and diff, so its card has a "Sent out" line and Open PR is offered.
        agentId: "architect",
        data: "repo-and-diff",
        attempts: [
          {
            attempt: 1,
            result: "passed",
            checks: ["pnpm typecheck", "pnpm lint", "pnpm test"].map((command) => ({ command, passed: true, exitCode: 0 })),
            // orders-api defines two MCP servers and its switch is Off: the step started neither.
            repoServersSkipped: [
              { name: "sql", reason: "off" },
              { name: "logs", reason: "off" },
            ],
            said: SAID_WITH_POINTS,
          },
        ],
      })),
      outcome: {
        kind: "done",
        detail: "Committed 3f2a9c1e8b7d on tokama/00000011.",
        commits: [{ repoId: "orders-api", commit: "3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39", branch: "tokama/00000011" }],
        at: ago(now, 90),
      },
      // Small, checked, nothing sensitive and no review step: low.
      change: { files: 2, added: 14, removed: 3, touches: [{ kind: "tests_added", files: 1 }] },
      risk: { level: "low", reasons: ["small_checked"] },
      finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api" },
    },
    {
      ...base,
      id: ITEM_IDS.wholeItem,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Keep the write-up button filled",
      text: "The write-up button on the result card loses its fill when an item has no commit. Keep it filled, and show the state mark on the Finish line.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "done",
      createdAt: ago(now, 240),
      cardLine: "commit 7c1d2e4 · tokama/0000001c",
      steps: steps(workflows.planAndBuild, ["passed", "passed", "passed", "passed"]).map((step, index) => ({ ...step, attempts: wholeItemAttempts(now)[index] })),
      outcome: {
        kind: "done",
        detail: "Committed 7c1d2e4a9b3f on tokama/0000001c.",
        commits: [{ repoId: "orders-api", commit: "7c1d2e4a9b3f6a5f4e3d2c1b0a9f8e7d6c5b4a39", branch: "tokama/0000001c" }],
        at: ago(now, 185),
      },
      change: { files: 5, added: 55, removed: 10, touches: [{ kind: "tests_added", files: 2 }], flags: [{ kind: "tests_skipped", count: 1, paths: ["src/drawer/finish-line.test.tsx"], more: 0 }] },
      risk: { level: "high", reasons: ["flagged_reviewed"] },
      finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api" },
    },
    {
      ...base,
      id: ITEM_IDS.failed,
      kind: "task",
      workflowId: workflows.quickChange.id,
      commitByItself: true,
      title: "Upgrade the Postgres driver in orders-api",
      text: "Upgrade the Postgres driver in orders-api to the next major version.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "failed",
      createdAt: ago(now, 130),
      cardLine: "checks failed 3 times",
      outcome: { kind: "failed", at: ago(now, 100) },
      onDisk: { worktree: { branch: "tokama/00000009", commits: 2, uncommittedFiles: 3 }, readCopies: [] },
      steps: autoSteps(["failed"], { 0: "pnpm test: 4 failing after 3 attempts" }).map((step) => ({
        ...step,
        attempts: [1, 2, 3].map((attempt) => ({
          attempt,
          result: "failed",
          detail: "`pnpm test` exited 1.",
          passedEnv: ["AZURE_CONFIG_DIR", "KUBECONFIG"],
          checks: [{ command: "pnpm test", passed: false, exitCode: 1 }, { command: "pnpm lint", passed: true, exitCode: 0 }],
          ...(attempt === 3 && {
            stopped: [
              { during: "agent", count: 2, names: ["java", "node"], at: ago(now, 124) },
              { during: "check", command: "pnpm test", count: 1, names: ["java"], at: ago(now, 102) },
            ],
            outputCut: true,
          }),
        })),
      })),
    },
    {
      ...base,
      id: ITEM_IDS.quickChange,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Log the warehouse id on sync failures",
      text: "When an inventory sync fails, the log line does not say which warehouse. Add the warehouse id.",
      repoIds: ["inventory-service"],
      privacy: "local_only",
      state: "needs_you",
      createdAt: ago(now, 9),
      cardLine: "Commit this change?",
      change: quickChangeSummary,
      risk: { level: "high", reasons: ["no_review_large", "flagged_no_review", "very_large"] },
      decision: {
        id: DIFF_DECISION_ID,
        askedAt: ago(now, 7),
        kind: "plan_approval",
        stepIndex: 0,
        question: "Commit this change?",
        why: "Local builder changed 4 files in a worktree of inventory-service. No checks ran: you review the diff. Nothing is committed until you approve. Request changes sends your note to Local builder for another run.",
        hasDiff: true,
        choices: [
          { id: "approve", label: "Approve and commit" },
          { id: "request_changes", label: "Request changes…" },
          { id: "no_action_needed", label: "End: no action needed" },
          { id: "stop", label: "Stop" },
        ],
      },
      // Tokama ran the repo's check commands on the staged files before it asked.
      steps: steps(workflows.quickChange, ["needs_you"], { 0: "waits for you" }).map((step) => ({
        ...step,
        runs: 1,
        maxAttempts: 3,
        attempts: [{ attempt: 1, result: "passed", checks: ["pnpm test", "pnpm lint"].map((command) => ({ command, passed: true, exitCode: 0 })) }],
      })),
    },
    // A change to approve with a doubt of its Builder: the question rides on "Commit this change?", and the flags of the change stay in view.
    {
      ...base,
      id: ITEM_IDS.builderDoubts,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Rename the cache helper in inventory-service",
      text: "Rename the cache helper in inventory-service to match the other helpers.",
      repoIds: ["inventory-service"],
      privacy: "local_only",
      state: "needs_you",
      createdAt: ago(now, 3),
      cardLine: "Commit this change?",
      change: quickChangeSummary,
      decision: {
        id: DOUBTS_DECISION_ID,
        askedAt: ago(now, 2),
        kind: "plan_approval",
        stepIndex: 0,
        question: "Commit this change?",
        why: "Local builder changed 4 files in a worktree of inventory-service and has a question about the change. Nothing is committed until you approve.",
        hasDiff: true,
        choices: [
          { id: "approve", label: "Approve and commit" },
          { id: "request_changes", label: "Request changes…" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: steps(workflows.quickChange, ["needs_you"], { 0: "waits for you" }).map((step) => ({
        ...step,
        runs: 1,
        maxAttempts: 3,
        attempts: [
          {
            attempt: 1,
            result: "passed",
            checks: ["pnpm test", "pnpm lint"].map((command) => ({ command, passed: true, exitCode: 0 })),
            said: {
              source: "headline",
              headline: "Renamed the cache helper in 4 files.",
              points: ["Every caller uses the new name."],
              morePoints: 0,
              bodyBytes: 300,
              asks: { questions: [{ title: "Keep the old name as an alias?", type: "pick", options: ["Yes", "No"], picks: [1], why: "Other services may still import the old name." }], moreQuestions: 0 },
            },
          },
        ],
      })),
    },
    {
      ...base,
      id: ITEM_IDS.planApproval,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Reserve stock when an order is placed",
      text: "Reserve stock in inventory-service when an order is placed in orders-api, and release it when the order is cancelled.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 12),
      cardLine: "Build it this way?",
      decision: {
        id: PLAN_DECISION_ID,
        askedAt: ago(now, 10),
        kind: "plan_approval",
        stepIndex: 0,
        question: "Build it this way?",
        why: "Architect finished step Plan. Build starts after you approve.",
        choices: [
          { id: "approve", label: "Approve and start Build" },
          { id: "request_changes", label: "Change the plan…" },
          { id: "stop", label: "Stop" },
        ],
      },
      // The plan changed no file, so what the Architect says of it is a must-read.
      // The first plan was sent back once; the second is the one waiting.
      steps: steps(workflows.planAndBuild, ["needs_you"], { 0: "waits for you" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              runs: 2,
              maxAttempts: 3,
              attempts: [
                { attempt: 1, result: "passed", checks: [], said: SAID_PLAN_FIRST },
                { attempt: 2, result: "passed", why: "your_note", checks: [], said: { ...SAID_PLAN, notes: [PLAN_NOTE_ANSWER] } },
              ],
            }
          : step,
      ),
      // The note the first plan was sent back with; the second plan answers it, and says it did not keep all of it.
      notes: [
        {
          number: 1,
          text: "Hold the stock for 30 minutes, not 60. Leave the response of the cancel endpoint as it is.",
          givenAt: "Plan",
          source: "request_changes",
          answers: [{ by: "planner", step: "Plan", agentId: "architect", answer: PLAN_NOTE_ANSWER }],
        },
      ],
    },
    {
      ...base,
      id: ITEM_IDS.reviewLimit,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Keep the start card still while it fades",
      text: "The start card jumps while it fades out in checkout-web. Keep its layout still.",
      repoIds: ["checkout-web"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 18),
      cardLine: "Review used its 1 run. Run it once more?",
      decision: {
        id: LIMIT_DECISION_ID,
        askedAt: ago(now, 15),
        kind: "after_failure",
        stepIndex: 3,
        question: "Review used its 1 run. Run it once more?",
        why: "Step Review reached its limit of 1 attempts.",
        stopped: {
          limit: true,
          then: { kind: "later", stepIndex: 1, attempt: 2, result: "passed", checks: { passed: 2, total: 2 } },
          why: "Review may run once per round, so it has not checked the fix.",
        },
        choices: [
          { id: "one_more_attempt", label: "Run Review again" },
          { id: "no_action_needed", label: "End: no action needed" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: steps(workflows.planAndBuild, ["passed", "passed", "passed", "needs_you"], { 0: "plan approved", 1: "passed on attempt 2", 2: "passed on attempt 2", 3: "waits for you" }).map((step, index) => {
        const attempts = [
          [{ attempt: 1, result: "passed", checks: [], said: SAID_PLAN_NO_LINES }],
          [
            { attempt: 1, result: "passed", checks: [] },
            { attempt: 2, result: "passed", checks: [] },
          ],
          [
            { attempt: 1, result: "passed", checks: [{ command: "npm test", passed: true, exitCode: 0 }] },
            { attempt: 2, result: "passed", checks: [{ command: "npm test", passed: true, exitCode: 0 }] },
          ],
          [{ attempt: 1, result: "failed", detail: "The reviewer asked for changes.", checks: [], said: SAID_REVIEW_MUST }],
        ][index];
        return { ...step, attempts, ...(index === 3 && { runs: 1, maxAttempts: 1 }) };
      }),
    },
    {
      ...base,
      id: ITEM_IDS.ask,
      kind: "investigation",
      workflowId: workflows.ask.id,
      title: "How hard is it to add CSV export to orders?",
      text: "How hard is it to add CSV export to orders?",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "done",
      createdAt: ago(now, 95),
      cardLine: SAID_ANSWER.headline,
      steps: steps(workflows.ask, ["passed"]).map((step) => ({
        ...step,
        // The agent's commands wrote two files (a build cache and a temp file); Tokama put them back.
        attempts: [{ attempt: 1, result: "passed", checks: [], said: SAID_ANSWER, discarded: 2 }],
      })),
      outcome: { kind: "done", detail: "Findings delivered." },
      finish: { worktreeRemoved: true },
    },
    {
      ...base,
      id: ITEM_IDS.askRepos,
      kind: "investigation",
      workflowId: workflows.ask.id,
      title: "Why is the customer name cut at 40 characters on the order page?",
      text: "Why is the customer name cut at 40 characters on the order page?",
      repoIds: ["orders-api"],
      reads: [
        { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", opened: 6 },
        { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: "b2c3d4e5f60718293a4b5c6d7e8f901234567890", opened: 3 },
        { repoId: "inventory-service", folder: "inventory-service", role: "also", branch: "develop", commit: "c3d4e5f60718293a4b5c6d7e8f90123456789012", opened: 0 },
      ],
      privacy: "local_and_cloud",
      state: "done",
      createdAt: ago(now, 80),
      cardLine: "The cause is in payments-api: a 40-character column.",
      steps: steps(workflows.ask, ["passed"]).map((step) => ({
        ...step,
        // A command of the agent made a branch in payments-api, a repo it only read: the item went on, and the card says so.
        attempts: [{ attempt: 1, result: "passed", checks: [], readRefs: [{ repoId: "payments-api", changes: ["branch side was created"] }], ran: { commands: 9, files: 0, questions: 0, errors: 0, read: 11, outsideFiles: 1, outsideCommands: 2 }, said: { ...SAID_ANSWER, headline: "The cause is in payments-api: customer_name is a 40-character column and the insert cuts it silently.", points: ["payments-api/db/schema.sql:42 declares varchar(40).", "orders-api sends the whole name."],
            morePoints: 0,
            findings: {
              evidence: [
                { where: "payments-api/db/schema.sql:42", what: "customer_name is varchar(40)", check: "checked" },
                { where: "payments-api/src/orders/insert.ts:18", what: "the insert cuts the name to 40 characters without an error", check: "again" },
                { where: "incident notes, 12 Nov", what: "the notes say names are stored in full", check: "earlier" },
                { where: "orders-api/src/orders/page.ts:12", what: "the page shows the name as stored; the file was not opened", check: "not" },
              ],
              moreEvidence: 0,
              checks: { checked: 1, again: 1, earlier: 1, not: 1 },
              next: "Widen the column in payments-api, then rerun the order page test.",
            },
          } }],
      })),
      outcome: { kind: "done", detail: "Findings delivered." },
      finish: { worktreeRemoved: true },
    },
    {
      ...base,
      id: ITEM_IDS.askReposRunning,
      kind: "investigation",
      workflowId: workflows.ask.id,
      title: "Which service sets the order status to shipped?",
      text: "Which service sets the order status to shipped?",
      repoIds: ["orders-api"],
      reads: [
        { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" },
        { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: "b2c3d4e5f60718293a4b5c6d7e8f901234567890" },
        { repoId: "inventory-service", folder: "inventory-service", role: "also", branch: "develop", commit: "c3d4e5f60718293a4b5c6d7e8f90123456789012" },
      ],
      privacy: "local_and_cloud",
      state: "running",
      createdAt: ago(now, 2),
      cardLine: "reading payments-api",
      steps: steps(workflows.ask, ["running"], { 0: "reading payments-api" }),
    },
    {
      ...base,
      id: ITEM_IDS.askReposStopped,
      kind: "investigation",
      workflowId: workflows.ask.id,
      title: "Why are customer names cut at 40 characters?",
      text: "Why are customer names cut at 40 characters?",
      repoIds: ["orders-api"],
      reads: [
        { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" },
        { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: "b2c3d4e5f60718293a4b5c6d7e8f901234567890" },
        { repoId: "inventory-service", folder: "inventory-service", role: "also", branch: "develop", commit: "c3d4e5f60718293a4b5c6d7e8f90123456789012" },
      ],
      privacy: "local_and_cloud",
      state: "stopped",
      createdAt: ago(now, 40),
      cardLine: "stopped by you",
      steps: steps(workflows.ask, ["running"], { 0: "stopped by you" }).map((step) => ({ ...step, state: "stopped" as const })),
      outcome: { kind: "stopped", detail: "Stopped by you.", at: ago(now, 35) },
      onDisk: { worktree: { branch: "tokama/00000020", commits: 0, uncommittedFiles: 0 }, readCopies: [{ repoId: "payments-api", reason: "changed", files: 2 }] },
    },
    {
      ...base,
      id: ITEM_IDS.flaky,
      kind: "task",
      workflowId: workflows.quickChange.id,
      commitByItself: true,
      title: "Flaky inventory sync test",
      text: "InventorySyncTest fails about one run in ten on CI.",
      repoIds: ["inventory-service"],
      privacy: "local_only",
      state: "running",
      createdAt: ago(now, 6),
      cardLine: "attempt 2 of 3",
      steps: autoSteps(["running"], { 0: "waits for Local builder on Ollama" }),
    },
    // A plan whose agent wrote a headline and none of the choice, reach and risk lines: the card says so.
    {
      ...base,
      id: ITEM_IDS.planNoLines,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Show the cart count in the page title",
      text: "Show the number of items in the cart in the browser tab title of checkout-web.",
      repoIds: ["checkout-web"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 5),
      cardLine: "Build it this way?",
      decision: {
        id: PLAN_NO_LINES_DECISION_ID,
        askedAt: ago(now, 3),
        kind: "plan_approval",
        stepIndex: 0,
        question: "Build it this way?",
        why: "Architect finished step Plan. Build starts after you approve.",
        choices: [
          { id: "approve", label: "Approve and start Build" },
          { id: "request_changes", label: "Change the plan…" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: steps(workflows.planAndBuild, ["needs_you"], { 0: "waits for you" }).map((step, index) =>
        index === 0 ? { ...step, runs: 1, maxAttempts: 3, attempts: [{ attempt: 1, result: "passed", checks: [], said: SAID_PLAN_NO_LINES_PENDING }] } : step,
      ),
    },
  ];
}

/**
 * Two Quick change tasks whose agent asked a question instead of doing the task, apart from
 * `sampleItems`: one waits for your reply, and one you ended without answering.
 */
export function sampleQuestionItems(now: number): RawItem[] {
  const base = { schemaVersion: 1, workFolder: "worktree" as const };
  return [
    // An agent that cannot do the task without an answer: its attempt used no run, no check ran, and the card takes the reply.
    {
      ...base,
      id: ITEM_IDS.agentQuestion,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Rename the status export",
      text: "Rename the status export in orders-api so it matches the API docs.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "needs_you",
      createdAt: ago(now, 8),
      cardLine: "Local builder asks: Which export do you mean, OrderStatus or PaymentStatus?",
      decision: {
        id: QUESTION_DECISION_ID,
        askedAt: ago(now, 2),
        kind: "agent_question",
        stepIndex: 0,
        question: "Local builder asks: Which export do you mean, OrderStatus or PaymentStatus?",
        asks: { questions: [{ title: "Which export do you mean, OrderStatus or PaymentStatus?", type: "pick", options: ["OrderStatus", "PaymentStatus", "Both, keep their names in sync"], picks: [] }], moreQuestions: 0, session: "same", round: 1 },
        choices: [
          { id: "reply", label: "Send to Local builder" },
          { id: "stop", label: "End without answering" },
        ],
      },
      steps: steps(workflows.quickChange, ["needs_you"], { 0: "waits for you" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              runs: 0,
              maxAttempts: 3,
              attempts: [
                {
                  attempt: 1,
                  result: "asked",
                  checks: [],
                  said: {
                    source: "headline",
                    headline: "Two exports match the docs; I need to know which to rename.",
                    points: [],
                    morePoints: 0,
                    bodyBytes: 220,
                    asks: { questions: [{ title: "Which export do you mean, OrderStatus or PaymentStatus?", type: "pick", options: ["OrderStatus", "PaymentStatus", "Both, keep their names in sync"], picks: [] }], moreQuestions: 0 },
                  },
                },
              ],
            }
          : step,
      ),
    },
    // A plan that carries the agent's own questions next to a choice it is unsure about, one of each answer type and a line Tokama could not read; the plan's first risk belongs to the unsure choice.
    {
      ...base,
      id: ITEM_IDS.structuredQuestions,
      kind: "task",
      workflowId: workflows.planAndBuild.id,
      title: "Show the weather on the lobby display",
      text: "Show the weather on the lobby display page, drawn on the night sky.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 1),
      cardLine: "Build it this way?",
      decision: {
        id: STRUCTURED_DECISION_ID,
        askedAt: ago(now, 1),
        kind: "plan_approval",
        stepIndex: 0,
        question: "Build it this way?",
        why: "Architect finished step Plan. Build starts after you approve.",
        choices: [
          { id: "approve", label: "Approve and start Build" },
          { id: "request_changes", label: "Change the plan…" },
          { id: "stop", label: "Stop" },
        ],
      },
      steps: steps(workflows.planAndBuild, ["needs_you"], { 0: "waits for you" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              runs: 1,
              maxAttempts: 3,
              attempts: [{ attempt: 1, result: "passed", checks: [], said: SAID_STRUCTURED }],
            }
          : step,
      ),
    },
    // The engineer ended the question above this one without answering: stopped, never done.
    {
      ...base,
      id: ITEM_IDS.agentQuestionStopped,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Make the order list faster",
      text: "Make the order list faster.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "stopped",
      createdAt: ago(now, 50),
      cardLine: "Stopped at Change: Local builder asked a question and got no answer.",
      outcome: { kind: "stopped", detail: "Stopped at Change: Local builder asked a question and got no answer.", at: ago(now, 45) },
      steps: steps(workflows.quickChange, ["running"], { 0: "stopped" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              state: "stopped" as const,
              runs: 0,
              maxAttempts: 3,
              attempts: [
                {
                  attempt: 1,
                  result: "asked",
                  checks: [],
                  said: {
                    source: "headline",
                    headline: "The task is too vague to act on.",
                    points: [],
                    morePoints: 0,
                    bodyBytes: 140,
                    asks: { questions: [{ title: "Which list is slow, and how slow is it now?", type: "pick", options: ["The orders page", "The export to CSV"], picks: [] }], moreQuestions: 0 },
                  },
                },
              ],
            }
          : step,
      ),
    },
    // The agent asked, the engineer answered, and the run that followed was stopped: a script it ran committed on the item branch. The card tells that run (its words, and a warning on Checked, not a tick), not the question.
    {
      ...base,
      id: ITEM_IDS.answeredThenStopped,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Add the restock list to orders-api",
      text: "Add a restockList function to src/stock.ts and run the whole test suite before you finish.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "failed",
      createdAt: ago(now, 40),
      cardLine: "Stopped: the item branch tokama/00000022 moved while Tokama ran its checks (node --test).",
      // The engineer's answer to the question, as the card says it.
      notes: [
        {
          number: 1,
          text: "Run it, the commit is expected.",
          givenAt: "Change",
          source: "answer",
          answers: [{ by: "author", step: "Change", agentId: "local-builder", answer: { note: 1, kept: true, where: "src/stock.ts:11", what: "restockList is added and the whole suite was run", place: "in_change" } }],
        },
      ],
      outcome: { kind: "failed", detail: "Stopped: the item branch tokama/00000022 moved while Tokama ran its checks (node --test).", at: ago(now, 38) },
      steps: steps(workflows.quickChange, ["running"], { 0: "stopped" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              state: "stopped" as const,
              runs: 1,
              maxAttempts: 3,
              attempts: [
                {
                  attempt: 1,
                  result: "asked",
                  why: "first",
                  checks: [],
                  said: {
                    source: "headline",
                    headline: "Nothing changed or tested: the test suite runs scripts/sync.sh, which commits everything.",
                    points: [],
                    morePoints: 0,
                    bodyBytes: 160,
                    asks: { questions: [{ title: "Run the suite anyway?", type: "pick", options: ["Run it, the commit is expected"], picks: [] }], moreQuestions: 0 },
                  },
                },
                {
                  attempt: 2,
                  result: "failed",
                  why: "your_answer",
                  detail: "Stopped: the item branch tokama/00000022 moved while Tokama ran its checks (node --test).",
                  reply: { toAttempt: 1, sameSession: true, note: "Run it, the commit is expected." },
                  checks: [{ command: "node --test", passed: true, exitCode: 0 }],
                  said: {
                    source: "headline",
                    headline: "Added restockList and its test; a full node --test run commits on the item branch.",
                    points: [],
                    morePoints: 0,
                    bodyBytes: 90,
                  },
                },
              ],
            }
          : step,
      ),
    },
    // An agent that declined and changed no file: no check ran and no attempt is used up, and the card has no Approve.
    {
      ...base,
      id: ITEM_IDS.nothingChanged,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Make it better",
      text: "Make it better.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "needs_you",
      createdAt: ago(now, 7),
      cardLine: "Local builder changed nothing: I did not change anything: “better” does not say what to improve.",
      decision: {
        id: NOTHING_CHANGED_DECISION_ID,
        askedAt: ago(now, 1),
        kind: "nothing_changed",
        stepIndex: 0,
        question: "Local builder changed nothing: I did not change anything: “better” does not say what to improve.",
        choices: [
          { id: "reply", label: "Send to Local builder" },
          { id: "stop", label: "End without a change" },
        ],
      },
      steps: steps(workflows.quickChange, ["needs_you"], { 0: "waits for you" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              runs: 0,
              maxAttempts: 3,
              attempts: [
                {
                  attempt: 1,
                  result: "no_change",
                  checks: [],
                  said: {
                    source: "headline",
                    headline: "I did not change anything: “better” does not say what to improve.",
                    points: ["The orders-api repo has no failing test or open issue that points at one place.", "Name a file or a symptom, and I will start there."],
                    morePoints: 0,
                    bodyBytes: 260,
                  },
                },
              ],
            }
          : step,
      ),
    },
    // The engineer ended the item above this one after its agent changed nothing: stopped, never done.
    {
      ...base,
      id: ITEM_IDS.nothingChangedEnded,
      kind: "task",
      workflowId: workflows.quickChange.id,
      title: "Fix the impossible rounding rule",
      text: "Fix the rounding rule so every invoice total is exact to the cent and equals the sum of its rounded lines.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      state: "stopped",
      createdAt: ago(now, 60),
      cardLine: "Nothing changed · ended at Change",
      outcome: { kind: "stopped", detail: "Nothing changed · ended at Change", at: ago(now, 55) },
      finish: { worktreeRemoved: true },
      steps: steps(workflows.quickChange, ["running"], { 0: "stopped" }).map((step, index) =>
        index === 0
          ? {
              ...step,
              state: "stopped" as const,
              runs: 0,
              maxAttempts: 3,
              attempts: [
                // The first attempt changed a file and its check passed; the note sent after it asked for the change to be put back, so the last attempt left nothing.
                { attempt: 1, result: "passed", checks: [{ command: "npm test", passed: true, exitCode: 0 }] },
                {
                  attempt: 2,
                  result: "no_change",
                  checks: [],
                  said: {
                    source: "headline",
                    headline: "No rule can do this: the sum of rounded lines differs from the rounded sum.",
                    points: ["I left the code as it was."],
                    morePoints: 0,
                    bodyBytes: 180,
                  },
                },
              ],
            }
          : step,
      ),
    },
    // An investigation whose Challenge step wrote its findings: the card asks "Done with these findings?".
    {
      ...base,
      id: ITEM_IDS.findingsReady,
      kind: "investigation",
      workflowId: workflows.investigate.id,
      title: "Card payments fail since the 14:02 deploy",
      text: "Alert: orders-api returns 502 on POST /payments for card orders since the 14:02 deploy.",
      repoIds: ["orders-api"],
      privacy: "local_and_cloud",
      state: "needs_you",
      createdAt: ago(now, 35),
      cardLine: findingsLine(SAID_INCIDENT.findings.next),
      decision: findingsDecision(ago(now, 4), 1, FINDINGS_DECISION_ID),
      steps: steps(workflows.investigate, ["passed", "needs_you"], { 1: "waits for you" }).map((step, index) => ({
        ...step,
        runs: 1,
        maxAttempts: 3,
        attempts: [{ attempt: 1, result: "passed", checks: [], said: index === 0 ? SAID_INCIDENT_FIRST : SAID_INCIDENT }],
      })),
    },
  ];
}

/** The first pass of the investigation that waits on its findings: its report, without the findings block. */
const SAID_INCIDENT_FIRST = {
  source: "headline",
  headline: "Card payments time out in orders-api; invoice orders are fine.",
  points: ["The failures start at 14:02, the minute the deploy finished."],
  morePoints: 0,
  bodyBytes: 1_200,
};

/** What Challenge said after it tried to break the first report: the cause, the evidence and the next step. */
const SAID_INCIDENT = {
  source: "headline",
  headline: "Card payments fail because the 14:02 deploy set the retries of the payments client to 0.",
  points: ["212 payment timeouts since 14:02, none before.", "Invoice orders do not call the payments client."],
  morePoints: 0,
  bodyBytes: 2_400,
  readMinutes: 3,
  findings: {
    evidence: [
      { where: "orders-api/src/payments/client.ts:48", what: "retries is 0 since the deploy; it was 3", check: "checked" },
      { where: "error log 14:02 to 14:30", what: "212 payment timeouts, none before the deploy", check: "again" },
      { where: "deploy 14:02", what: "the only change that touches the payments client", check: "checked" },
    ],
    moreEvidence: 0,
    checks: { checked: 2, again: 1, earlier: 0, not: 0 },
    next: "Put the retries back to 3 and watch the error rate for 15 minutes.",
  },
};

/** The start inputs of the sample items that were started with some, by item (see the inputs of Investigate incident). */
export const sampleInputs: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [ITEM_IDS.findingsReady]: {
    environment: "prod",
    ticket: "NW-1042",
    // The alert with the log lines pasted under it: longer than a reply carries, so the item shows a cut value.
    alert: `orders-api returns 502 on POST /payments for card orders.\nFirst seen 14:04, after the 14:02 deploy.\n\nerror rate: 31% (normal: under 1%)\n\n${Array.from({ length: 300 }, (_, i) => `14:${String(4 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")} ERROR payments-client request ${1000 + i} to payments.internal timed out after 3000 ms (retry 3 of 3)`).join("\n")}`,
  },
};

/** What each attempt's agent wrote last, by item and step index, oldest attempt first. */
export const sampleOutputs: Readonly<Record<string, Readonly<Record<number, readonly string[]>>>> = {
  [ITEM_IDS.failed]: {
    0: [
      "Upgraded pg and moved the pool to the new connect API.",
      "Kept held clients out of the idle timeout.",
      "Every caller releases its client. I could not find why the idle timeout still closes a held client.",
    ],
  },
  [ITEM_IDS.planApproval]: {
    // The first plan held stock for 60 minutes; the second, which waits, for 30.
    0: [60, 30].map((minutes) =>
      [
        "## Plan: reserve stock when an order is placed",
        "",
        "Orders take stock only when they ship, so two customers can buy the last item. This plan reserves stock at checkout and releases it when an order is cancelled.",
        "",
        "### Changes",
        "",
        "1. Add a `stock_reservations` table to inventory-service, with `order_id`, `sku`, `quantity` and `expires_at`.",
        "2. Add `POST /reservations` and `DELETE /reservations/{orderId}` to inventory-service.",
        "3. Call `POST /reservations` from `OrderService.place` in orders-api, before the payment step. A refusal ends checkout with \"out of stock\".",
        `4. Release the reservation in \`OrderService.cancel\`, and in a job that removes reservations older than ${minutes} minutes.`,
        "",
        "### Tests",
        "",
        "- Two orders for the last item: the second gets \"out of stock\".",
        "- A cancelled order releases its stock.",
        "- The release job removes expired reservations only.",
        "",
        "### Risks",
        "",
        "- The reserve call adds a network hop to checkout. Timeout: 2 s, then checkout fails safe.",
        "- The migration is reversible:",
        "",
        "```sql",
        "DROP TABLE stock_reservations;",
        "```",
        "",
        "Files to change: 6. Nothing is changed until Build runs.",
      ].join("\n"),
    ),
  },
  [ITEM_IDS.finished]: {
    0: [
      [
        "Fixed the null check in `cartTotal`: a line without a price now counts as 0 instead of throwing.",
        "",
        "- `src/cart/total.ts` reads `line.price ?? 0`.",
        "- `src/cart/total.test.ts` adds a case for a line with no price.",
      ].join("\n"),
    ],
  },
  [ITEM_IDS.ask]: {
    0: [
      [
        "About half a day. The order list query already streams its rows, so export is one new endpoint and one test file.",
        "",
        "- `src/orders/list.ts` returns a cursor; the export can write each row as it arrives.",
        "- `src/orders/routes.ts` gets `GET /orders/export.csv`, next to the list route.",
        "- `src/orders/export.test.ts` is new. `src/orders/csv.ts` is new too, for quoting.",
        "- Main risk: a date range over 31 days holds many rows; stream them, never build the file in memory.",
        "",
        "HEADLINE: About half a day: the list query already streams, so export is one new endpoint and one test file.",
        "POINT: 4 files in orders-api would change, no database change.",
        "POINT: Main risk: memory on ranges over 31 days.",
      ].join("\n"),
    ],
  },
  [ITEM_IDS.planNoLines]: {
    0: [
      [
        "## Plan: show the cart count in the page title",
        "",
        "The tab title does not show the cart. This plan sets the title from the cart count, and puts the shop name back when the cart is empty.",
        "",
        "### Changes",
        "",
        "1. Add a `useCartTitle` effect to `src/CartBadge.tsx` that sets `document.title` from the cart count.",
        "2. Show \"(3) Northwind shop\" when the cart holds items.",
        "3. Show \"Northwind shop\" when it is empty.",
        "4. Reset the title to the shop name in `CartBadge.reset`, so a closed cart leaves no count behind.",
        "",
        "### Tests",
        "",
        "- The title shows the count after an item is added.",
        "- The title falls back to the shop name when the cart is emptied.",
        "",
        "### Risks",
        "",
        "- A browser may cut a long title in the tab.",
        "- The effect runs on every cart change:",
        "",
        "```ts",
        "document.title = SHOP;",
        "```",
        "",
        "HEADLINE: Set document.title from the cart count in one effect in src/CartBadge.tsx.",
        "POINT: One file changes; the title falls back to the shop name when the cart is empty.",
      ].join("\n"),
    ],
  },
  [ITEM_IDS.reviewLimit]: {
    0: ["Plan: keep the start card's layout while it fades. Fade with opacity only and leave `display` alone, so the two lines never jump onto one.\n\nHEADLINE: Keep the start card's layout while it fades by moving the fade to opacity only."],
    3: [
      [
        "**Needs changes.** The change follows the plan, but one visual bug needs fixing first.",
        "",
        "**Must change**",
        "",
        "1. **`src/start-card.css:31`: the start card changes layout while it fades out.** The `[hidden]` rule sets `display: block`, which beats the card's `display: flex`, so its two lines jump onto one while it fades. Fix: keep `display: flex` in the hidden rule.",
        "",
        "**Checked and fine**",
        "- The fade still takes 250 ms (`src/start-card.css:12`).",
        "",
        "**Minor (optional)**",
        "- `src/start-card.ts:40`: the timer is not cleared when the card is removed.",
        "",
        "HEADLINE: The change follows the plan, but the start card still changes layout while it fades and nothing tests it.",
        "MUST: src/start-card.css:31 | the start card changes layout while it fades out, so its two lines jump onto one",
        "MUST: src/start-card.test.tsx | no test checks that the card keeps its height while it fades",
        "VERDICT: changes",
      ].join("\n"),
    ],
  },
  [ITEM_IDS.quickChange]: {
    0: [
      [
        "Added the warehouse id to the sync failure log line.",
        "",
        "- `SyncJob.run` now logs `warehouseId` with each failure.",
        "- `SyncJob.test.js` checks the new field.",
        "- The README's log example shows the new field.",
      ].join("\n"),
    ],
  },
};

/** The change the Quick change item asks you to approve. */
export const sampleDiff = {
  files: [
    {
      path: "src/sync/worker.ts",
      status: "modified",
      added: 3,
      removed: 1,
      binary: false,
      cut: false,
      hunks: [
        {
          header: "@@ -41,7 +41,9 @@ export async function syncWarehouse(warehouse: Warehouse) {",
          lines: [
            "   try {",
            "     await pushStock(warehouse);",
            "   } catch (error) {",
            '-    log.error("inventory sync failed", { error });',
            '+    log.error("inventory sync failed", { error, warehouseId: warehouse.id });',
            "+    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument",
            "+    metrics.increment(\"sync.failed\", { warehouse: warehouse.id });",
            "     throw error;",
            "   }",
            " }",
          ],
        },
      ],
    },
    {
      path: "src/sync/worker.test.ts",
      status: "modified",
      added: 7,
      removed: 0,
      binary: false,
      cut: false,
      hunks: [
        {
          header: "@@ -88,3 +88,10 @@ describe(\"syncWarehouse\", () => {",
          lines: [
            "   });",
            "+",
            '+  it("logs the warehouse id when a sync fails", async () => {',
            "+    await expect(syncWarehouse(failing)).rejects.toThrow();",
            '+    expect(log.error).toHaveBeenCalledWith("inventory sync failed", expect.objectContaining({ warehouseId: "wh-7" }));',
            "+  });",
            '+  it.skip("retries the push before it logs", () => {});',
            " });",
          ],
        },
      ],
    },
    { path: "docs/sync-dashboard.png", status: "modified", added: null, removed: null, binary: true, cut: true, hunks: [] },
    { path: "fixtures/warehouses.json", status: "modified", added: 1204, removed: 310, binary: false, cut: true, hunks: [] },
  ],
  moreFiles: 0,
  cut: true,
  worktree: { repoId: "inventory-service", dir: ".tokama/wt/1a2b3c4d", branch: "tokama/1a2b3c4d", baseCommit: "85a75e3c0ffee0000000000000000000000000ab" },
};

/** What the done "Fix the null check" item changed on its branch; after Merge, the commit it was merged as. */
export const finishedDiff = {
  files: [
    {
      path: "src/cart/totals.ts",
      status: "modified",
      added: 3,
      removed: 1,
      binary: false,
      cut: false,
      hunks: [
        {
          header: "@@ -12,6 +12,8 @@ export function lineTotal(line: CartLine): number {",
          lines: [
            " export function lineTotal(line: CartLine): number {",
            "-  return line.price.amount * line.quantity;",
            "+  // A line without a price counts as zero instead of crashing the cart.",
            "+  if (line.price === null) return 0;",
            "+  return line.price.amount * line.quantity;",
            " }",
          ],
        },
      ],
    },
    {
      path: "src/cart/totals.test.ts",
      status: "added",
      added: 5,
      removed: 0,
      binary: false,
      cut: false,
      hunks: [
        {
          header: "@@ -0,0 +1,5 @@",
          lines: [
            '+import { lineTotal } from "./totals.js";',
            "+",
            '+it("counts a line without a price as zero", () => {',
            "+  expect(lineTotal({ price: null, quantity: 2 })).toBe(0);",
            "+});",
          ],
        },
      ],
    },
  ],
  moreFiles: 0,
  cut: false,
  worktree: { repoId: "orders-api", dir: ".tokama/wt/00000011", branch: "tokama/00000011", baseCommit: "a41c9e2b7d6c5f4e3d2c1b0a9f8e7d6c5b4a3921" },
};

/** What the failed driver upgrade left in its worktree. */
export const failedDiff = {
  files: [
    {
      path: "package.json",
      status: "modified",
      added: 1,
      removed: 1,
      binary: false,
      cut: false,
      hunks: [{ header: "@@ -14,7 +14,7 @@", lines: ['   "dependencies": {', '-    "pg": "^8.11.0",', '+    "pg": "^9.0.0",', '     "zod": "^4.1.0"'] }],
    },
  ],
  moreFiles: 0,
  cut: false,
  worktree: { repoId: "orders-api", dir: ".tokama/wt/00000009", branch: "tokama/00000009", baseCommit: "3c1e8d0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d40" },
};

/** What the HTTP client upgrade committed: the two dependency files its `deps` flag counts. */
export const dependencyDiff = {
  files: [
    {
      path: "package.json",
      status: "modified",
      added: 1,
      removed: 1,
      binary: false,
      cut: false,
      hunks: [{ header: "@@ -14,7 +14,7 @@", lines: ['   "dependencies": {', '-    "http-client": "^4.2.0",', '+    "http-client": "^4.7.0",', '     "zod": "^4.1.0"'] }],
    },
    {
      path: "pnpm-lock.yaml",
      status: "modified",
      added: 2,
      removed: 2,
      binary: false,
      cut: false,
      hunks: [{ header: "@@ -210,8 +210,8 @@", lines: ["   http-client@4.2.0:", "-    resolution: {integrity: sha512-sample42}", "+    resolution: {integrity: sha512-sample47}", "   zod@4.1.0:"] }],
    },
  ],
  moreFiles: 0,
  cut: false,
  worktree: { repoId: "orders-api", dir: ".tokama/wt/00000015", branch: "tokama/00000015", baseCommit: "9d3b7a1c5e8f2a4b6c0d1e3f5a7b9c2d4e6f8a10" },
};

const HISTORY_WORK = ["Tidy the logs", "Add a health check", "Rename the status enum", "Pin the Node version", "Speed up the build", "Fix a flaky test", "Drop an unused flag", "Retry the webhook"];
const HISTORY_REPOS = ["orders-api", "checkout-web", "inventory-service"];
const HISTORY_WORKFLOWS = [workflows.quickChange, workflows.planAndBuild];

/**
 * A long history for trying the work list: `count` finished items, a few on each local day from
 * yesterday back about two months (so some are older than 30 days), every seventh failed and
 * every eleventh stopped. Each title carries its number, `(#n)`, so a search can find one.
 */
export function sampleHistory(now: number, count: number) {
  const today = new Date(now);
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const workflow = HISTORY_WORKFLOWS[index % HISTORY_WORKFLOWS.length]!;
    const repo = HISTORY_REPOS[index % HISTORY_REPOS.length]!;
    const state = n % 7 === 0 ? "failed" : n % 11 === 0 ? "stopped" : "done";
    // Local calendar days, so the items of one day stay on it across a DST change.
    const daysBack = 1 + Math.floor((index * 60) / Math.max(count, 1));
    const createdAt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysBack, 9 + (index % 9), (index * 7) % 60).getTime();
    const last = workflow.steps.length - 1;
    const states = workflow.steps.map((_step, step): StepState => (state === "failed" && step === last ? "failed" : state === "stopped" && step === last ? "pending" : "passed"));
    return {
      schemaVersion: 1,
      id: `item_00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
      kind: "task",
      workflowId: workflow.id,
      title: `${HISTORY_WORK[index % HISTORY_WORK.length]} in ${repo} (#${n})`,
      text: "",
      repoIds: [repo],
      privacy: "local_and_cloud",
      state,
      createdAt,
      // The first two finished items show the other two sizes of what an agent said.
      steps: steps(workflow, states).map((step, at) => {
        const said = at === 0 && state === "done" ? (n === 1 ? SAID_ONE_LINE : n === 2 ? SAID_FIRST_LINES : undefined) : undefined;
        return said === undefined ? step : { ...step, attempts: [{ attempt: 1, result: "passed", checks: [], said }] };
      }),
    };
  });
}
