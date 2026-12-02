// The `ai_clis` query: each AI CLI, found or not, logged in or not, and exactly what Tokama runs.
// The arguments and environment names come from the adapter's own description of a call, and the
// state from the same health checks as the setup. Environment variable names only, never values.
// Each supported CLI also lists the models an agent can pick on it.
import { type AgentCallUsage, type AgentSummary, type AiCli, type AiCliAdapter, type AiCliEnvRow, type AiCliId, aiCliAdapters, type AiCliModelList, type AiClisResult, type CliHealth, findOnPath, type ProcessRunner } from "@tokama/core";
import { cliState, KNOWN } from "./real/clis.js";

/** The schema's limit on names listed under one CLI. */
const MAX_USED_BY = 200;

/** The newest calls read per side (with and without own setup), and the fewest per side that make a measure. */
const MEASURE_CALLS = 10;
const MEASURE_MIN_CALLS = 3;
const ROUND_TOKENS = 1000;

const inputOf = (call: AgentCallUsage): number => call.tokens.input + call.tokens.cacheRead + call.tokens.cacheWrite;
const average = (calls: readonly AgentCallUsage[]): number => calls.reduce((sum, call) => sum + inputOf(call), 0) / calls.length;

/**
 * What the own setup adds to a call of a CLI, roughly: for each agent that has enough completed
 * calls both with it and without it, the average input tokens (plain, cache read and cache write)
 * of its newest calls with it, less those without; then the mean of those differences. Calls of
 * different agents are never set against each other. A call counts what it read over all its
 * turns, so the figure grows with the number of turns: it says how much larger a call is, not the
 * setup's size. Rounded to thousands; absent when no agent has enough calls on both sides or the
 * result is under a thousand.
 */
export function ownSetupTokens(calls: readonly AgentCallUsage[], cliId: AiCliId): number | undefined {
  const ofCli = calls.filter((call) => call.cliId === cliId && call.outcome === "completed" && call.ownSetup !== undefined);
  const differences: number[] = [];
  for (const agentId of new Set(ofCli.map((call) => call.agentId))) {
    const recent = (own: boolean) =>
      ofCli
        .filter((call) => call.agentId === agentId && call.ownSetup === own)
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, MEASURE_CALLS);
    const on = recent(true);
    const off = recent(false);
    if (on.length >= MEASURE_MIN_CALLS && off.length >= MEASURE_MIN_CALLS) differences.push(average(on) - average(off));
  }
  if (differences.length === 0) return undefined;
  const added = Math.round(differences.reduce((sum, difference) => sum + difference, 0) / differences.length / ROUND_TOKENS) * ROUND_TOKENS;
  return added > 0 ? added : undefined;
}

/** A CLI's models, or why Tokama has none to list. */
export type ModelsAnswer = AiCliModelList | { readonly problem: string };

/** Reads a CLI's models; what the engine passes is `modelLists` for real mode and a fixed list for sample mode. */
export type ModelsOf = (adapter: AiCliAdapter, health: CliHealth | undefined, path: string | undefined) => Promise<ModelsAnswer>;

export interface AiClisInput {
  readonly clis: readonly CliHealth[];
  /** The agents Tokama knows; each is listed under the CLI it runs on. */
  readonly agents: readonly Pick<AgentSummary, "name" | "cliId">[];
  /** Where the CLI is looked up: the PATH of this environment, as the runner reduces it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly models: ModelsOf;
  /** The person's switch "Use my own setup" for a CLI. */
  readonly ownSetup: (cliId: AiCliId) => boolean;
  /** The extra environment variables the person set for a CLI, by name; never their values. Default: none. */
  readonly extraEnv?: (cliId: AiCliId) => readonly AiCliEnvRow[];
  /** The agent calls of the items, to measure what the own setup adds. Default: none. */
  readonly calls?: () => readonly AgentCallUsage[];
}

/**
 * Asks each CLI for its models, and keeps a good answer for the same CLI file and version: the
 * list does not change until the CLI does. A problem is never kept, so the next query asks again.
 * A CLI that did not answer its health check is not asked a second time.
 */
export function modelLists(runner: ProcessRunner): ModelsOf {
  const kept = new Map<string, Promise<ModelsAnswer>>();
  return (adapter, health, path) => {
    if (adapter.models === undefined) return Promise.resolve({ problem: `${adapter.name} has no model list.` });
    const state = cliState(health);
    if (state === "no_answer") return Promise.resolve({ problem: `Tokama could not check ${adapter.name}, so it cannot list its models. Check again in a moment.` });
    if (state === "not_installed") return Promise.resolve({ problem: `${adapter.name} is not installed, so Tokama cannot list its models.` });
    const key = `${adapter.id}\0${path ?? ""}\0${health?.version ?? ""}`;
    const known = kept.get(key);
    if (known !== undefined) return known;
    const asked = adapter.models({ runner }).catch((): ModelsAnswer => ({ problem: `Tokama could not read the model list of ${adapter.name}.` }));
    kept.set(key, asked);
    void asked.then((answer) => {
      if ("problem" in answer && kept.get(key) === asked) kept.delete(key);
    });
    return asked;
  };
}

/**
 * The model a helper runs on for one CLI: its small ("light") model. Without one in its list, Claude
 * Code's is `haiku` and any other CLI's is the model it offers first; undefined when there is none.
 */
export async function helperModel(adapter: AiCliAdapter, input: Pick<AiClisInput, "clis" | "env" | "models">): Promise<string | undefined> {
  const health = input.clis.find((cli) => cli.cliId === adapter.id);
  const models = await input.models(adapter, health, findOnPath(adapter.launch().command, input.env));
  if ("problem" in models) return adapter.id === "claude-code" ? "haiku" : undefined;
  return models.tiers.light ?? (adapter.id === "claude-code" ? "haiku" : models.defaultModel);
}

async function supportedRow(adapter: AiCliAdapter, input: AiClisInput): Promise<AiCli> {
  const launch = adapter.launch();
  const health = input.clis.find((cli) => cli.cliId === adapter.id);
  const path = findOnPath(launch.command, input.env);
  const models = await input.models(adapter, health, path);
  const added = ownSetupTokens(input.calls?.() ?? [], adapter.id);
  return {
    supported: true,
    cliId: adapter.id,
    name: adapter.name,
    description: adapter.description,
    state: cliState(health),
    ...(health?.version === undefined ? {} : { version: health.version }),
    ...(path === undefined ? {} : { path }),
    ...(health?.message === undefined ? {} : { message: health.message }),
    loginCommand: adapter.loginCommand,
    command: launch.command,
    headlessArgs: [...launch.headlessArgs],
    modelArgs: [...launch.modelArgs],
    permissionArgs: [...launch.permissionArgs],
    promptVia: launch.promptVia,
    roleArgs: [...launch.roleArgs],
    resumeArgs: [...launch.resumeArgs],
    envNames: [...launch.envNames],
    extraEnv: (input.extraEnv?.(adapter.id) ?? []).map((row) => ({ ...row })),
    ...("problem" in models
      ? { models: [], tiers: {}, modelsProblem: models.problem.slice(0, 500) }
      : { models: models.models.map((model) => ({ ...model })), defaultModel: models.defaultModel, tiers: { ...models.tiers } }),
    ownSetup: input.ownSetup(adapter.id),
    ...(added !== undefined && { ownSetupTokens: added }),
    ownSetupPaths: [...(adapter.ownSetupPaths ?? [])],
    usedBy: input.agents.filter((agent) => agent.cliId === adapter.id).map((agent) => agent.name).slice(0, MAX_USED_BY),
  };
}

/** One supported row per adapter, then the CLIs Tokama knows that this build has no adapter for. */
export async function aiClis(input: AiClisInput, list: readonly AiCliAdapter[] = aiCliAdapters): Promise<AiClisResult> {
  const supported = await Promise.all(list.map((adapter) => supportedRow(adapter, input)));
  const missing = (Object.entries(KNOWN) as [keyof typeof KNOWN, (typeof KNOWN)[keyof typeof KNOWN]][])
    .filter(([cliId]) => !list.some((adapter) => adapter.id === cliId))
    .map(([cliId, known]): AiCli => ({ supported: false, cliId, ...known }));
  return { clis: [...supported, ...missing] };
}
