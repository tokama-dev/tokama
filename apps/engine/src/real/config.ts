// What is set up on this machine, read fresh from Tokama's home folder and the repos: repos,
// agents (personal, each repo's shared ones, built-in) and workflows. Reading never fails: a file
// that does not load becomes a config problem and the rest still loads.
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  connectionLinesOf,
  cutText,
  displayPath,
  type StepProvider,
  formatConnectionsProblem,
  loadConnections,
  summariesOf,
  type ConnectionSummary,
  type Agent,
  type AgentId,
  type AgentLocation,
  type AgentSummary,
  type AgentTool,
  type AiCliAdapter,
  aiCliAdapters,
  type BrokenAgent,
  type CliHealth,
  formatProblem,
  type Health,
  loadAgents,
  type LoadedAgents,
  loadBuiltins,
  loadPersonalWorkflows,
  loadRemovedRepos,
  loadRepos,
  loadWorkflows,
  mayReadRepos,
  mayRunWithoutRepo,
  offersCommitByItself,
  PERSONAL_WORKFLOWS_DIR,
  type RemovedRepo,
  type Repo,
  type RepoId,
  RESERVED_REPO_IDS,
  runsInCloud,
  stepProviders,
  type Setup,
  type WorkflowLoad,
  type WorkflowRecord,
  type WorkflowSummary,
} from "@tokama/core";
import { agentTool } from "./clis.js";
import { kindOf, stageOf } from "./records.js";

export type ConfigProblem = Health["config"][number];

export interface Config {
  readonly repos: readonly Repo[];
  /** Repos removed from Tokama, by id: only Discard of their items uses them. */
  readonly removedRepos: ReadonlyMap<RepoId, RemovedRepo>;
  /** The connections of connections.yaml, as `setup` lists them. */
  readonly connections: readonly ConnectionSummary[];
  /** Personal and built-in agents: the ones built-in workflows are checked against. */
  readonly homeAgents: LoadedAgents;
  /** Per repo: personal, the repo's shared and built-in agents. */
  readonly repoAgents: ReadonlyMap<RepoId, LoadedAgents>;
  /** Every workflow file, loaded or not: each repo's, then the built-ins. */
  readonly workflows: readonly WorkflowLoad[];
  readonly problems: readonly ConfigProblem[];
}

export async function loadConfig(tokamaHome: string): Promise<Config> {
  const problems: ConfigProblem[] = [];
  const seen = new Set<string>();
  const report = (file: string, message: string) => {
    const key = `${file}\n${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push({ file: file.slice(0, 300), message: message.slice(0, 1000) });
  };

  const loaded = await loadRepos({ tokamaHome });
  if (!loaded.ok) for (const problem of loaded.error.problems) report(problem.file, formatProblem(problem));
  const repos = loaded.ok ? loaded.value : [];
  // A connections.yaml with problems lists no connection; the workflows that name one then refuse to start, and the file is reported here.
  const stored = await loadConnections(tokamaHome);
  if (!stored.ok) for (const problem of stored.error) report(problem.file, formatConnectionsProblem(problem));
  const connections = stored.ok ? summariesOf(stored.value.entries) : [];

  const homeAgents = await loadAgents({ tokamaHome });
  for (const problem of homeAgents.problems) report(problem.file, formatProblem(problem));
  const repoAgents = new Map<RepoId, LoadedAgents>();
  const workflows: WorkflowLoad[] = [];
  for (const repo of repos) {
    const agents = await loadAgents({ tokamaHome, repo });
    for (const problem of agents.problems) report(problem.file, formatProblem(problem));
    repoAgents.set(repo.id, agents);
    if (RESERVED_REPO_IDS.includes(repo.id)) {
      // Its workflow refs would clash with Tokama's own; the repo and its agents keep working.
      report("repos.yaml", `The repo id "${repo.id}" is reserved: workflow names start with builtin/ and personal/, so this repo's workflows are not loaded. Rename the repo in repos.yaml.`);
      continue;
    }
    // One repo at a time, so its workflows are checked against its own agents.
    for (const load of await loadWorkflows({ repos: [repo], agents: locations(agents) })) {
      if (load.ok ? load.workflow.source.kind === "repo" : load.origin !== "builtin") workflows.push(load);
    }
  }
  // The user's own workflows run on personal and built-in agents, never a repo's.
  workflows.push(...(await loadPersonalWorkflows(join(tokamaHome, PERSONAL_WORKFLOWS_DIR), locations(homeAgents))));
  workflows.push(...(await loadBuiltins(locations(homeAgents))));
  for (const load of workflows) {
    if (load.ok) continue;
    const file = load.origin === "builtin" ? load.file : `${load.origin}/${load.file}`;
    report(file, load.problems.map((p) => `line ${p.line}: ${p.message}`).join(" "));
  }
  return { repos, removedRepos: await loadRemovedRepos(tokamaHome), connections, homeAgents, repoAgents, workflows, problems };
}

/**
 * Where each agent runs, for workflow checks. One rule for both the checks and the prompt:
 * runsInCloud. A broken id is listed as local, so its workflow still loads and the step that uses
 * it fails with the file's problem; once the file is fixed, the workflow is checked again.
 */
function locations(agents: LoadedAgents): Map<string, AgentLocation> {
  const map = new Map<string, AgentLocation>(agents.broken.map((broken) => [broken.id, { cloud: false }]));
  // An agent calls a connection's tools only with a shell and the MCP switch on. Codex CLI cannot turn its shell off.
  for (const agent of agents.agents) {
    const noMcp = agent.limits.mcp !== true ? ("mcp" as const) : !agent.limits.shell && agent.cliId !== "codex-cli" ? ("shell" as const) : undefined;
    map.set(agent.id, { cloud: runsInCloud(agent.cliId), ...(noMcp !== undefined && { noMcp }) });
  }
  return map;
}

/**
 * The agents a workflow's steps resolve against. A repo's workflow gets that repo's shared agents
 * too; a built-in one gets personal and built-in agents only, so a file in the repo it runs on can
 * never stand in for the agent the engineer was shown.
 */
export const agentsFor = (config: Config, workflow: Pick<WorkflowRecord, "source">): LoadedAgents =>
  workflow.source.kind === "repo" ? (config.repoAgents.get(workflow.source.repoId) ?? config.homeAgents) : config.homeAgents;

/** The agent a step names, or why it cannot run. */
export function resolveAgent(agents: LoadedAgents, id: AgentId): Agent | { readonly problem: string } | undefined {
  const broken: BrokenAgent | undefined = agents.broken.find((entry) => entry.id === id);
  if (broken !== undefined) return { problem: broken.problems.map(formatProblem).join(" ") || `the file for ${id} does not load` };
  const agent = agents.agents.find((entry) => entry.id === id);
  if (agent?.cliId === "ollama") {
    // A local model is driven through a CLI that can also reach a cloud provider; until local
    // routing is built, such a call could leave the machine.
    return { problem: `${id} runs on ollama, and Tokama does not run local models yet. Use an agent that runs on claude-code.` };
  }
  return agent;
}

/** The warning for an agent whose shell is off on a CLI that cannot take the shell away (it runs with the shell on), or undefined. */
export function shellOffWarning(agent: Pick<Agent, "cliId" | "limits">, list: readonly AiCliAdapter[] = aiCliAdapters): string | undefined {
  return agent.limits.shell ? undefined : list.find((adapter) => adapter.id === agent.cliId)?.shellOffWarning;
}

/** Why a step of the workflow cannot run on the repo, or undefined when every step can. */
export function stepProblems(workflow: WorkflowRecord, agents: LoadedAgents): string[] {
  const problems: string[] = [];
  for (const step of workflow.steps) {
    const agent = resolveAgent(agents, step.agentId);
    if (agent === undefined) problems.push(`Step ${step.name} uses agent ${step.agentId}, which is not set up.`);
    else if ("problem" in agent) problems.push(`Step ${step.name} cannot run: ${agent.problem}`);
  }
  return problems;
}

/** What to tell the engineer about a workflow whose steps can run: a step's agent has the shell off on a CLI that runs it with the shell on. Never a reason to refuse Start. */
export function stepWarnings(workflow: WorkflowRecord, agents: LoadedAgents): string[] {
  return workflow.steps.flatMap((step) => {
    const agent = resolveAgent(agents, step.agentId);
    const warning = agent === undefined || "problem" in agent ? undefined : shellOffWarning(agent);
    return warning === undefined ? [] : [`Step ${step.name}: ${warning}`];
  });
}

/** The engine's sentence for each step whose agent's tool is not ready (not installed, not logged in, too old or broken), once each. */
export function toolProblems(workflow: WorkflowRecord, agents: LoadedAgents, clis: readonly CliHealth[]): string[] {
  const problems = workflow.steps.flatMap((step) => toolOf(agents, step.agentId, clis).agentTool?.problem ?? []);
  return [...new Set(problems)];
}

/** Why the workflow cannot start at all in this version, or undefined. */
export function startProblem(workflow: WorkflowRecord, connections: readonly { readonly id: string }[]): string | undefined {
  if (workflow.start.askBeforeCloud) {
    return `${workflow.name} asks before each cloud step, and Tokama cannot ask yet. Turn ask_before_cloud off in the workflow to run it.`;
  }
  // A connection this computer does not have is a refusal to start, not a broken file: the file is right, and the setup differs.
  const named = [...workflow.uses.connections, ...workflow.steps.flatMap((step) => step.connections)].map((use) => use.connectionId as string);
  const missing = named.find((id) => !connections.some((connection) => connection.id === id));
  if (missing !== undefined) return `${workflow.name} uses the connection '${missing}', which is not set up on this computer.`;
  return undefined;
}

function accessOf(agent: ReturnType<typeof resolveAgent>): { agentAccess?: WorkflowSummary["steps"][number]["agentAccess"] } {
  if (agent === undefined || "problem" in agent) return {};
  const { limits } = agent;
  const role = roleLine(agent.role);
  return {
    agentAccess: {
      name: agent.name,
      owner: agent.owner.kind,
      ...(agent.owner.kind === "repo" && { repoId: agent.owner.repoId }),
      cliId: agent.cliId,
      model: agent.model,
      ...(role !== undefined && { role }),
      edit: limits.edit,
      // What the step really gets: a CLI that cannot take the shell away runs the agent with it on.
      shell: limits.shell || shellOffWarning(agent) !== undefined,
      ...(shellOffWarning(agent) !== undefined && { shellForcedOn: true }),
      web: limits.web,
    },
  };
}

const toolOf = (agents: LoadedAgents, id: AgentId | undefined, clis: readonly CliHealth[]): { agentTool?: AgentTool } => {
  const tool = id === undefined ? undefined : agentToolOf(agents, id, clis);
  return tool === undefined ? {} : { agentTool: tool };
};

/** What the agent `id` may do, as the step that runs it shows it; undefined when it cannot run. */
export const agentAccessOf = (agents: LoadedAgents, id: AgentId) => accessOf(resolveAgent(agents, id)).agentAccess;

/**
 * The tool a step's agent runs on and whether it can run now. Built from the agent's file alone.
 */
export function agentToolOf(agents: LoadedAgents, id: AgentId, clis: readonly CliHealth[]): AgentTool | undefined {
  const agent = agents.agents.find((entry) => entry.id === id);
  return agent === undefined ? undefined : agentTool(agent, clis);
}

/** The first non-blank line of a role text, cut to the length the setup allows. */
export function roleLine(role: string): string | undefined {
  const line = role.split("\n").find((candidate) => candidate.trim() !== "")?.trim();
  if (line === undefined) return undefined;
  return cutText(line, 200);
}

/** `warnings` are the workflow load's own (a line note, the last-checks note); the problems found against this machine's agents are added here. */
export function workflowSummary(
  workflow: WorkflowRecord,
  agents: LoadedAgents,
  warnings: readonly string[],
  clis: readonly CliHealth[],
  connections: readonly ConnectionSummary[] = [],
  providerOf?: (agent: Agent) => StepProvider | undefined,
): WorkflowSummary {
  const start = startProblem(workflow, connections);
  const lines = connectionLinesOf(
    workflow,
    connections,
    stepProviders(workflow, (step) => resolveAgent(agents, step.agentId), providerOf),
  );
  return {
    id: workflow.ref,
    name: workflow.name,
    kind: kindOf(workflow),
    ...(workflow.icon !== undefined && { icon: workflow.icon }),
    ...(workflow.color !== undefined && { color: workflow.color }),
    connections: workflow.uses.connections.map(({ connectionId, access }) => ({ connectionId, access })),
    ...(lines.length > 0 && { connectionLines: lines }),
    steps: workflow.steps.map((step) => ({
      name: step.name,
      stage: stageOf(step),
      agentId: step.agentId,
      ...accessOf(resolveAgent(agents, step.agentId)),
      ...toolOf(agents, step.agentId, clis),
      data: step.data,
      ...(step.connections.length > 0 && { uses: step.connections.map(({ connectionId, access, tools }) => ({ connectionId, access, ...(tools !== undefined && { tools }) })) }),
      ...(step.checks !== undefined && { checks: "from" in step.checks ? { from: "repo" as const } : { commands: [...step.checks.commands] } }),
    })),
    start: { needs: [...workflow.start.needs], askBeforeCloud: workflow.start.askBeforeCloud, ...(offersCommitByItself(workflow) && { commitByItself: true as const }), ...(mayReadRepos(workflow) && { readsRepos: true as const }), ...(mayRunWithoutRepo(workflow) && { repoOptional: true as const }) },
    ...(workflow.inputs.length > 0 && { inputs: workflow.inputs.map((input) => ({ ...input, ...(input.options !== undefined && { options: [...input.options] }) })) }),
    ...(workflow.setup !== undefined && { setup: workflow.setup }),
    warnings: [...(start === undefined ? [] : [start]), ...stepProblems(workflow, agents), ...stepWarnings(workflow, agents), ...warnings].map((w) => w.slice(0, 1000)).slice(0, 50),
  };
}

export function toSetup(config: Config, health: Health, providerOf?: (agent: Agent) => StepProvider | undefined): Setup {
  const agents: AgentSummary[] = [];
  const listed = new Set<string>();
  const add = (agent: Agent) => {
    if (listed.has(agent.id)) return;
    listed.add(agent.id);
    agents.push({ id: agent.id, name: agent.name, cliId: agent.cliId, model: agent.model, runsOn: runsInCloud(agent.cliId) ? "cloud" : "local", ...(agent.icon !== undefined && { icon: agent.icon }) });
  };
  config.homeAgents.agents.forEach(add);
  for (const loaded of config.repoAgents.values()) loaded.agents.forEach(add);

  const workflows = config.workflows.flatMap((load) => {
    if (!load.ok) return [];
    const { workflow, warnings } = load;
    return [workflowSummary(workflow, agentsFor(config, workflow), warnings, health.clis, config.connections, providerOf)];
  });
  return {
    repos: config.repos.map((repo) => ({ id: repo.id, baseBranch: repo.baseBranch, checks: repo.checks.filter((check) => check.length <= 500).slice(0, 20), ...(repo.setup === undefined ? {} : { setup: repo.setup }), path: displayPath(repo.path), ...(existsSync(repo.path) ? {} : { folder: "missing" as const }) })),
    connections: [...config.connections],
    agents,
    workflows,
    health: { ...health, config: [...health.config, ...config.problems].slice(0, 100) },
  };
}

/** The loaded workflow with this ref. */
export function findWorkflow(config: Config, ref: string): WorkflowLoad | undefined {
  return config.workflows.find((load) => (load.ok ? load.workflow.ref === ref : load.ref === ref));
}

