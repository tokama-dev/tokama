// The `ai_clis` query: each AI CLI, found or not, logged in or not, and exactly what Tokama runs.
// The arguments and environment names come from the adapter's own description of a call, and the
// state from the same health checks as the setup. Environment variable names only, never values.
// Each supported CLI also lists the models an agent can pick on it.
import { type AgentSummary, type AiCli, type AiCliAdapter, type AiCliEnvRow, type AiCliId, aiCliAdapters, type AiCliModelList, type AiClisResult, type CliHealth, findOnPath, type ProcessRunner } from "@tokama/core";
import { cliState, KNOWN } from "./real/clis.js";

/** The schema's limit on names listed under one CLI. */
const MAX_USED_BY = 200;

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

async function supportedRow(adapter: AiCliAdapter, input: AiClisInput): Promise<AiCli> {
  const launch = adapter.launch();
  const health = input.clis.find((cli) => cli.cliId === adapter.id);
  const path = findOnPath(launch.command, input.env);
  const models = await input.models(adapter, health, path);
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
