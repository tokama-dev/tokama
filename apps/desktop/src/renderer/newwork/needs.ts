// What New work needs before it can start, and the small texts it derives from a workflow.
// The workflow's `start.needs` says whether Start asks for a repo; for now an item runs in exactly
// one, and always starts from a description. Pure functions of the setup and the form, so the rules are testable without the screen.
import type { AgentSummary, AiCliId, AiCliState, InputDef, ItemKind, RepoSummary, WorkflowStep, WorkflowSummary } from "@tokama/core";
import { backendOf } from "../brand/backends/index.js";
import { mayWords } from "../agent/agent-info.js";
import { stepAgent } from "../drawer/describe.js";
import { CHANGES_CODE_NOTE, READ_ONLY_NOTE } from "../workflows/describe.js";
import type { AgentTarget } from "../settings/describe.js";
import { canRun, runsOnSentence, toolName } from "../tools.js";
import { type Mark, markOf } from "../ui/status.js";

export const NEEDS = {
  workflow: "Choose a workflow",
  text: "Describe the work or paste an alert",
  repo: "Choose one repo",
} as const;

/** Why Start is off when a tool is missing: the count, so the reason line is one short phrase. */
export const toolsMissing = (count: number): string => (count === 1 ? "1 AI tool is missing" : `${count} AI tools are missing`);

export interface Form {
  readonly workflow: WorkflowSummary | undefined;
  readonly text: string;
  readonly repoIds: readonly string[];
}

/** Why Start is not possible yet, in the order the form is filled; undefined when it is. */
export function missing(form: Form): string | undefined {
  if (form.workflow === undefined) return NEEDS.workflow;
  // Every item starts from a description, and runs in one repo for now: the engine refuses others.
  if (form.text.trim() === "") return NEEDS.text;
  if (needsRepo(form.workflow) && form.repoIds.length !== 1) return NEEDS.repo;
  return undefined;
}

/** Whether the workflow needs a repo. */
export const needsRepo = (workflow: Pick<WorkflowSummary, "start"> | undefined): boolean =>
  workflow !== undefined && (workflow.start.needs.includes("repo") || workflow.start.needs.includes("repos"));

/**
 * What the Repo row says. `picker`: the workflow works in a repo (or the setup does not say otherwise). `none`: it uses no
 * repo. `optional`: it reads a repo when given one and needs none.
 */
export function repoMode(workflow: Pick<WorkflowSummary, "start"> | undefined): "picker" | "none" | "optional" {
  if (workflow === undefined || needsRepo(workflow) || workflow.start.repoOptional !== true) return "picker";
  return workflow.start.readsRepos === true ? "optional" : "none";
}

/** The workflow's inputs that are required and still empty, in the workflow's order. */
export const missingInputs = (workflow: Pick<WorkflowSummary, "inputs"> | undefined, values: Readonly<Record<string, string>>): readonly InputDef[] =>
  (workflow?.inputs ?? []).filter((input) => input.required && (values[input.id] ?? "").trim() === "");

/** "Environment is required", or "Fill in Environment and Ticket id" for several. */
export function inputsReason(missingOnes: readonly Pick<InputDef, "label">[]): string | undefined {
  const [first, second] = missingOnes;
  if (first === undefined) return undefined;
  return second === undefined ? `${first.label} is required` : `Fill in ${new Intl.ListFormat("en").format(missingOnes.map((input) => input.label))}`;
}

/** The inputs that go with `start_item`: each one given, by id; a value of only spaces counts as not given. */
export function inputsToSend(workflow: Pick<WorkflowSummary, "inputs"> | undefined, values: Readonly<Record<string, string>>): Record<string, string> | undefined {
  const given = (workflow?.inputs ?? []).flatMap((input) => {
    const value = values[input.id] ?? "";
    return value.trim() === "" ? [] : [[input.id, value] as const];
  });
  return given.length === 0 ? undefined : Object.fromEntries(given);
}

/** The repos a workflow can run on: a repo's own workflow runs only in that repo; a built-in in any. */
export function reposFor(workflow: Pick<WorkflowSummary, "id"> | undefined, repos: readonly RepoSummary[]): readonly RepoSummary[] {
  const owner = workflow?.id.split("/")[0];
  return owner === undefined || owner === "builtin" ? repos : repos.filter((repo) => repo.id === owner);
}

/** Whether an agent of the workflow runs commands with the engineer's own access: Start says so once. */
export const runsCommands = (workflow: Pick<WorkflowSummary, "steps">): boolean => workflow.steps.some((step) => step.agentAccess?.shell === true);

/**
 * The commands the workflow runs on this machine with the engineer's rights: its setup command,
 * then each step's checks (the workflow's own, or the chosen repo's). A step that runs the repo's
 * checks before a repo is chosen shows that it will.
 */
export function commandsOf(workflow: WorkflowSummary, repos: readonly RepoSummary[], repoIds: readonly string[]): string[] {
  const commands: string[] = workflow.setup === undefined ? [] : [workflow.setup];
  const chosen = repos.filter((repo) => repoIds.includes(repo.id));
  for (const step of workflow.steps) {
    if (step.checks === undefined) continue;
    if ("commands" in step.checks) commands.push(...step.checks.commands);
    else if (chosen.length === 0) commands.push("the repo's checks");
    else for (const repo of chosen) commands.push(...(repo.checks.length > 0 ? repo.checks : [`${repo.id} lists no checks`]));
  }
  return [...new Set(commands)];
}

export const KIND_GROUPS: readonly { readonly kind: ItemKind; readonly heading: string }[] = [
  { kind: "investigation", heading: "Investigate" },
  { kind: "task", heading: "Build" },
];

/** What a workflow does to code: a task changes the repo; an investigation is "read-only": it commits nothing. */
export const noteOf = (workflow: Pick<WorkflowSummary, "kind">): string => (workflow.kind === "task" ? CHANGES_CODE_NOTE : READ_ONLY_NOTE);

/** One step of the steps line: what it is called, who runs it and on which AI tool. */
export interface StepSegment {
  readonly step: string;
  readonly agent: string;
  /** The AI tool of the agent; absent for a step Tokama runs itself, or an agent the setup does not know. */
  readonly cliId: AiCliId | undefined;
  /** The tool cannot run work now: the line marks it ✕. */
  readonly toolMissing: boolean;
  /** What the agent may do, in three words ("edits · runs commands · web"); absent when the engine did not resolve the agent. */
  readonly may: string | undefined;
  /** The agent's file says shell off, but its AI CLI runs it with the shell on: the line carries the warning. */
  readonly shellForcedOn: boolean;
}

/** The workflow's steps, each as step, agent, tool and what it may do: "Plan · Architect · Claude Code · reads · runs commands · web", "Run checks · Tokama". */
export function stepSegments(workflow: WorkflowSummary, agents: readonly AgentSummary[]): StepSegment[] {
  return workflow.steps.map((step) => {
    const agent = stepAgent(step, agents);
    // The agent the engine resolved for this workflow wins over a same-id agent in the list.
    const name = step.agentAccess?.name ?? agent.name;
    const cliId = step.agentId === undefined ? undefined : (step.agentTool?.cliId ?? step.agentAccess?.cliId ?? agent.cliId);
    return {
      step: step.name,
      agent: name,
      cliId,
      toolMissing: step.agentTool !== undefined && !canRun(step.agentTool.state),
      may: step.agentAccess === undefined ? undefined : mayWords(step.agentAccess),
      shellForcedOn: step.agentAccess?.shellForcedOn === true,
    };
  });
}

/** The steps line as plain text, one step per line, for the title of the line and for tests. */
export const stepsLine = (workflow: WorkflowSummary, agents: readonly AgentSummary[]): string =>
  stepSegments(workflow, agents)
    .map((segment) => [segment.step, segment.agent, segment.cliId === undefined ? undefined : toolName(segment.cliId), segment.may].filter((part) => part !== undefined).join(" · "))
    .join("\n");

/** An AI tool the workflow needs that cannot run work now, said once for all the agents on it. */
export interface ToolProblem {
  readonly text: string;
  readonly cliId: AiCliId;
  readonly state: AiCliState;
  /** The agents that run on it, in step order, each as Settings finds it: a repo agent may share an id with a personal one. */
  readonly agents: readonly AgentTarget[];
  /** The agents' names, in the same order. */
  readonly names: readonly string[];
}

/**
 * The tools the workflow's agents run on that are not ready, one line per tool and reason. One agent gets the
 * engine's own sentence; several on the same tool share a sentence that names them all. Nothing switches by itself.
 */
export function toolProblems(workflow: Pick<WorkflowSummary, "steps">): ToolProblem[] {
  const groups = new Map<string, { cliId: AiCliId; state: AiCliState; sentences: Set<string>; names: string[]; targets: AgentTarget[] }>();
  for (const step of workflow.steps) {
    const tool = step.agentTool;
    if (tool === undefined || canRun(tool.state) || step.agentId === undefined) continue;
    const key = `${tool.cliId}:${tool.state}`;
    const group = groups.get(key) ?? { cliId: tool.cliId, state: tool.state, sentences: new Set<string>(), names: [], targets: [] };
    const name = step.agentAccess?.name ?? step.agentId;
    const target: AgentTarget = { id: step.agentId, owner: step.agentAccess?.owner, repoId: step.agentAccess?.repoId };
    if (!group.targets.some((seen) => seen.id === target.id && seen.owner === target.owner && seen.repoId === target.repoId)) {
      group.targets.push(target);
      group.names.push(name);
    }
    if (tool.problem !== undefined) group.sentences.add(tool.problem);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group): ToolProblem[] => {
    const plain = group.state === "not_installed" || group.state === "not_logged_in";
    // Several agents on a tool that is not installed or not logged in: one sentence for all of them.
    if (plain && group.names.length > 1) return [{ text: runsOnSentence(group.names, group.cliId, group.state), cliId: group.cliId, state: group.state, agents: group.targets, names: group.names }];
    const sentences = group.sentences.size > 0 ? [...group.sentences] : [runsOnSentence(group.names, group.cliId, group.state)];
    return sentences.map((text) => ({ text, cliId: group.cliId, state: group.state, agents: group.targets, names: group.names }));
  });
}

/** The built-in workflow for repos without checks: the engineer approves the diff instead. */
export const QUICK_CHANGE_ID = "builtin/quick-change";
export const ASK_ID = "builtin/ask";

/** The most repos an item reads besides its own. */
export const MAX_READS = 2;

/** Whether the workflow may read other repos: the engine says so for every workflow whose steps only read. */
export const readsAllowed = (workflow: Pick<WorkflowSummary, "start"> | undefined): boolean => workflow?.start.readsRepos === true;

/** Who reads the code of the chosen repos, and where that agent runs. */
export interface Reader {
  readonly name: string;
  /** The AI CLI's name ("Claude Code"). */
  readonly backend: string;
  readonly cloud: boolean;
  /** Only Claude Code keeps its file tools inside the item's folder: the engine refuses reads on another CLI. */
  readonly claudeCode: boolean;
}

/** The agent of the workflow's first step that has one; none for a workflow of Tokama's own steps. */
export function readerOf(workflow: { readonly steps: readonly Pick<WorkflowStep, "agentId" | "data">[] } | undefined, agents: readonly AgentSummary[]): Reader | undefined {
  const steps = workflow?.steps.filter((step) => step.agentId !== undefined) ?? [];
  const first = steps[0];
  if (first === undefined) return undefined;
  const agent = stepAgent(first, agents);
  const all = steps.map((step) => stepAgent(step, agents));
  return {
    name: agent.name,
    backend: agent.cliId === undefined ? agent.name : backendOf(agent.cliId).name,
    cloud: all.some((one) => one.runsOn === "cloud"),
    claudeCode: all.every((one) => one.cliId === "claude-code"),
  };
}

export interface ReadChoice {
  readonly id: string;
  readonly picked: boolean;
  /** Why the repo cannot be picked now: it stays in the list with this reason. */
  readonly blocked?: Blocked;
}

const list = new Intl.ListFormat("en", { type: "conjunction" });
const folderOf = (repo: Pick<RepoSummary, "id" | "path">): string => repo.path ?? repo.id;

/** Why a repo cannot be read by this reader now, in words; undefined when it can. */
export function unreadable(repo: RepoSummary, reader: Reader | undefined): Blocked | undefined {
  if (repo.folder === "missing") return { kind: "missing", mark: markOf("warning"), note: `Folder not found: ${folderOf(repo)}.`, settings: true };
  if (repo.localOnly === true && reader?.cloud === true) {
    return { kind: "local_only", mark: markOf("failed", "refused"), note: `Repo set to Local AI only. ${reader.name} runs on ${reader.backend}, so its code cannot be sent.` };
  }
  return undefined;
}

interface Blocked {
  readonly kind: "missing" | "local_only" | "gone" | "full";
  readonly mark: Mark;
  readonly note: string;
  readonly settings?: true;
}

/**
 * The list under "Also read": every repo but the item's own, in the setup's order. A repo that
 * cannot be read stays with its reason; once two are picked the others say to remove one first.
 * A picked repo can always be removed.
 */
export function readChoices(repos: readonly RepoSummary[], mainId: string | undefined, picks: readonly string[], reader: Reader | undefined): readonly ReadChoice[] {
  return repos
    .filter((repo) => repo.id !== mainId)
    .map((repo) => {
      if (picks.includes(repo.id)) return { id: repo.id, picked: true };
      const blocked = unreadable(repo, reader) ?? (picks.length >= MAX_READS ? { kind: "full" as const, mark: markOf("unknown", "full"), note: `${MAX_READS} picked · remove one first` } : undefined);
      return { id: repo.id, picked: false, ...(blocked !== undefined && { blocked }) };
    });
}

export interface ReadLine {
  readonly id: string;
  readonly part: "main repo" | "also read";
  /** What is sent where: "code the agent reads → Claude Code". */
  readonly sent: string;
  /** Why Start refuses because of this repo. */
  readonly problem?: { readonly kind: Blocked["kind"]; readonly mark: Mark; readonly text: string; readonly settings?: true };
}

export interface ReadFacts {
  /** The main repo first, then the repos picked to read: one line each. */
  readonly lines: readonly ReadLine[];
  /** "nothing · Ask is read-only in all 3 repos". */
  readonly changes: string;
  /** Why Start refuses for the whole setup, not for one repo (the agent is not on Claude Code). */
  readonly refusal: string | undefined;
  /** The picked repos that cannot be read: removing them is the way out. */
  readonly removable: readonly string[];
  /** Why Start is off because of what is read; undefined when every repo can be read. */
  readonly reason: string | undefined;
}

/** What is read and sent, per repo, for the main repo and the repos picked to read; undefined while nothing is picked. */
export function readFacts(repos: readonly RepoSummary[], mainId: string | undefined, picks: readonly string[], reader: Reader | undefined, workflowName: string): ReadFacts | undefined {
  if (mainId === undefined || picks.length === 0) return undefined;
  const sent = reader === undefined ? "code the agent reads" : reader.cloud ? `code the agent reads → ${reader.backend}` : "code the agent reads stays on this computer";
  const lines: ReadLine[] = [mainId, ...picks].map((id, index) => {
    const repo = repos.find((candidate) => candidate.id === id);
    const part = index === 0 ? "main repo" : "also read";
    const found = repo === undefined ? { kind: "gone" as const, mark: markOf("warning"), note: "No longer set up." } : unreadable(repo, reader);
    const text = found === undefined ? undefined : found.kind === "local_only" ? `Local AI only: its code may not go to ${reader?.backend ?? "a cloud agent"}` : found.note;
    const problem = found === undefined || text === undefined ? undefined : { kind: found.kind, mark: found.mark, text, ...("settings" in found && found.settings === true && { settings: true as const }) };
    return { id, part, sent, ...(problem !== undefined && { problem }) };
  });
  const removable = lines.filter((line) => line.part === "also read" && line.problem !== undefined).map((line) => line.id);
  const refusal = reader !== undefined && !reader.claudeCode ? `${workflowName} reads other repos only on Claude Code for now: ${reader.name} runs on ${reader.backend}.` : undefined;
  const stuck = lines.find((line) => line.problem !== undefined);
  const reason = refusal ?? (removable.length > 0 ? `Fix or remove ${list.format(removable)} to start.` : stuck === undefined ? undefined : `${stuck.id}: ${stuck.problem?.text}`);
  return { lines, changes: `nothing · ${workflowName} is read-only in all ${lines.length} repos`, refusal, removable, reason };
}

/**
 * The way out of a refused read, in words: remove the repos that cannot be read (or fix a missing
 * folder), and when the cause is a cloud agent say so. The count is how many repos the item then reads.
 */
export function wayOut(facts: ReadFacts, reader: Reader | undefined, workflowName: string): { readonly text: string; readonly settings: boolean; readonly remaining: number } | undefined {
  // Removing repos does not help when the agent cannot read other repos at all, or the item's own repo cannot be read.
  if (facts.removable.length === 0 || facts.refusal !== undefined || facts.lines[0]?.problem !== undefined) return undefined;
  const names = new Intl.ListFormat("en", { type: "disjunction" }).format(facts.removable);
  const kinds = new Set(facts.lines.filter((line) => facts.removable.includes(line.id)).map((line) => line.problem?.kind));
  const settings = kinds.has("missing");
  const cloud = kinds.has("local_only") && reader !== undefined ? `${reader.name} runs on ${reader.backend}, in the cloud. ` : "";
  const text = kinds.has("local_only") && !settings ? `${cloud}Remove ${names}, or give ${workflowName} an agent that runs on this computer.` : `${cloud}Remove ${names}${settings ? ", or set its new folder in" : "."}`;
  return { text, settings, remaining: facts.lines.length - facts.removable.length };
}

/** The repos a refused start names, from the engine's message: ids are lower-case words and hyphens, so a whole-word match is exact. */
export function namedIn(message: string, ids: readonly string[]): readonly string[] {
  return ids.filter((id) => new RegExp(`(^|[^a-z0-9-])${id.replace(/[^a-z0-9-]/g, "")}($|[^a-z0-9-])`).test(message));
}

export interface NoChecks {
  /** Why the workflow cannot run on the chosen repo. */
  readonly reason: string;
  /** The workflow to use instead, when the setup has it. */
  readonly instead?: WorkflowSummary;
}

/**
 * A workflow with a step that runs the repo's checks cannot run on a chosen repo that lists none:
 * the reason, and Quick change to use instead. Undefined when the workflow can run.
 */
export function noChecks(workflow: WorkflowSummary | undefined, repos: readonly RepoSummary[], repoIds: readonly string[], workflows: readonly WorkflowSummary[]): NoChecks | undefined {
  if (workflow === undefined || !workflow.steps.some((step) => step.checks !== undefined && "from" in step.checks)) return undefined;
  const bare = repos.find((repo) => repoIds.includes(repo.id) && repo.checks.length === 0);
  if (bare === undefined) return undefined;
  const instead = workflows.find((candidate) => candidate.id === QUICK_CHANGE_ID && candidate.id !== workflow.id);
  return {
    reason: `${workflow.name} runs the repo's checks, and ${bare.id} lists none, so it can't run there.`,
    ...(instead !== undefined && { instead }),
  };
}
