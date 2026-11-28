// Turns what the run loop and the item logs know into the fields of the usage events
// (`agent_call`, `item_outcome`). Pure: the codes, the lists of shipped workflows and agents and
// the AI tool versions come in as arguments, and the store checks every field against its schema.
// Nothing the user typed passes through: no text of the item, no names, no commands.
import {
  type AgentCallFact,
  type AgentCallFields,
  BUILTIN_AGENT_IDS,
  callReason,
  callResult,
  type ItemEndReason,
  type ItemOutcomeFields,
  type KnownWorkflow,
  loadBuiltins,
  modelLabel,
  parseTemplateRecord,
  runFailureReason,
  runsInCloud,
  sha256Hex,
  type StoredItem,
  stepRef,
  type TemplateRecord,
  type TokenUsage,
  workflowRef,
} from "@tokama/core";
import { kindOf } from "./real/records.js";

/** What the builders need from the engine. */
export interface EventContext {
  /** The 16-hex code of an item id. */
  readonly itemCode: (itemId: string) => string;
  /** The 16-hex code of a user's own workflow, by its ref. */
  readonly workflowCode: (ref: string) => string;
  readonly known: readonly KnownWorkflow[];
  /** The version the AI tool printed, or null. */
  readonly cliVersion: (cliId: string) => string | null;
}

const BUILTIN_AGENTS: ReadonlySet<string> = new Set(BUILTIN_AGENT_IDS);

/** The workflows that ship with Tokama: id, version (8 hex of a hash of the file) and steps. Read once. */
export async function knownWorkflows(): Promise<KnownWorkflow[]> {
  const loads = await loadBuiltins(new Map(BUILTIN_AGENT_IDS.map((id) => [id, { cloud: true }])));
  return loads.flatMap((load) =>
    load.ok ? [{ id: load.template.id, version: sha256Hex(load.text, 8), steps: load.template.steps.map((step) => ({ id: step.id, agentId: step.agentId })) }] : [],
  );
}

const workflowOf = (template: TemplateRecord, context: EventContext) =>
  workflowRef(
    { ref: template.ref, builtin: template.source.kind === "builtin", id: template.id, steps: template.steps.map((step) => ({ id: step.id, agentId: step.agentId })) },
    context.known,
    context.workflowCode,
  );

const clampInt = (value: number, max: number): number => Math.min(max, Math.max(0, Math.round(value)));

/** The `agent_call` of an agent call that ended; undefined when its step is not in the item's workflow. */
export function agentCallFields(fact: AgentCallFact, context: EventContext): AgentCallFields | undefined {
  const { template, agent, call } = fact;
  const position = template.steps.findIndex((step) => step.id === fact.stepId);
  const step = template.steps[position];
  if (step === undefined) return undefined;
  const { end, guard } = call;
  // A call that ended aborted with no guard and nobody to blame did not finish: the run loop calls that a crash too.
  const nobodyStopped = end.outcome === "aborted" && guard.stop === null && fact.abortedBy === undefined;
  const reason = callReason(
    nobodyStopped
      ? { outcome: "failed", errorKind: "crash" }
      : { outcome: end.outcome, guardStop: guard.stop, errorKind: end.errorKind, abortedBy: fact.abortedBy },
  );
  const workflow = workflowOf(template, context);
  return {
    item: context.itemCode(fact.itemId),
    itemKind: kindOf(template),
    workflow,
    step: stepRef(workflow, { id: step.id, agentId: step.agentId }, position, template.steps.length, BUILTIN_AGENTS),
    attempt: Math.max(1, Math.min(50, fact.attempt)),
    cli: { id: agent.cliId, version: context.cliVersion(agent.cliId) },
    model: modelLabel(agent.cliId, agent.model),
    runsOn: runsInCloud(agent.cliId) ? "cloud" : "local",
    dataRule: step.data,
    // Every call is given a sandbox; an AI tool that cannot run it refuses the call, and that is a failed call, not an unsandboxed one.
    sandbox: "on",
    result: callResult(reason),
    reason,
    // The runtimes do not report an exit code.
    exitCode: null,
    durationMs: clampInt(call.endedAt - call.startedAt, Number.MAX_SAFE_INTEGER),
    firstOutputMs: call.firstEventAt === null ? null : clampInt(call.firstEventAt - call.startedAt, Number.MAX_SAFE_INTEGER),
    turns: guard.turns,
    toolCalls: call.toolCalls,
    tokens: end.usage,
  };
}

const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface Attempt {
  readonly step: StoredItem["steps"][number];
  readonly attempt: StoredItem["steps"][number]["attempts"][number];
}

/**
 * Why an item ended without being done, by the first of these that holds: the repo setup failed
 * and no attempt began after it; the latest attempt's run failed (its failure); the latest
 * attempt was stopped (the engineer); the latest attempt of a step that runs checks failed;
 * otherwise `user_stopped` for a stopped item and `other` for a failed one.
 */
function endReason(item: StoredItem, template: TemplateRecord, latest: Attempt | undefined): ItemEndReason | null {
  const outcome = item.outcome?.kind;
  if (outcome === undefined || outcome === "done" || outcome === "no_action_needed") return null;
  const lastDecision = item.decisions.at(-1);
  if (lastDecision?.setupFailed !== undefined && (latest === undefined || latest.attempt.startedAt <= lastDecision.askedAt)) return "setup_failed";
  if (latest?.attempt.result === "run_failed" && latest.attempt.failure !== undefined) return runFailureReason(latest.attempt.failure);
  if (latest?.attempt.result === "stopped") return "user_stopped";
  if (latest?.attempt.result === "failed" && template.steps.find((step) => step.id === latest.step.id)?.doneWhen === "checks pass") return "checks_failed";
  return outcome === "stopped" ? "user_stopped" : "other";
}

/** The `item_outcome` of an item that ended; undefined when it has not ended or its own copy of the workflow does not load. */
export function itemOutcomeFields(item: StoredItem, context: EventContext): ItemOutcomeFields | undefined {
  const { outcome } = item;
  const parsed = parseTemplateRecord(item.template.record);
  if (outcome === undefined || !parsed.ok) return undefined;
  const template = parsed.value;
  const workflow = workflowOf(template, context);
  const attempts: Attempt[] = item.steps.flatMap((step) => step.attempts.map((attempt) => ({ step, attempt })));
  const latest = attempts.reduce<Attempt | undefined>((best, next) => (best === undefined || next.attempt.startedAt >= best.attempt.startedAt ? next : best), undefined);
  const position = template.steps.findIndex((step) => step.id === latest?.step.id);
  const checks = attempts.flatMap(({ attempt }) => attempt.checks);
  // A question still open when the item ended waited until then.
  const waited = item.decisions.reduce((sum, decision) => sum + Math.max(0, (decision.resolved?.at ?? outcome.at) - decision.askedAt), 0);
  const tokens = (item.calls ?? []).reduce<TokenUsage>(
    (sum, call) => ({ input: sum.input + call.tokens.input, output: sum.output + call.tokens.output, cacheRead: sum.cacheRead + call.tokens.cacheRead, cacheWrite: sum.cacheWrite + call.tokens.cacheWrite }),
    NO_TOKENS,
  );
  return {
    item: context.itemCode(item.id),
    itemKind: kindOf(template),
    workflow,
    outcome: outcome.kind,
    reason: endReason(item, template, latest),
    endedAt: position < 0 ? null : { id: workflow.kind === "builtin" ? (template.steps[position]?.id ?? null) : null, index: position + 1, of: template.steps.length },
    agentCalls: item.calls?.length ?? 0,
    attempts: attempts.length,
    durationMs: Math.max(0, Math.round(outcome.at - item.createdAt)),
    waitedOnUserMs: Math.round(waited),
    checks: { run: checks.length, failed: checks.filter((check) => !check.passed).length },
    repos: Math.min(item.repoIds.length, 3),
    tokens,
  };
}
