// Pure builders for the fields of the usage events (`agent_call`, `item_outcome`, `session_start`).
// They turn what the engine knows into the few fixed words, codes and numbers an event may hold:
// anything a user could have typed (a workflow name, an agent name, a step id of their own, a
// model name) is cut here to a code or to `custom`, so the engine cannot send it by mistake.
import type { AgentCallErrorKind, AgentCallOutcome, AgentCallReason, AgentCallResult, AiCliId, ItemEndReason, RunFailure, StepRefInput, WorkflowEventRefInput } from "../../kernel/schemas/index.js";

/**
 * Why a loop guard stopped a call. The same words as the execution slice's stop reasons: a slice
 * does not import another, and a change there fails the exhaustive switch below at the engine.
 */
export type GuardStop = "turn_cap" | "repeat_limit" | "idle" | "silent" | "tool_silent" | "timeout";
/** A failure of the call itself that is not one of the error kinds. */
export type CallProblem = "sandbox_refused" | "cli_missing" | "output_unreadable";

export interface CallEnd {
  readonly outcome: AgentCallOutcome;
  /** The guard that stopped the call; it stands over `outcome` unless the call completed. */
  readonly guardStop?: GuardStop | null | undefined;
  /** Of a failed call. */
  readonly errorKind?: AgentCallErrorKind | undefined;
  readonly problem?: CallProblem | undefined;
  /** Of an aborted call: who stopped it. A call aborted for any other cause counts as the user's stop. */
  readonly abortedBy?: "user" | "engine_restart" | undefined;
}

/** The reason of an agent call, by what ended it. */
export function callReason(end: CallEnd): AgentCallReason {
  switch (end.outcome) {
    case "completed":
      return "ok";
    case "failed":
    case "aborted":
      if (end.guardStop !== undefined && end.guardStop !== null) return guardReason(end.guardStop);
      if (end.outcome === "aborted") return end.abortedBy === "engine_restart" ? "engine_restart" : "user_stopped";
      return end.problem ?? errorReason(end.errorKind);
  }
}

function guardReason(stop: GuardStop): AgentCallReason {
  switch (stop) {
    case "turn_cap":
      return "turn_cap";
    case "repeat_limit":
    case "idle":
      return "loop_guard";
    case "silent":
      return "silent";
    case "tool_silent":
      return "tool_silent";
    case "timeout":
      return "timeout";
  }
}

function errorReason(kind: AgentCallErrorKind | undefined): AgentCallReason {
  switch (kind) {
    case undefined:
      return "other";
    case "quota":
    case "rate_limit":
    case "auth":
    case "crash":
    case "timeout":
      return kind;
  }
}

const RESULT_OF: Readonly<Record<AgentCallReason, AgentCallResult>> = {
  ok: "finished",
  loop_guard: "stopped",
  silent: "stopped",
  tool_silent: "stopped",
  turn_cap: "stopped",
  timeout: "stopped",
  user_stopped: "stopped",
  engine_restart: "stopped",
  quota: "failed",
  rate_limit: "failed",
  auth: "failed",
  crash: "failed",
  sandbox_refused: "failed",
  cli_missing: "failed",
  output_unreadable: "failed",
  other: "failed",
};

/** `finished`, `stopped` (a guard, the user or a restart) or `failed`. */
export const callResult = (reason: AgentCallReason): AgentCallResult => RESULT_OF[reason];

/** The reason an item ended for, when an attempt's run failed; `problem` says what a `crash` was, when the runtime knew. */
export function runFailureReason(failure: RunFailure, problem?: CallProblem): ItemEndReason {
  switch (failure) {
    case "crash":
      return problem ?? failure;
    case "quota":
    case "rate_limit":
    case "auth":
    case "timeout":
    case "silent":
    case "tool_silent":
    case "engine_restart":
      return failure;
  }
}

/** A step as the workflow lists it: the ids the workflow's author wrote. */
export interface StepSignature {
  readonly id: string;
  readonly agentId: string;
}

/** A workflow that ships with Tokama: its id, the version (8 hex of a hash of its file) and its steps. */
export interface KnownWorkflow {
  readonly id: string;
  readonly version: string;
  readonly steps: readonly StepSignature[];
}

/** A workflow of the engine's, as far as an event needs to know it. */
export interface WorkflowSubject {
  /** `<repo>/<id>` or `builtin/<id>`: what the code is made from. */
  readonly ref: string;
  /** It ships with Tokama and is not the user's. */
  readonly builtin: boolean;
  readonly id: string;
  readonly steps: readonly StepSignature[];
  /** The version of the built-in workflow's file when the item started, when the item's log recorded it; else the shipped version is used. */
  readonly version?: string | undefined;
}

/** The built-in workflow whose steps (their ids and agents, in order) are exactly these; null when none is. */
export function basedOn(steps: readonly StepSignature[], known: readonly KnownWorkflow[]): string | null {
  const same = (a: readonly StepSignature[], b: readonly StepSignature[]) => a.length === b.length && a.every((step, i) => step.id === b[i]?.id && step.agentId === b[i]?.agentId);
  return known.find((workflow) => same(workflow.steps, steps))?.id ?? null;
}

/**
 * The workflow of an event. A built-in one that is in `known` is named by its id and version. Every
 * other is only a code from `codeOf` (made with a secret of this install) and the built-in one it
 * was copied from, if any.
 */
export function workflowEventRef(subject: WorkflowSubject, known: readonly KnownWorkflow[], codeOf: (ref: string) => string): WorkflowEventRefInput {
  const shipped = subject.builtin ? known.find((workflow) => workflow.id === subject.id) : undefined;
  if (shipped !== undefined) return { kind: "builtin", id: shipped.id, version: subject.version ?? shipped.version };
  return { kind: "custom", code: codeOf(subject.ref), basedOn: basedOn(subject.steps, known) };
}

/**
 * A step of an event. Its id is sent only in a built-in workflow, and the agent only as the id of
 * a built-in agent (`planner`, `builder`): the user's own ids become null and `custom`.
 * `position` counts from 0.
 */
export function stepRef(workflow: WorkflowEventRefInput, step: StepSignature, position: number, of: number, builtinAgentIds: ReadonlySet<string>): StepRefInput {
  // The workflow ref of `workflowEventRef` says whether the workflow is a shipped one.
  return { id: workflow.kind === "builtin" ? step.id : null, index: position + 1, of, role: builtinAgentIds.has(step.agentId) ? step.agentId : "custom" };
}

// Each family has one shape made of numbers and fixed words, so a deployment or gateway name a
// team chose (`gpt-4o-northwind-prod`), a fine-tune id (`:`) and an ARN (`/`) are `custom`. `o1` to
// `o9` match exactly, so `orders-model` does not. The aliases are the words agent files use for a
// Claude model.
const CLAUDE = "(?:(?:opus|sonnet|haiku|fable)-)?\\d{1,2}(?:-\\d{1,2})?(?:-(?:opus|sonnet|haiku|fable))?(?:-\\d{8}|-latest)?";
const DATE = "\\d{4}-\\d{2}-\\d{2}";
const CLOUD_SHAPES = [
    `claude-${CLAUDE}`,
    `(?:us|eu|apac|global)\\.anthropic\\.claude-${CLAUDE}(?:-v\\d{1,2}(?::\\d)?)?`,
    `gpt-\\d{1,2}(?:\\.\\d{1,2})?o?(?:-(?:mini|nano|pro|turbo|codex|max|preview|chat-latest|${DATE}|\\d{4}))*`,
    `o[1-9](?:-(?:mini|pro|preview|${DATE}))*`,
    `codex(?:-(?:mini|max|latest|${DATE}))+`,
    "sonnet|opus|haiku|fable",
];
const CLOUD_MODEL = new RegExp(`^(?:${CLOUD_SHAPES.map((shape) => `(?:${shape})`).join("|")})$`);
const MODEL_CHARS = /^[a-z0-9][a-z0-9._:-]{0,47}$/;

/** Models people run on Ollama, by name before the tag; one that is not here is `custom`. */
export const PUBLIC_LOCAL_MODELS: readonly string[] = [
  "llama3",
  "llama3.1",
  "llama3.2",
  "llama3.3",
  "llama4",
  "qwen2.5",
  "qwen2.5-coder",
  "qwen3",
  "qwen3-coder",
  "deepseek-r1",
  "deepseek-coder",
  "deepseek-coder-v2",
  "gemma2",
  "gemma3",
  "mistral",
  "mistral-nemo",
  "mixtral",
  "phi3",
  "phi4",
  "codellama",
  "codegemma",
  "starcoder2",
  "granite-code",
  "gpt-oss",
  "devstral",
];

/** One part of a public model tag: a size (`7b`), a quantization (`q4_k_m`) or a plain word. A tag is user text, so only these shapes are sent. */
const TAG_PART = /^(?:\d{1,3}(?:\.\d{1,2})?[bm]|q\d(?:_(?:[01]|k(?:_[sml])?))?|latest|instruct|chat|text|base|it|fp16|thinking)$/;

/**
 * The model of an event. A cloud AI tool's model is kept only when it starts with a public name
 * (`claude-`, a Bedrock region plus `.anthropic.claude-`, `gpt-`, `o1` to `o9`, `codex-`) or is an
 * alias (`sonnet`, `opus`, `haiku`, `fable`); a local one only when it is
 * on the public list, with a tag only when the tag is a size or a quantization. Anything else is
 * `custom`, and no model at all is null.
 */
export function modelLabel(cliId: AiCliId, model: string | null | undefined): string | null {
  if (model === undefined || model === null || model === "") return null;
  if (cliId === "ollama") {
    const [base = "", tag, ...rest] = model.split(":");
    if (rest.length > 0 || !PUBLIC_LOCAL_MODELS.includes(base)) return "custom";
    const label = `${base}:${tag}`;
    return tag !== undefined && tag.split("-").every((part) => TAG_PART.test(part)) && MODEL_CHARS.test(label) ? label : base;
  }
  return CLOUD_MODEL.test(model) && MODEL_CHARS.test(model) ? model : "custom";
}

/** The number of repos as the range a `session_start` entry holds. */
export function reposRange(count: number): "0" | "1" | "2-5" | "6+" {
  return count <= 0 ? "0" : count === 1 ? "1" : count <= 5 ? "2-5" : "6+";
}
