// Builds what one agent call receives and checks the step's data rule a second time, at the last
// point before anything is sent. Workflow validation already refuses these cases; this check
// holds even for a forged or damaged workflow record. Never throws: every problem is a refusal.
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  connectionDerivedSteps,
  INPUT_REFERENCE,
  REFERENCE_PLACEHOLDER,
  type AgentId,
  type AiCliId,
  type DataRule,
  type RepoId,
  RepoIdSchema,
  type StepId,
  type WorkflowRecord,
  type WorkflowStepDef,
} from "../../kernel/schemas/index.js";
import { scrubPaths, scrubTokens } from "../../kernel/text/index.js";
import { CHECK_OUTPUT_MAX_BYTES, chooseMark, fence, randomMark, tail } from "./fence.js";
import { tokamaRules } from "./rules.js";

/** Larger inputs are refused, never cut: a cut diff or file would mislead the agent. */
export const PROMPT_LIMITS = {
  diffBytes: 256 * 1024,
  flagsBytes: 32 * 1024,
  notesBytes: 32 * 1024,
  builderPointsBytes: 8 * 1024,
  repoFileBytes: 64 * 1024,
  resultBytes: 64 * 1024,
  userBytes: 1024 * 1024,
  references: 20,
} as const;

/** What prompting needs of an agent; the config slice's `Agent` fits as it is. */
export interface PromptAgent {
  readonly id: AgentId;
  readonly cliId: AiCliId;
  /** The role instructions, added after the Tokama rules. */
  readonly role: string;
}

/** Earlier results by step id, then by field: `{{ build.diff }}` is `results.build.diff`. */
export type StepResults = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface RepoFile {
  /** Repo-relative path, with no `..` segment. */
  readonly path: string;
  readonly text: string;
}

export interface RepoContext {
  readonly diff?: string;
  readonly files?: readonly RepoFile[];
}

/** One folder of the call's working folder when an item reads several repos. */
export interface WorkspaceRepo {
  /** The repo's id, which is also the name of its folder. */
  readonly id: RepoId;
  /** `main` is the repo the item belongs to and where the agent starts; `also` is read-only. */
  readonly role: "main" | "also";
  /** The repo keeps its code on this machine: a cloud agent may not read it. */
  readonly localOnly?: boolean;
}

export interface PromptInput {
  readonly workflow: WorkflowRecord;
  readonly stepId: StepId;
  readonly agent: PromptAgent;
  /** Whether the call can run commands: the agent's Shell switch, or a CLI that cannot take the shell away. Absent: it can. */
  readonly shell?: boolean;
  readonly results: StepResults;
  /** What the engineer asked for: the item's text. */
  readonly itemText: string;
  /**
   * The values the engineer gave for the workflow's inputs, by input id. A step gets one only
   * where its instructions say `{{ inputs.<id> }}`, as a data block of its own, under the same
   * data rule as the item text.
   */
  readonly inputs?: Readonly<Record<string, string>>;
  /**
   * The engineer's notes on the item, word for word and numbered, for a step that edits and a
   * reviewer. Sent as its own block after the item text, under the same data rule: a step that
   * gets only an approved summary gets no notes (see `itemTextSent`).
   */
  readonly notes?: string;
  /** For a reviewer: the headline and POINT lines of each reviewed step, as the card shows them, a section for each step. Sent as its own block after the notes, under the same data rule as the item text. */
  readonly builderPoints?: string;
  /** The output of the last failed checks, for a retry. Only its last part is kept. */
  readonly lastCheckOutput?: string;
  /** For a reviewer: the commands of the checks the reviewed tree passed, with their results. Sent where the diff is. */
  readonly checksRun?: string;
  /**
   * For a reviewer: what Tokama measured on the diff (flags, with the flagged added lines). Sent
   * only with the diff, where the diff goes, and as the diff is: the paths are scrubbed, the code is not.
   */
  readonly flags?: string;
  /**
   * What a later step said about this step's work (a reviewer's requested changes), for the next
   * attempt. Its first line is kept; the rest keeps its last part. Refused for a cloud agent when
   * the step that wrote it has results from connections.
   */
  readonly feedback?: { readonly fromStepId: StepId; readonly text: string };
  /**
   * For an attempt that runs because the engineer asked for changes: this step's own reply the
   * engineer read before writing the note. Sent as its own block, before the feedback that holds the note.
   */
  readonly previousReply?: { readonly text: string; /** Set when `text` is the first part of a reply of this many bytes. */ readonly cutFromBytes?: number };
  /**
   * For a new session of a step whose agent asked questions, oldest first: each time what the agent
   * asked (its question, its suggested answers and its reply) and the engineer's answer. Sent as two
   * data blocks for each pair, after the other inputs, also on a step that sends only an approved
   * summary: without the answer the agent could not go on.
   */
  readonly exchanges?: readonly { readonly question: string; readonly answer: string }[];
  readonly repoContext?: RepoContext;
  /**
   * An item that reads several repos: the folders the working folder holds, main repo first. The
   * prompt names them and asks for paths that start with the repo's folder. Absent for an item
   * of one repo, whose prompt is then exactly what it was before.
   */
  readonly workspace?: readonly WorkspaceRepo[];
  /** For a cloud step with `summary-after-approval`: the summary text the engineer approved. Sent as it is. */
  readonly approvedSummary?: string;
  /** Local-only mode: every cloud agent is refused. */
  readonly localOnly?: boolean;
  /** The connections set to Local AI only: a cloud step gets nothing a step with results from one of them wrote. Absent: none. */
  readonly localAiOnlyConnections?: ReadonlySet<string>;
  /** The call's worktree: written as `.` in every input. */
  readonly worktreeRoot?: string;
  /** Written as `~` in every input. Default: the user's home folder. */
  readonly home?: string;
  /** Draws the data-block mark. Default: 16 random bytes in hex. */
  readonly drawMark?: () => string;
}

export type IncludedKind = "item-text" | "input" | "notes" | "builder-points" | "result" | "diff" | "flags" | "repo-file" | "check-output" | "feedback" | "previous-reply" | "approved-summary" | "your-question" | "answer";

export interface IncludedInput {
  readonly kind: IncludedKind;
  /** `build.diff` for a result, the path for a repo file, otherwise the kind. */
  readonly name: string;
  /** UTF-8 size of what was included. */
  readonly bytes: number;
  /** Present when the input was cut: its size before the cut. */
  readonly cutFromBytes?: number;
}

/** What went into the call, for the item store. Plain JSON. */
export interface PromptRecord {
  readonly stepId: StepId;
  readonly agentId: AgentId;
  readonly cloud: boolean;
  readonly data: DataRule;
  readonly mark: string;
  readonly included: readonly IncludedInput[];
  readonly warnings: readonly string[];
  /** The repo folders the call's working folder held, when the item read several repos. */
  readonly workspace?: readonly { readonly repoId: RepoId; readonly role: "main" | "also" }[];
  /**
   * For a cloud agent: the prompt text Tokama sends. What the agent then reads with its tools
   * (files, command output) is not in it.
   */
  readonly sentToCloud?: { readonly system: string; readonly user: string };
}

export interface BuiltPrompt {
  /** Goes to the CLI's system prompt (`--append-system-prompt`). Holds no untrusted content. */
  readonly system: string;
  /** Goes to the CLI as the prompt. */
  readonly user: string;
  readonly record: PromptRecord;
}

export type PromptRefusalCode =
  | "unknown-step"
  | "agent-mismatch"
  | "sees-not-earlier"
  | "local-only"
  | "cloud-data-none"
  | "cloud-connection-input"
  | "missing-summary"
  | "invalid-input"
  | "too-large"
  | "mark";

export interface PromptRefusal {
  readonly code: PromptRefusalCode;
  readonly message: string;
}

/** Whether the agent's model runs off this machine. A new CLI id fails typecheck here. */
export function runsInCloud(cliId: AiCliId): boolean {
  switch (cliId) {
    case "claude-code":
    case "codex-cli":
      return true;
    case "ollama":
      return false;
  }
}

/**
 * Whether a step's prompt carries the item text, and with it the engineer's notes: not a cloud
 * step that gets only an approved summary. The run loop asks it before it adds the notes rule.
 */
export function itemTextSent(cliId: AiCliId, data: DataRule): boolean {
  return !(runsInCloud(cliId) && data === "summary-after-approval");
}

const STEP_FIELD =/^\s*([a-z0-9][a-z0-9-]*)\.([A-Za-z0-9_-]{1,64})\s*$/;
/** Control, format, separator and unassigned characters: not allowed in a block name. */
const NOT_PRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u;

class Refused extends Error {
  constructor(readonly refusal: PromptRefusal) {
    super(refusal.message);
  }
}
const refuse = (code: PromptRefusalCode, message: string): never => {
  throw new Refused({ code, message });
};
const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * `cutAt: "end"`: the end was cut off and the first part is sent; by default the start was cut off and the last part is sent.
 * `note`: a fixed word of Tokama's own for the block's begin line (never untrusted text).
 */
type Block = { kind: IncludedKind; name: string; text: string; cutFromBytes?: number; cutAt?: "end"; note?: string };

export function buildPrompt(input: PromptInput): Result<BuiltPrompt, PromptRefusal> {
  try {
    return ok(build(input));
  } catch (error) {
    if (error instanceof Refused) return err(error.refusal);
    return err({ code: "invalid-input", message: `The prompt inputs are not valid: ${error instanceof Error ? error.message : String(error)}` });
  }
}

function build(input: PromptInput): BuiltPrompt {
  const { workflow, stepId, agent } = input;
  const index = workflow.steps.findIndex((step) => step.id === stepId);
  if (index < 0) refuse("unknown-step", `Workflow ${workflow.ref} has no step ${JSON.stringify(stepId)}.`);
  const step = workflow.steps[index]!;
  const name = `Step ${JSON.stringify(step.id)}`;
  if (agent.id !== step.agentId) refuse("agent-mismatch", `${name} runs on agent ${JSON.stringify(step.agentId)}, not ${JSON.stringify(agent.id)}.`);
  const earlier = new Set(workflow.steps.slice(0, index).map((s) => s.id));
  const notEarlier = step.sees.find((seen) => !earlier.has(seen));
  if (notEarlier !== undefined) refuse("sees-not-earlier", `${name} sees ${JSON.stringify(notEarlier)}, which is not an earlier step of the workflow.`);

  const cloud = runsInCloud(agent.cliId);
  if (cloud && input.localOnly === true) refuse("local-only", `${name} runs on ${JSON.stringify(agent.id)}, a cloud agent, and this run is local only.`);
  const kept = input.workspace?.find((repo) => repo.localOnly === true);
  if (cloud && kept !== undefined) refuse("local-only", `${name} runs on ${JSON.stringify(agent.id)}, a cloud agent, and the code of ${kept.id} stays on this machine.`);
  const workspace = input.workspace === undefined ? undefined : workspaceText(input.workspace);
  const held = cloud ? connectionDerivedSteps(workflow.steps, input.localAiOnlyConnections ?? new Set()) : new Set<StepId>();
  if (cloud) checkCloud(step, input.approvedSummary, held);
  const summaryOnly = !itemTextSent(agent.cliId, step.data);

  const scrub = scrubber(input.worktreeRoot, input.home ?? homedir());
  const text = (value: unknown, what: string): string => {
    if (typeof value !== "string") refuse("invalid-input", `${what} is not text.`);
    return scrub(value as string);
  };
  const capped = (block: Block, max: number): Block => {
    const size = bytesOf(block.text);
    if (size > max) refuse("too-large", `${name}: ${block.name} is ${size} bytes, over the ${max}-byte limit.`);
    return block;
  };

  // The inputs after the instructions, in order. Each becomes one data block.
  const blocks: Block[] = [];
  if (summaryOnly) {
    // Sent exactly as the engineer approved it.
    blocks.push({ kind: "approved-summary", name: "approved summary", text: input.approvedSummary! });
  } else {
    blocks.push({ kind: "item-text", name: "item text", text: text(input.itemText, "The item text") });
    if (input.notes !== undefined) blocks.push(capped({ kind: "notes", name: "your notes", text: scrubTokens(text(input.notes, "The notes")) }, PROMPT_LIMITS.notesBytes));
    if (input.builderPoints !== undefined) blocks.push(capped({ kind: "builder-points", name: "builder's points", text: scrubTokens(text(input.builderPoints, "The builder's points")) }, PROMPT_LIMITS.builderPointsBytes));
    const repo = input.repoContext;
    if (repo?.diff !== undefined) {
      blocks.push(capped({ kind: "diff", name: "diff", text: text(repo.diff, "The diff") }, PROMPT_LIMITS.diffBytes));
      // Only with the diff: the flags name lines of it and files it changes.
      if (input.flags !== undefined) blocks.push(capped({ kind: "flags", name: "flags", text: text(input.flags, "The flags") }, PROMPT_LIMITS.flagsBytes));
    }
    for (const file of repo?.files ?? []) {
      blocks.push(capped({ kind: "repo-file", name: repoPath(file?.path), text: text(file.text, `Repo file ${JSON.stringify(file.path)}`) }, PROMPT_LIMITS.repoFileBytes));
    }
    if (input.previousReply !== undefined) {
      const { text: said, cutFromBytes } = input.previousReply;
      blocks.push(capped({ kind: "previous-reply", name: "your previous reply, the version the engineer read", text: text(said, "The previous reply"), ...(cutFromBytes !== undefined && { cutFromBytes, cutAt: "end" as const }) }, PROMPT_LIMITS.resultBytes));
    }
    if (input.feedback !== undefined) {
      const { fromStepId, text: said } = input.feedback;
      if (held.has(fromStepId)) {
        refuse("cloud-connection-input", `${name} runs on a cloud agent, so it cannot get the feedback of ${JSON.stringify(fromStepId)}, which has results from a connection set to Local AI only.`);
      }
      const whole = text(said, "The feedback");
      const newline = whole.indexOf("\n");
      const [header, rest] = newline === -1 ? [whole, ""] : [whole.slice(0, newline + 1), whole.slice(newline + 1)];
      const cut = tail(rest, Math.max(0, CHECK_OUTPUT_MAX_BYTES - bytesOf(header)));
      const kept = `${header}${cut.text}`;
      blocks.push({ kind: "feedback", name: `feedback from ${fromStepId}`, text: kept, ...(cut.bytes < cut.originalBytes ? { cutFromBytes: bytesOf(whole) } : {}) });
    }
    if (input.lastCheckOutput !== undefined) {
      const cut = tail(scrubTokens(text(input.lastCheckOutput, "The check output")), CHECK_OUTPUT_MAX_BYTES);
      blocks.push({ kind: "check-output", name: "last check output", text: cut.text, ...(cut.bytes < cut.originalBytes ? { cutFromBytes: cut.originalBytes } : {}) });
    }
    if (input.checksRun !== undefined) {
      const cut = tail(scrubTokens(text(input.checksRun, "The checks run")), CHECK_OUTPUT_MAX_BYTES);
      blocks.push({ kind: "check-output", name: "checks run", text: cut.text, ...(cut.bytes < cut.originalBytes ? { cutFromBytes: cut.originalBytes } : {}) });
    }
  }
  // The engineer's answer and the agent's own question go to the agent also on a summary-only step: without them the agent could not go on.
  const exchanges = input.exchanges ?? [];
  exchanges.forEach((pair, at) => {
    // One pair keeps the plain names; several are numbered, so each answer sits next to its question.
    const number = exchanges.length > 1 ? ` ${at + 1}` : "";
    blocks.push(capped({ kind: "your-question", name: `your question${number}`, text: text(pair.question, "The question") }, PROMPT_LIMITS.resultBytes));
    blocks.push(capped({ kind: "answer", name: `the engineer's answer${number}`, text: text(pair.answer, "The answer") }, PROMPT_LIMITS.resultBytes));
  });

  // References resolve against the steps this step sees, and never in summary-only mode, where
  // the approved summary stands in for every earlier result. Each result is rendered once; a
  // repeat points to its block.
  const warnings: string[] = [];
  const visible = new Set<string>(step.sees);
  const occurrences = [...step.instructions.text.matchAll(REFERENCE_PLACEHOLDER)].map((match) => match[1]!);
  if (occurrences.length > PROMPT_LIMITS.references) {
    refuse("too-large", `${name} has ${occurrences.length} references in its instructions, over the limit of ${PROMPT_LIMITS.references}.`);
  }
  const referencedSteps = new Set<string>();
  const byName = new Map<string, Block>();
  const resolved = occurrences.map((raw): Block | undefined => {
    const shown = `{{${raw}}}`.slice(0, 100);
    if (summaryOnly) {
      warnings.push(`${shown} left out: this step sends only the approved summary.`);
      return undefined;
    }
    // `inputs` is not a step id (no step may take it), so this is only ever an input of the workflow.
    const inputId = INPUT_REFERENCE.exec(raw)?.[1];
    if (inputId !== undefined) {
      if (!workflow.inputs.some((declared) => declared.id === inputId)) {
        warnings.push(`${shown} is not an input of this workflow; it was left out.`);
        return undefined;
      }
      const inputName = `inputs.${inputId}`;
      const seen = byName.get(inputName);
      if (seen) return seen;
      const given = input.inputs !== undefined && Object.hasOwn(input.inputs, inputId) ? input.inputs[inputId] : undefined;
      // An input left empty is a block with no content that says so itself, so no typed text can pass for it.
      const block = given === undefined || given === "" ? { kind: "input" as const, name: inputName, text: "", note: "(not given)" } : capped({ kind: "input", name: inputName, text: text(given, `Input ${inputName}`) }, PROMPT_LIMITS.resultBytes);
      byName.set(inputName, block);
      return block;
    }
    const match = STEP_FIELD.exec(raw);
    const [id, field] = match ? [match[1]!, match[2]!] : [undefined, undefined];
    if (id !== undefined) referencedSteps.add(id);
    const fields: unknown = id !== undefined && visible.has(id) && Object.hasOwn(input.results, id) ? input.results[id] : undefined;
    if (fields !== undefined && (typeof fields !== "object" || fields === null)) refuse("invalid-input", `The results of step ${JSON.stringify(id)} are not a set of fields.`);
    if (fields === undefined || field === undefined || !Object.hasOwn(fields as object, field)) {
      warnings.push(`${shown} is not a result this step sees; it was left out.`);
      return undefined;
    }
    const blockName = `${id}.${field}`;
    const known = byName.get(blockName);
    if (known) return known;
    const block = capped({ kind: "result", name: blockName, text: text((fields as Record<string, unknown>)[field], `Result ${blockName}`) }, PROMPT_LIMITS.resultBytes);
    byName.set(blockName, block);
    return block;
  });
  if (!summaryOnly) {
    for (const seen of step.sees) {
      if (!referencedSteps.has(seen)) warnings.push(`${name} sees ${JSON.stringify(seen)} but its instructions do not reference it; its results were not sent.`);
    }
  }

  const untrusted = [...blocks, ...byName.values()].flatMap((block) => [block.name, block.text]);
  const mark = chooseMark(untrusted, input.drawMark ?? randomMark);
  if (!mark.ok) refuse("mark", mark.error);
  const markValue = (mark as { value: string }).value;

  const included: IncludedInput[] = [];
  const render = (block: Block): string => {
    const bytes = bytesOf(block.text);
    included.push({ kind: block.kind, name: block.name, bytes, ...(block.cutFromBytes === undefined ? {} : { cutFromBytes: block.cutFromBytes }) });
    const note = block.note ?? (block.cutFromBytes === undefined ? undefined : `cut to the ${block.cutAt === "end" ? "first" : "last"} ${bytes} of ${block.cutFromBytes} bytes`);
    return fence(block.name, block.text, markValue, note);
  };

  // One replace over the instructions only, with a function replacer: values are inserted as they
  // are (no `$&` patterns), and inserted text is never scanned for references again.
  const rendered = new Set<Block>();
  let next = 0;
  const instructions = step.instructions.text.replace(REFERENCE_PLACEHOLDER, () => {
    const block = resolved[next++];
    if (!block) return "";
    if (rendered.has(block)) return `(data block ${JSON.stringify(block.name)} above)`;
    rendered.add(block);
    return `\n${render(block)}\n`;
  });

  const role = agent.role.trim();
  const rules = tokamaRules(input.shell !== false);
  const system = role === "" ? rules : `${rules}\n\n${role}`;
  const user = [`Data blocks in this message use the mark ${markValue}.`, instructions.trim(), ...(workspace === undefined ? [] : [workspace]), ...blocks.map(render)].join("\n\n") + "\n";
  const userBytes = bytesOf(user);
  if (userBytes > PROMPT_LIMITS.userBytes) refuse("too-large", `${name}: the prompt is ${userBytes} bytes, over the ${PROMPT_LIMITS.userBytes}-byte limit.`);

  const record: PromptRecord = {
    stepId: step.id,
    agentId: agent.id,
    cloud,
    data: step.data,
    mark: markValue,
    included,
    warnings,
    ...(input.workspace === undefined ? {} : { workspace: input.workspace.map((repo) => ({ repoId: repo.id, role: repo.role })) }),
    ...(cloud ? { sentToCloud: { system, user } } : {}),
  };
  return { system, user, record };
}

/**
 * The paragraph that names the repo folders of an item that reads several repos. It holds only
 * repo ids (checked: lower-case words and hyphens) and fixed words, so it is not data and needs no fence.
 */
function workspaceText(repos: readonly WorkspaceRepo[]): string {
  const main = repos.find((repo) => repo.role === "main");
  if (main === undefined || repos.length < 2) return refuse("invalid-input", "The workspace needs a main repo and at least one more.");
  const lines = repos.map((repo) => {
    if (!RepoIdSchema.safeParse(repo.id).success) refuse("invalid-input", "A workspace repo has an id that is not a folder name.");
    return `- ${repo.id}/${repo.role === "main" ? " (the repo this question was asked in; start here)" : ""}`;
  });
  const example = repos.find((repo) => repo.role === "also") ?? main;
  return [
    "Your working folder holds one folder for each of these repos. All of them are read-only: change no file in any of them.",
    ...lines,
    "The answer may be in any of these folders: follow the evidence from one into the others. Only a repo that is not listed counts as outside.",
    `Write every file path in your answer, and in every EVIDENCE line, starting with the repo folder, for example ${example.id}/src/index.ts:42. If you need code from a repo that is not listed, say so.`,
  ].join("\n");
}

/** The data-rule checks for a cloud step; refuses when the step may not run. */
function checkCloud(step: WorkflowStepDef, approvedSummary: string | undefined, held: ReadonlySet<StepId>): void {
  const name = `Step ${JSON.stringify(step.id)}`;
  switch (step.data) {
    case "none":
      return refuse("cloud-data-none", `${name} runs on a cloud agent but its data rule is none, so nothing may be sent to it.`);
    case "summary-after-approval":
      if (typeof approvedSummary !== "string" || approvedSummary.trim() === "") {
        refuse("missing-summary", `${name} sends only an approved summary, and no approved summary was given.`);
      }
      return;
    case "results":
    case "repo-and-diff": {
      // `results` sends the inputs and earlier results with no one reading them first, as the repo rule does.
      const first = step.sees.find((seen) => held.has(seen));
      if (first !== undefined) {
        refuse("cloud-connection-input", `${name} sends the repo and diff to a cloud agent, so it cannot get ${JSON.stringify(first)}, which has results from a connection set to Local AI only.`);
      }
      return;
    }
  }
}

/** A repo file's path as its block name: relative, with no `..` segment, printable. */
function repoPath(path: unknown): string {
  if (typeof path !== "string" || path === "") return refuse("invalid-input", "A repo file has no path.");
  const shown = JSON.stringify(path.slice(0, 200));
  if (NOT_PRINTABLE.test(path)) refuse("invalid-input", `Repo file path ${shown} has characters that are not printable.`);
  if (isAbsolute(path) || /^[\\/]|^[A-Za-z]:/.test(path)) refuse("invalid-input", `Repo file path ${shown} is absolute; it must be relative to the repo.`);
  if (path.split(/[\\/]/).includes("..")) refuse("invalid-input", `Repo file path ${shown} has a '..' segment.`);
  return path;
}

/** The same path scrub the prompt's inputs get, for text that is sent without a prompt (a message to a continued session). */
export function scrubPromptText(text: string, worktreeRoot: string | undefined, home: string = homedir()): string {
  return scrubber(worktreeRoot, home)(text);
}

/** Writes the worktree as `.` and the home folder as `~`; longest first, as the worktree is usually inside home. */
function scrubber(worktreeRoot: string | undefined, home: string): (text: string) => string {
  const replacements: Array<[string, string]> = [...(worktreeRoot === undefined ? [] : [[worktreeRoot, "."] as [string, string]]), [home, "~"]];
  return (text) => scrubPaths(text, { roots: replacements });
}
