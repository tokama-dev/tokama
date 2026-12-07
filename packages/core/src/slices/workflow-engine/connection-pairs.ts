// Where connection results can go: for each connection and each cloud AI service a workflow would
// produce, one pair. This is the one place that decides it. A cloud step carries a connection when
// it uses the connection itself, sees (directly or through other steps) a step that does, or gets the
// notes block while another step of the workflow carries it (a note can quote that step's words), or is in
// the range of a reviewer and so gets its feedback, which carries what the reviewer carries. A step
// on a local agent gives no pair. The start refusal, the "blocked" mark in `setup`, the line "Results
// from X go to Y" and the check before each agent call all read these pairs.
import type { AiCliId, ConnectionId, StepId, WorkflowStepDef } from "../../kernel/schemas/index.js";
import { reviewedSteps } from "./review-range.js";

/** The AI service a cloud step's agent sends its prompt to. */
export interface StepProvider {
  readonly cliId: AiCliId;
  /** The AI CLI's name, as people read it: `Claude Code`. */
  readonly cliName: string;
  /** The company one word names: `Anthropic`. */
  readonly name: string;
  /** The call's environment or config can send it elsewhere, so no company is named. */
  readonly routed: boolean;
  /**
   * The step's prompt carries the engineer's notes. A note can quote what another step's agent wrote,
   * so such a step carries every connection another step of the workflow carries, even without seeing that step.
   */
  readonly notes?: boolean | undefined;
}

export interface ConnectionPair {
  readonly connectionId: ConnectionId;
  readonly provider: StepProvider;
  /** The cloud steps of the workflow that carry this connection to this provider, in workflow order. */
  readonly stepIds: readonly StepId[];
}

/** What `sent_to` in connections.yaml keeps for a pair: the company, or `routed:<cli>` when the call can be sent elsewhere. */
export const pairKey = (provider: Pick<StepProvider, "cliId" | "name" | "routed">): string => (provider.routed ? `routed:${provider.cliId}` : provider.name);

/** The steps whose results reach `step`: what it sees, followed through the steps they see, and itself. Loops in `sees` cannot hang it. */
function reaching(steps: readonly Pick<WorkflowStepDef, "id" | "sees">[], from: StepId): Set<StepId> {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const found = new Set<StepId>([from]);
  const todo = [from];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    for (const seen of byId.get(id)?.sees ?? []) {
      if (!found.has(seen)) {
        found.add(seen);
        todo.push(seen);
      }
    }
  }
  return found;
}

/**
 * The pairs of a workflow, in workflow order of the first step that carries each. `providerOf` answers
 * for a step's agent: undefined for a local agent or one that is not known.
 */
export function connectionPairs(
  steps: readonly (Pick<WorkflowStepDef, "id" | "sees" | "connections"> & Partial<Pick<WorkflowStepDef, "doneWhen" | "ifChangesRequested">>)[],
  providerOf: (stepId: StepId) => StepProvider | undefined,
): ConnectionPair[] {
  const pairs = new Map<string, { connectionId: ConnectionId; provider: StepProvider; stepIds: StepId[] }>();
  for (const step of steps) {
    const provider = providerOf(step.id);
    if (provider === undefined) continue;
    const reach = reaching(steps, step.id);
    // The feedback route: a reviewer's words go back to a step in the range it reviews, which need not see the reviewer. That step carries what the reviewer carries.
    for (const [at, reviewer] of steps.entries()) {
      if (reviewer.doneWhen !== "reviewer approves" || !reviewedSteps(steps, at).some((reviewed) => reviewed.id === step.id)) continue;
      for (const id of reaching(steps, reviewer.id)) reach.add(id);
      if (providerOf(reviewer.id)?.notes === true) for (const other of steps) for (const id of reaching(steps, other.id)) reach.add(id);
    }
    // The notes route: the notes are the item's, so a step is given the ones written after any other step, and a retry after Request changes runs a step again after a later one. Any other step counts, not only an earlier one.
    if (provider.notes === true) for (const other of steps) for (const id of reaching(steps, other.id)) reach.add(id);
    const ids = new Set(steps.filter((candidate) => reach.has(candidate.id)).flatMap((candidate) => candidate.connections.map((use) => use.connectionId)));
    for (const connectionId of ids) {
      const key = `${connectionId}\0${pairKey(provider)}`;
      const pair = pairs.get(key) ?? { connectionId, provider, stepIds: [] };
      pair.stepIds.push(step.id);
      pairs.set(key, pair);
    }
  }
  return [...pairs.values()];
}

/** A pair a connection's Local AI only switch forbids. */
export interface BlockedPair {
  readonly connectionId: ConnectionId;
  readonly stepId: StepId;
  readonly provider: StepProvider;
}

/** The pairs whose connection is set to Local AI only: one entry per carrying step. */
export function blockedPairs(pairs: readonly ConnectionPair[], localAiOnly: ReadonlySet<string>): BlockedPair[] {
  return pairs.filter((pair) => localAiOnly.has(pair.connectionId)).flatMap((pair) => pair.stepIds.map((stepId) => ({ connectionId: pair.connectionId, stepId, provider: pair.provider })));
}

/** The sentence a start (or a call) is refused with. */
export function blockedMessage(blocked: BlockedPair, connectionName: string, stepName: string): string {
  return `'${connectionName}' is set to Local AI only, and the step '${stepName}' runs on ${blocked.provider.cliName}. Give the step a local agent, or turn the switch off in Settings › Connections.`;
}
