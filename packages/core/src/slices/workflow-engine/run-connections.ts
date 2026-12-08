// What the run loop needs of connections: the tools a step may call, the checks before an item
// starts (and before each agent call), and the hand-over to the call. It reads connections through
// a small port the engine fills from `connections.yaml` and the OS secret store, so this slice
// imports neither (only `workflow-engine` composes slices, and it takes the port from its caller).
import type { ConnectorTarget } from "../../kernel/ports/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { ConnectionId, ConnectionLine, ConnectionUse, StepId, WorkflowRecord, WorkflowStepDef } from "../../kernel/schemas/index.js";
import { blockedMessage, blockedPairs, connectionPairs, pairKey, type ConnectionPair, type StepProvider } from "./connection-pairs.js";

/** A connection as it is now. Read at each use: its switch can change while an item runs. */
export interface RunConnection {
  readonly id: string;
  readonly name: string;
  readonly localAiOnly: boolean;
  /** The tools the person ticked. */
  readonly ticked: readonly string[];
  /** Every tool of the last listing, ticked or not. Absent: no listing is known, so no tool can be named in a deny rule. */
  readonly listed?: readonly string[];
  /** The AI services (`sentTo` keys) this connection's results have gone to. */
  readonly sentTo: readonly string[];
}

export interface ConnectionsForRuns {
  /** The stored connections. Rejects with one plain reason when connections.yaml cannot be read: a list that is unknown is never an empty one. */
  list(): Promise<readonly RunConnection[]>;
  /** The server definition with its secret values read from the OS secret store, or one plain reason (a secret is missing, the store is locked). */
  target(id: string): Promise<Result<ConnectorTarget, string>>;
  /** Keeps that results of the connection went to this AI service. Idempotent; a failure is the caller's to log. */
  recordSentTo(id: string, key: string): Promise<void>;
}

/** The tools a step may call on a connection: the ticked ones, narrowed by the step. */
export function allowedTools(stepName: string, use: Pick<ConnectionUse, "tools">, connection: RunConnection): Result<string[], string> {
  if (connection.ticked.length === 0) return err(`Tick at least one tool of '${connection.name}' first.`);
  if (use.tools === undefined) return ok([...connection.ticked]);
  const unticked = use.tools.find((tool) => !connection.ticked.includes(tool));
  if (unticked !== undefined) return err(`The step '${stepName}' names the tool '${unticked}' of '${connection.name}', which is not ticked. Tick it in Settings › Connections, or take it out of the step.`);
  return ok([...new Set(use.tools)]);
}

/** Which AI service each step of the workflow sends to: undefined for a step on a local agent. */
export type ProviderOf = (step: WorkflowStepDef) => StepProvider | undefined;

export const pairsOf = (workflow: Pick<WorkflowRecord, "steps">, providerOf: ProviderOf): ConnectionPair[] => {
  const byId = new Map(workflow.steps.map((step) => [step.id, step]));
  return connectionPairs(workflow.steps, (id) => providerOf(byId.get(id)!));
};

/**
 * The connections of this machine for a workflow, or one plain reason when they cannot be read. A
 * workflow that names none does not read them. Failing closed matters: with an empty list the Local AI
 * only switch of every connection would be off.
 */
export async function connectionsOf(workflow: Pick<WorkflowRecord, "steps">, port: ConnectionsForRuns | undefined): Promise<Result<readonly RunConnection[], string>> {
  if (port === undefined || !workflow.steps.some((step) => step.connections.length > 0)) return ok([]);
  try {
    return ok(await port.list());
  } catch (error) {
    return err(`The connections of this computer cannot be read, so nothing that uses a connection runs: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const nameOf = (connections: readonly RunConnection[], id: string): string => connections.find((connection) => connection.id === id)?.name ?? id;

/** Claude Code names a server at most 64 characters; its per-call word (`tk<6 hex>_`) takes 9, so a connection id may have 55. */
const CLAUDE_CONNECTION_ID_MAX = 55;

/** The sentence that refuses a start, or undefined. The connections are checked in the order the workflow's steps name them. */
export async function connectionStartProblem(workflow: WorkflowRecord, port: ConnectionsForRuns | undefined, providerOf: ProviderOf): Promise<string | undefined> {
  const named = workflow.steps.filter((step) => step.connections.length > 0);
  if (named.length === 0) return undefined;
  if (port === undefined) return `${workflow.name} uses connections, and this engine has none set up.`;
  const listed = await connectionsOf(workflow, port);
  if (!listed.ok) return listed.error;
  const connections = listed.value;
  for (const step of named) {
    for (const use of step.connections) {
      const connection = connections.find((candidate) => candidate.id === use.connectionId);
      if (connection === undefined) return `${workflow.name} uses the connection '${use.connectionId}', which is not set up on this computer.`;
      if (providerOf(step)?.cliId === "claude-code" && connection.id.length > CLAUDE_CONNECTION_ID_MAX) {
        return `The connection id '${connection.id}' is longer than ${CLAUDE_CONNECTION_ID_MAX} characters, and the step '${step.name}' runs on Claude Code, which cannot name a server that long. Add the connection again under a shorter id, or give the step a Codex CLI agent.`;
      }
      const tools = allowedTools(step.name, use, connection);
      if (!tools.ok) return tools.error;
    }
  }
  for (const id of new Set(named.flatMap((step) => step.connections.map((use) => use.connectionId as string)))) {
    const target = await port.target(id);
    if (!target.ok) return target.error;
  }
  return blockedProblem(workflow, connections, providerOf);
}

/** The start refusal for a connection set to Local AI only that a cloud step would carry. */
export function blockedProblem(workflow: WorkflowRecord, connections: readonly RunConnection[], providerOf: ProviderOf): string | undefined {
  const blocked = blockedPairs(pairsOf(workflow, providerOf), localAiOnlyIds(connections))[0];
  if (blocked === undefined) return undefined;
  return blockedMessage(blocked, nameOf(connections, blocked.connectionId), workflow.steps.find((step) => step.id === blocked.stepId)?.name ?? blocked.stepId);
}

/** The sentence that stops a call of `step` because a connection set to Local AI only would reach a cloud AI through it, or undefined. */
export function blockedFor(workflow: WorkflowRecord, step: WorkflowStepDef, connections: readonly RunConnection[], providerOf: ProviderOf): string | undefined {
  const blocked = blockedPairs(pairsOf(workflow, providerOf), localAiOnlyIds(connections)).find((pair) => pair.stepId === step.id);
  return blocked === undefined ? undefined : blockedMessage(blocked, nameOf(connections, blocked.connectionId), step.name);
}

/** What an attempt records of one connection its call carries. `given: false`: the step's agent got no tool of it; its results reach the agent through a step it sees or through the notes. */
export interface CarriedConnection {
  readonly connectionId: ConnectionId;
  readonly sentTo: string;
  readonly given?: false;
}

/**
 * The connections an agent call of `stepId` carries to its AI service, from the one pair computation:
 * the ones it is handed and, marked `given: false`, the ones whose results only reach it indirectly.
 * Empty for a local agent. The lines and `sent_to` read the same pairs, so the item says what they say.
 */
export function carriedBy(workflow: Pick<WorkflowRecord, "steps">, stepId: StepId, providerOf: ProviderOf, handedIds: ReadonlySet<string>): CarriedConnection[] {
  return pairsOf(workflow, providerOf)
    .filter((pair) => pair.stepIds.includes(stepId))
    .map((pair) => ({ connectionId: pair.connectionId, sentTo: pairKey(pair.provider), ...(!handedIds.has(pair.connectionId) && { given: false as const }) }));
}

/** The connections of one step's call, ready to hand to the agent. */
export interface StepHandOver {
  readonly connections: readonly { readonly id: string; readonly server: ConnectorTarget; readonly tools: readonly string[]; readonly denied: readonly string[] }[];
  /** The AI service key each connection goes to (absent for a local agent). */
  readonly sentTo: ReadonlyMap<string, string>;
}

/**
 * What an agent call of `step` gets, checked at the call: the connections exist, their tools are ticked,
 * their secrets can be read, and none set to Local AI only would reach a cloud AI through this step.
 * An `Err` is a run failure with that reason.
 */
export async function handOverFor(workflow: WorkflowRecord, step: WorkflowStepDef, port: ConnectionsForRuns | undefined, providerOf: ProviderOf): Promise<Result<StepHandOver | undefined, string>> {
  const listed = await connectionsOf(workflow, port);
  if (!listed.ok) return listed;
  const connections = listed.value;
  // The switch is asked again at every call, for a step that only sees results that came from a connection too.
  const stopped = blockedFor(workflow, step, connections, providerOf);
  if (stopped !== undefined) return err(stopped);
  if (step.connections.length === 0) return ok(undefined);
  if (port === undefined) return err(`The step '${step.name}' uses connections, and this engine has none set up.`);
  const provider = providerOf(step);
  const handed: StepHandOver["connections"][number][] = [];
  for (const use of step.connections) {
    const connection = connections.find((candidate) => candidate.id === use.connectionId);
    if (connection === undefined) return err(`The step '${step.name}' uses the connection '${use.connectionId}', which is not set up on this computer.`);
    const tools = allowedTools(step.name, use, connection);
    if (!tools.ok) return tools;
    const target = await port.target(connection.id);
    if (!target.ok) return target;
    handed.push({ id: connection.id, server: target.value, tools: tools.value, denied: (connection.listed ?? []).filter((tool) => !tools.value.includes(tool)) });
  }
  return ok({ connections: handed, sentTo: new Map(provider === undefined ? [] : handed.map((one) => [one.id, pairKey(provider)] as const)) });
}

/**
 * The facts for the lines "Results from X go to Y" of a workflow: per connection and AI service, whether
 * it is the first time, which steps carry it, and, for a connection set to Local AI only, the first step
 * that blocks the start. A client writes the sentence. Only connections this machine has are listed.
 */
export function connectionLinesOf(
  workflow: Pick<WorkflowRecord, "steps">,
  connections: readonly { readonly id: string; readonly localAiOnly?: true | undefined; readonly sentTo?: readonly string[] | undefined }[],
  providerOf: ProviderOf,
): ConnectionLine[] {
  const known = new Map(connections.map((connection) => [connection.id, connection]));
  return pairsOf(workflow, providerOf).flatMap((pair) => {
    const connection = known.get(pair.connectionId);
    if (connection === undefined) return [];
    const { provider } = pair;
    return [
      {
        connectionId: pair.connectionId,
        cliId: provider.cliId,
        provider: provider.name,
        ...(provider.routed && { routed: true as const }),
        firstTime: !(connection.sentTo ?? []).includes(pairKey(provider)),
        stepIds: pair.stepIds.slice(0, 20),
        ...(connection.localAiOnly === true && { blocked: { reason: "local_ai_only" as const, stepId: pair.stepIds[0]! } }),
      },
    ];
  });
}

/** The ids of the connections set to Local AI only. */
export const localAiOnlyIds = (connections: readonly RunConnection[]): ReadonlySet<string> => new Set(connections.filter((connection) => connection.localAiOnly).map((connection) => connection.id));
