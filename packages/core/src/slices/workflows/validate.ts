// Turns the text of one workflow file into a WorkflowRecord, or into a list of problems in plain
// words, each with the line it is on. Problems with the file's shape (unknown fields, wrong words)
// come first, all at once; the rules that need the whole workflow run once the shape is right.
// Every value from the file goes into a message through `quote` or `clean`.
import { isMap, LineCounter, parseDocument, type Document, type Node } from "yaml";
import type { z } from "zod";
import { posixSh, type SyntaxRefusalReason } from "../../kernel/command-policy/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  ConnectionAccessSchema,
  INPUT_REFERENCE,
  MAX_OPTIONS,
  MIN_OPTIONS,
  RESERVED_STEP_IDS,
  REFERENCE_PLACEHOLDER,
  WORKFLOW_SCHEMA_VERSION,
  WorkflowRecordSchema,
  type AgentId,
  type ConnectionId,
  type InputDef,
  type RepoId,
  type StepId,
  type WorkflowId,
  type WorkflowRecord,
  type WorkflowRef,
  type WorkflowStepDef,
} from "../../kernel/schemas/index.js";
import { DURATION, FIELD_WORDS, knownFields, WORKFLOW_FORMAT, WorkflowFileSchema, type StepFile, type WorkflowFile } from "./format.js";
import { clean, quote } from "./quote.js";
import { didYouMean } from "./suggest.js";

export interface WorkflowProblem {
  /** 1-based; 1 for problems with the file as a whole. */
  readonly line: number;
  readonly message: string;
}

/** What the validator needs to know about an agent: whether its model runs in the cloud. */
export interface AgentLocation {
  readonly cloud: boolean;
  /** The switch that keeps this agent from calling an MCP server's tools; absent when it can. A step with connections needs both. */
  readonly noMcp?: "shell" | "mcp";
}

export interface ValidateContext {
  readonly ref: WorkflowRef;
  readonly source: WorkflowRecord["source"];
  /** Every agent set up on this machine, by id. */
  readonly agents: ReadonlyMap<string, AgentLocation>;
  /**
   * Reads an instruction file named by the workflow, relative to the workflow file. The error is
   * a plain-word reason. Absent for built-ins, which keep their instructions inline.
   */
  readonly readInstructions?: (file: string) => Promise<Result<string, string>>;
  /** Told each warning of a workflow that loads: something it says that has no effect. */
  readonly onWarning?: (warning: WorkflowProblem) => void;
}

type Path = readonly PropertyKey[];
type Report = (path: Path, message: string) => void;

/** A one-line value ending in `.md` (any case) with no spaces names a file; anything else is the text itself. */
export const isInstructionFile = (value: string): boolean => /^\S+\.md$/i.test(value);
const INSTRUCTION_FILE_CHARS = /^[A-Za-z0-9._/-]+$/;
const MAX_INSTRUCTION_FILE_CHARS = 200;
/** `{{ build.diff }}`: a reference to an earlier step's result, by step id. */
const STEP_REFERENCE = /\{\{\s*([a-z0-9][a-z0-9-]*)\.[^}]*\}\}/g;
const DEFAULT_RETRY_ATTEMPTS = 3;

export async function validateWorkflow(text: string, ctx: ValidateContext): Promise<Result<WorkflowRecord, WorkflowProblem[]>> {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true });
  const lineAt = (offset: number) => lines.linePos(offset).line;

  if (doc.errors.length > 0) return err(doc.errors.map((error) => yamlProblem(error.code, error.message, error.pos[0], text, lineAt)));
  if (!isMap(doc.contents)) {
    return err([{ line: 1, message: "A workflow is a set of fields such as name:, steps: and finish:; this file has none." }]);
  }
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch (error) {
    return err([{ line: 1, message: `The file cannot be read as a workflow: ${clean((error as Error).message)}.` }]);
  }

  const lineOf = (path: Path, key?: string) => findLine(doc, path, key, lineAt);
  // A newer file would also show a pile of unknown-field problems; the one that matters is its version.
  const format = (data as { format?: unknown } | null)?.format;
  if (typeof format === "number" && Number.isSafeInteger(format) && format > WORKFLOW_FORMAT) {
    return err([{ line: lineOf(["format"]), message: `This workflow needs a newer Tokama (format ${format}). Update Tokama to use it.` }]);
  }
  const parsed = WorkflowFileSchema.safeParse(data);
  if (!parsed.success) {
    // A value of the wrong kind also fails the size checks of the right kind; report only the kind.
    const wrongKind = new Set(parsed.error.issues.filter((issue) => issue.code === "invalid_type").map((issue) => issue.path.join(".")));
    const issues = parsed.error.issues.filter((issue) => issue.code === "invalid_type" || !wrongKind.has(issue.path.join(".")));
    return err(issues.flatMap((issue) => issueProblems(issue, [], data, lineOf)));
  }

  const problems: WorkflowProblem[] = [];
  const report: Report = (path, message) => problems.push({ line: lineOf(path), message });
  const warnings: WorkflowProblem[] = [];
  const warn: Report = (path, message) => warnings.push({ line: lineOf(path), message });
  // `toJS` puts keys that look like whole numbers first; the inputs keep the order of the file.
  const inputsNode = doc.get("inputs", true);
  const inputOrder = isMap(inputsNode) ? inputsNode.items.map((pair) => String((pair.key as { value?: unknown } | null)?.value)) : [];
  const record = await buildRecord(parsed.data, inputOrder, ctx, report, warn);
  problems.sort((a, b) => a.line - b.line);
  if (problems.length > 0) return err(problems);
  // The file schema's limits match the record's, so this only fails on a bug here; it keeps a
  // record that items could not store from ever being returned.
  const checked = WorkflowRecordSchema.safeParse(record);
  if (!checked.success) return err([{ line: 1, message: `The workflow cannot be stored: ${clean(checked.error.issues[0]?.message ?? "invalid")}.` }]);
  warnings.sort((a, b) => a.line - b.line);
  for (const warning of warnings) ctx.onWarning?.(warning);
  return ok(record);
}

// ---- YAML and shape problems

function yamlProblem(code: string, message: string, offset: number, text: string, lineAt: (offset: number) => number): WorkflowProblem {
  const line = lineAt(offset);
  const source = text.split("\n")[line - 1] ?? "";
  const inlineBack = /^\s*(?:-\s+)?([a-z_]+):\s*back:\s*(\S+)/.exec(source);
  if (code === "BLOCK_AS_IMPLICIT_KEY" && inlineBack) {
    const [, field = "", target = ""] = inlineBack;
    const map = quote(`${field}: { back: ${target} }`);
    return { line, message: `Write ${map}, or put ${quote(`back: ${target}`)} on its own line under ${quote(`${field}:`)}.` };
  }
  if (code === "DUPLICATE_KEY") return { line, message: "This field appears twice; keep one." };
  if (code === "MULTIPLE_DOCS") return { line, message: "A workflow file holds one workflow; remove the second document (after ---)." };
  const first = (message.split("\n")[0] ?? message).replace(/ at line \d+, column \d+:?$/, "");
  return { line, message: `The file is not valid YAML: ${clean(first)}.` };
}

// zod issue shapes, reduced to the fields used here.
type Issue = z.core.$ZodIssue;

function issueProblems(issue: Issue, prefix: Path, data: unknown, lineOf: (path: Path, key?: string) => number): WorkflowProblem[] {
  const path = [...prefix, ...issue.path];
  const value = valueAt(data, path);
  const subject = subjectOf(path, data);
  const field = fieldOf(path);
  const name = quote(field);

  if (value === undefined && (issue.code === "invalid_type" || issue.code === "invalid_value")) {
    if (path.length === 1 && field === "format") return [{ line: 1, message: '"format" is missing: add format: 1 at the top of the file.' }];
    return [{ line: lineOf(path.slice(0, -1)), message: prefixed(subject, `${name} is missing.`) }];
  }

  switch (issue.code) {
    case "unrecognized_keys": {
      const known = knownFields(path);
      return issue.keys.map((key) => ({
        line: lineOf(path, key),
        message:
          key === "commands" && path.at(-1) === "uses"
            ? `${capitalize(ownerOf(path, subject))} lists commands, which Tokama does not read, so they would never reach an agent. Remove it; whether an agent may run commands is set in its agent file (\`shell:\`).`
            : `${capitalize(ownerOf(path, subject))} has an unknown field ${quote(key)}.${didYouMean(key, known)}`,
      }));
    }
    case "invalid_union": {
      // A step's connection takes a word or a list of tools; the field is a connection id, which must not pick up the word list of a field of the same name.
      if (path.at(-2) === "connections") {
        return [{ line: lineOf(path), message: prefixed(subject, `connection ${name} ${wordsMessage("", value, [...ConnectionAccessSchema.options, "{ tools: [...] }"])}`) }];
      }
      // When the value is of the kind one branch takes (a map for back:), report that branch's
      // own problems; otherwise list the forms the field takes.
      const fits = issue.errors.find(
        (errors) => !errors.some((e) => e.path.length === 0 && (e.code === "invalid_type" || e.code === "invalid_value")),
      );
      if (fits) return fits.flatMap((inner) => issueProblems(inner, path, data, lineOf));
      return [{ line: lineOf(path), message: prefixed(subject, `${name} ${wordsMessage(field, value)}`) }];
    }
    case "invalid_value": {
      // Here the field is a connection id, which must not pick up the word list of a field of the same name.
      if (path.at(-2) === "connections") {
        return [{ line: lineOf(path), message: prefixed(subject, `connection ${name} ${wordsMessage("", value, ConnectionAccessSchema.options)}`) }];
      }
      if (field === "finish" && value === "update-tickets") {
        return [{ line: lineOf(path), message: `${name} no longer takes update-tickets; it is now called outside-changes.` }];
      }
      return [{ line: lineOf(path), message: prefixed(subject, `${name} ${wordsMessage(field, value, issue.values.map(String))}`) }];
    }
    case "invalid_type":
      return [{ line: lineOf(path), message: prefixed(subject, `${name} must be ${kindName(issue.expected)}.`) }];
    case "invalid_key": {
      const reason = issue.issues[0]?.message ?? "is not valid";
      return [{ line: lineOf(path), message: prefixed(subject, `${name} is not a valid id: it ${reason}.`) }];
    }
    case "too_small":
    case "too_big":
      return [{ line: lineOf(path), message: prefixed(subject, `${name} ${sizeMessage(issue)}.`) }];
    case "invalid_format":
    case "custom":
      return [{ line: lineOf(path), message: prefixed(subject, `${name} ${issue.message}.`) }];
    default:
      return [{ line: lineOf(path), message: prefixed(subject, `${name} is not valid.`) }];
  }
}

function wordsMessage(field: string, value: unknown, values?: readonly string[]): string {
  const words = FIELD_WORDS[field] ?? values ?? [];
  const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : (words[0] ?? "");
  // Only real words are suggested, not placeholders such as "back: <step id>".
  const hint = typeof value === "string" ? didYouMean(value, words.filter((word) => !/[<\s]/.test(word))) : "";
  return `must be ${list}.${hint}`;
}

function sizeMessage(issue: Extract<Issue, { code: "too_small" | "too_big" }>): string {
  const small = issue.code === "too_small";
  const limit = Number(small ? (issue as { minimum: number | bigint }).minimum : (issue as { maximum: number | bigint }).maximum);
  if (issue.origin === "array") return small ? `needs at least ${limit} ${limit === 1 ? "entry" : "entries"}` : `has more than ${limit} entries`;
  if (issue.origin === "string") return small ? "must not be empty" : `is longer than ${limit} characters`;
  return small ? `must be at least ${limit}` : `must be at most ${limit}`;
}

function kindName(expected: string): string {
  const names: Record<string, string> = {
    string: "text",
    array: "a list, such as [a, b]",
    object: "a set of fields",
    record: "a set of fields",
    int: "a whole number",
    // Every number in the format is a whole number (max_attempts).
    number: "a whole number",
    boolean: "true or false",
  };
  return names[expected] ?? "of another kind";
}

const REFUSAL_WORDS: Record<SyntaxRefusalReason, string> = {
  substitution: "command substitution ($(...) or backticks)",
  "ansi-c-quote": "$'...' quoting",
  redirect: "a redirect (>, <)",
  background: "a background &",
  subshell: "a subshell ( ... )",
  newline: "a line break",
  "unbalanced-quote": "an unclosed quote",
};

/** Why a check or setup command is not one simple command, parsed as the command policy parses it. */
function commandProblem(command: string): string | undefined {
  const split = posixSh.split(command);
  if (!split.ok) return `cannot use ${REFUSAL_WORDS[split.error.reason]}`;
  if (split.value.length !== 1) return "must be one command, with no &&, ||, ; or |";
  if (split.value[0]!.words.length === 0) return "has no command words";
  return undefined;
}

// ---- Rules that need the whole file and the agents

async function buildRecord(file: WorkflowFile, inputOrder: readonly string[], ctx: ValidateContext, report: Report, warn: Report): Promise<WorkflowRecord> {
  const stepIds = file.steps.map((step) => step.id);
  const indexOf = new Map<string, number>();
  file.steps.forEach((step, i) => {
    if (RESERVED_STEP_IDS.includes(step.id)) report(["steps", i, "id"], `${quote(step.id)} is a reserved name; pick another step id.`);
    if (indexOf.has(step.id)) report(["steps", i, "id"], `Two steps have the id ${quote(step.id)}; step ids must be different.`);
    else indexOf.set(step.id, i);
  });

  const needs = file.start?.needs ?? ["text"];
  const picksRepos = needs.includes("repo") || needs.includes("repos");
  if (needs.includes("repo") && needs.includes("repos")) report(["start", "needs"], `"needs" has both repo and repos; use repo for exactly one, repos for one or more.`);
  if (new Set(needs).size !== needs.length) report(["start", "needs"], `"needs" lists the same thing twice.`);
  const repos = file.uses?.repos;
  // No `uses.repos` means the workflow uses no repo at all, and then Start has none to pick.
  if (repos === undefined && picksRepos) {
    report(["start", "needs"], `"needs" asks for a repo, but the workflow has no uses.repos, so it uses no repo. Add uses.repos: read or edit, or take repo out of start.needs.`);
  }
  // A repo's own workflow runs only in that repo, so one that uses no repo could never start.
  if (repos === undefined && ctx.source.kind === "repo") {
    report(["uses"], `A repo's workflow runs in its repo, but this one has no uses.repos. Add uses.repos: read, or move the file to your personal workflows folder.`);
  }
  // A repo to edit is always picked at Start; only a read-only workflow may take zero or more repos.
  if (repos === "edit" && !picksRepos) {
    report(["uses", "repos"], `"repos: edit" gives access to the repos picked at Start, but start.needs asks for no repo. Add repo to start.needs, or name the repos.`);
  }
  const picked = picksRepos ? (typeof repos === "string" ? repos : "read") : repos === "read" ? "read" : undefined;
  const named = typeof repos === "object" ? Object.entries(repos).map(([repoId, access]) => ({ repoId: repoId as RepoId, access })) : [];
  const usesNoRepo = repos === undefined;
  /** Whether an item of this workflow may have no repo: it uses none, or its repos are optional to read. */
  const mayHaveNoRepo = !picksRepos && (repos === undefined || repos === "read");
  if (new Set(file.finish).size !== file.finish.length) report(["finish"], `"finish" lists the same thing twice.`);
  const changesRepo = file.finish.filter((finish) => finish === "commit" || finish === "pull-request");
  if (changesRepo.length > 0 && usesNoRepo) {
    report(["finish"], `"finish: ${changesRepo.join(", ")}" commits to a repo, but this workflow uses no repo. A workflow with no repo finishes with findings, document or outside-changes.`);
  } else if (changesRepo.length > 0 && picked !== "edit" && !named.some((repo) => repo.access === "edit")) {
    report(["finish"], `"finish: ${changesRepo.join(", ")}" needs a repo with edit access, but uses.repos gives none.`);
  }

  if (file.setup !== undefined) {
    const problem = commandProblem(file.setup);
    if (problem) report(["setup"], `The setup command ${problem}.`);
    else if (usesNoRepo) report(["setup"], `"setup" runs in a repo's worktree, but this workflow uses no repo, so it would never run.`);
  }

  let budget: WorkflowRecord["budget"];
  if (file.budget) {
    const [, hours, minutes] = DURATION.exec(file.budget.time) ?? [];
    const total = Number(hours ?? 0) * 60 + Number(minutes ?? 0);
    if (total < 1 || total > 1440) report(["budget", "time"], `"time" must be between 1m and 24h, for example 90m or 2h.`);
    budget = { timeMinutes: total };
  }

  // The engine never reads `if_failed` of a reviewer step, so it sends no work back.
  const backTargets = new Set(
    file.steps.flatMap((step) =>
      [step.done_when === "reviewer approves" ? undefined : step.if_failed, step.if_changes_requested].flatMap((rule) => (typeof rule === "object" ? [rule.back] : [])),
    ),
  );
  const inputs = buildInputs(file, inputOrder, report);
  const scope: StepScope = {
    file,
    ctx,
    stepIds,
    inputIds: inputs.map((input) => input.id),
    indexOf,
    backTargets,
    workflowConnections: new Map(Object.entries(file.uses?.connections ?? {})),
    usesNoRepo,
    mayHaveNoRepo,
    mayHaveRepo: picked !== undefined || named.length > 0,
    report,
    warn,
  };
  const steps: WorkflowStepDef[] = [];
  for (const [i, step] of file.steps.entries()) steps.push(await buildStep(step, i, scope));
  checkCloudData(file, steps, scope);
  checkReferences(steps, scope);

  const record: WorkflowRecord = {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    ref: ctx.ref,
    id: ctx.ref.split("/")[1] as WorkflowId,
    source: ctx.source,
    name: file.name,
    uses: {
      repos: { ...(picked ? { picked } : {}), named },
      connections: [...scope.workflowConnections].map(([connectionId, access]) => ({ connectionId: connectionId as ConnectionId, access })),
    },
    start: { needs, askBeforeCloud: file.start?.ask_before_cloud ?? false, notify: file.start?.notify ?? false },
    inputs,
    steps,
    finish: file.finish,
  };
  if (file.icon !== undefined) record.icon = file.icon;
  if (file.color !== undefined) record.color = file.color;
  if (file.setup !== undefined) record.setup = file.setup;
  if (budget !== undefined) record.budget = budget;
  return record;
}

/** The workflow's inputs in file order, with the rules between a type and its options. */
function buildInputs(file: WorkflowFile, order: readonly string[], report: Report): InputDef[] {
  const declared = new Map(Object.entries(file.inputs ?? {}));
  // Any key the YAML read gave a different text than `toJS` did still counts, after the others.
  const ids = [...order.filter((id) => declared.has(id)), ...[...declared.keys()].filter((id) => !order.includes(id))];
  return ids.map((id) => {
    const input = declared.get(id)!;
    const at = (...rest: PropertyKey[]): Path => ["inputs", id, ...rest];
    const name = `Input ${quote(id)}`;
    const { options } = input;
    if (input.type === "choice") {
      if (options === undefined || options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
        report(at(options === undefined ? "type" : "options"), `${name} is a choice, so it needs ${MIN_OPTIONS} to ${MAX_OPTIONS} options: add options: [prod, staging].`);
      } else if (new Set(options).size !== options.length) {
        report(at("options"), `${name} lists the same option twice.`);
      }
    } else if (options !== undefined) {
      report(at("options"), `${name} has options, but it is ${input.type === "text" ? "a text" : "a line"} input; options belong to type: choice.`);
    }
    return { id: id as InputDef["id"], label: input.label, type: input.type, ...(input.type === "choice" && options !== undefined && { options }), required: input.required ?? false };
  });
}

interface StepScope {
  readonly file: WorkflowFile;
  readonly ctx: ValidateContext;
  readonly stepIds: readonly string[];
  readonly inputIds: readonly string[];
  readonly indexOf: ReadonlyMap<string, number>;
  readonly backTargets: ReadonlySet<string>;
  readonly workflowConnections: ReadonlyMap<string, string>;
  /** The workflow has no `uses.repos`: it uses no repo at all. */
  readonly usesNoRepo: boolean;
  /** An item of the workflow may start with no repo: it uses none, or its repos are optional to read. */
  readonly mayHaveNoRepo: boolean;
  /** An item of the workflow may get a repo, so an agent may read repo content. */
  readonly mayHaveRepo: boolean;
  readonly report: Report;
  readonly warn: Report;
}

const isCloud = (scope: StepScope, step: StepFile) => scope.ctx.agents.get(step.agent)?.cloud ?? false;
/** A cloud step that sends the repo and diff, or only results: what it sees leaves the machine with no one reading it first. */
const sendsRepo = (scope: StepScope, step: StepFile) => isCloud(scope, step) && (step.data === "repo-and-diff" || step.data === "results");

async function buildStep(step: StepFile, i: number, scope: StepScope): Promise<WorkflowStepDef> {
  const { ctx, stepIds, indexOf, workflowConnections, report } = scope;
  const at = (...rest: PropertyKey[]): Path => ["steps", i, ...rest];
  const name = `Step ${quote(step.id)}`;

  const agent = ctx.agents.get(step.agent);
  if (agent === undefined) {
    const known = [...ctx.agents.keys()];
    const list = known.length > 0 && known.length <= 8 ? ` Agents set up: ${known.map(clean).join(", ")}.` : "";
    report(at("agent"), `${name} uses agent ${quote(step.agent)}, which is not set up.${didYouMean(step.agent, known) || list}`);
  }
  const cloud = isCloud(scope, step);

  // A back target must be a step of this workflow, and this step or an earlier one: a loop
  // only ever goes back, and the engine caps how often a step sends the work back.
  const checkBack = (field: string, target: string) => {
    const index = indexOf.get(target);
    const goes = `${name}: "${field}" goes back to ${quote(target)}`;
    if (index === undefined) report(at(field, "back"), `${goes}, which is not a step in this workflow.${didYouMean(target, stepIds)}`);
    else if (index > i) report(at(field, "back"), `${goes}, which comes later; back can only go to this step or an earlier one.`);
  };
  if (typeof step.if_failed === "object") checkBack("if_failed", step.if_failed.back);
  if (typeof step.if_changes_requested === "object") checkBack("if_changes_requested", step.if_changes_requested.back);

  const doneWhen = step.done_when ?? "agent finishes";
  if (step.if_changes_requested !== undefined && doneWhen !== "reviewer approves") {
    report(at("if_changes_requested"), `${name}: "if_changes_requested" applies only with done_when: reviewer approves.`);
  }
  if (doneWhen === "reviewer approves") {
    if (scope.mayHaveNoRepo) report(at("done_when"), `${name} waits for a reviewer, who judges a change in a repo, but this workflow can run with no repo. Use done_when: you approve.`);
    checkReviewer(step, i, scope, name);
  }
  if (doneWhen === "reviewer approves" && step.if_failed !== undefined) {
    scope.warn(at("if_failed"), `${name}: "if_failed" has no effect on a reviewer step; use "if_changes_requested".`);
  }

  // An item with no repo has no repo checks to run: not a list of commands either, since they would run in no repo.
  const noRepoChecks = scope.mayHaveNoRepo && (doneWhen === "checks pass" || step.checks === "from-repo");
  if (noRepoChecks) {
    const field = doneWhen === "checks pass" ? "done_when" : "checks";
    report(at(field), `${name} waits for ${doneWhen === "checks pass" ? "checks to pass" : "the repo's checks"}, but this workflow can run with no repo, and there is no repo to run checks in. Use done_when: you approve or agent finishes, and take out the checks.`);
  }
  const checks = noRepoChecks ? undefined : buildChecks(step, doneWhen, name, at, report, i === scope.file.steps.length - 1 && scope.file.finish.includes("commit"));

  if (step.data === "repo-and-diff" && scope.usesNoRepo) {
    report(at("data"), `${name} has data: repo-and-diff, but this workflow uses no repo, so there is no repo or diff to send. Use data: results.`);
  } else if (step.data === "results" && scope.mayHaveRepo) {
    report(at("data"), `${name} has data: results, which sends no repo content, but this workflow may get a repo. Use data: repo-and-diff, or take uses.repos out of the workflow.`);
  }
  const rules = scope.usesNoRepo ? "summary-after-approval or data: results" : "summary-after-approval or data: repo-and-diff";
  if (cloud && step.data === undefined) {
    report(at("agent"), `${name} runs on ${quote(step.agent)}, a cloud agent, so it must say what may leave this machine: add data: ${rules}.`);
  } else if (cloud && step.data === "none") {
    report(at("data"), `${name} has data: none, but ${quote(step.agent)} is a cloud agent and would get nothing. Use ${scope.usesNoRepo ? "summary-after-approval or results" : "summary-after-approval or repo-and-diff"}, or a local agent.`);
  }

  const stepConnections = Object.entries(step.uses?.connections ?? {});
  if (stepConnections.length > 0 && agent?.noMcp !== undefined) {
    report(
      at("uses", "connections"),
      `${name} uses connections, but agent ${quote(step.agent)} ${agent.noMcp === "shell" ? "has its shell off" : "has its MCP switch off"}, and an agent can call a connection's tools only with a shell and MCP on. Turn ${agent.noMcp === "shell" ? "the shell (shell: true)" : "the MCP switch (mcp: true)"} on in the agent's file.`,
    );
  }
  for (const [connectionId, use] of stepConnections) {
    if (use === "write") {
      report(at("uses", "connections", connectionId), `${name} asks for write access to connection ${quote(connectionId)}. An agent never calls a write tool. Use a run: step for the change.`);
    }
  }
  for (const [connectionId] of stepConnections) {
    if (!workflowConnections.has(connectionId)) {
      report(
        at("uses", "connections", connectionId),
        `${name} uses connection ${quote(connectionId)}, which the workflow does not list in uses.connections.${didYouMean(connectionId, workflowConnections.keys())}`,
      );
    }
  }
  for (const [j, seen] of (step.sees ?? []).entries()) {
    const index = indexOf.get(seen);
    if (index === undefined) report(at("sees", j), `${name} sees ${quote(seen)}, which is not a step in this workflow.${didYouMean(seen, stepIds)}`);
    else if (index >= i) report(at("sees", j), `${name} sees ${quote(seen)}, but a step can only see the results of earlier steps.`);
  }

  const ifFailed: WorkflowStepDef["ifFailed"] =
    typeof step.if_failed === "object" ? { action: "back", stepId: step.if_failed.back } : { action: step.if_failed ?? "ask" };
  // A step that is retried, sent back to, or that you approve (Request changes runs it again) must
  // be able to run more than once.
  const loops = (ifFailed.action === "retry" && doneWhen !== "reviewer approves") || scope.backTargets.has(step.id) || doneWhen === "you approve";
  const def: WorkflowStepDef = {
    id: step.id,
    name: step.name,
    agentId: step.agent as AgentId,
    instructions: await instructions(step.instructions, name, at("instructions"), ctx, report),
    doneWhen,
    ifFailed,
    maxAttempts: step.max_attempts ?? (loops ? DEFAULT_RETRY_ATTEMPTS : 1),
    data: step.data ?? "none",
    // Cloud steps see only what they declare; local steps see every earlier step by default.
    sees: step.sees ?? (cloud ? [] : (stepIds.slice(0, i) as StepId[])),
    connections: stepConnections.map(([connectionId, use]) => ({
      connectionId: connectionId as ConnectionId,
      access: typeof use === "string" ? use : "read",
      ...(typeof use === "object" && { tools: use.tools }),
    })),
  };
  if (checks !== undefined) def.checks = checks;
  if (doneWhen === "reviewer approves") {
    def.ifChangesRequested =
      typeof step.if_changes_requested === "object" ? { action: "back", stepId: step.if_changes_requested.back } : { action: "ask" };
  }
  if (step.icon !== undefined) def.icon = step.icon;
  if (step.color !== undefined) def.color = step.color;
  return def;
}

/**
 * A reviewer must be independent of the work it reviews: its agent may run none of the steps in
 * its range. The range starts at the `if_changes_requested` back target, or else after the
 * previous reviewer (or at the first step), and ends just before the reviewer.
 */
function checkReviewer(step: StepFile, i: number, scope: StepScope, name: string): void {
  const { file, indexOf, report } = scope;
  const target = typeof step.if_changes_requested === "object" ? indexOf.get(step.if_changes_requested.back) : undefined;
  let start = 0;
  if (target !== undefined && target < i) start = target;
  else {
    for (let j = i - 1; j >= 0; j--) {
      if ((file.steps[j]!.done_when ?? "agent finishes") === "reviewer approves") {
        start = j + 1;
        break;
      }
    }
  }
  const range = file.steps.slice(start, i);
  if (range.length === 0) {
    report(["steps", i, "done_when"], `${name} waits for a reviewer, but there is no earlier step for it to review.`);
    return;
  }
  const own = range.find((reviewed) => reviewed.agent === step.agent);
  if (own) report(["steps", i, "agent"], `${name} reviews step ${quote(own.id)}, so it needs a different agent; both use ${quote(step.agent)}.`);
}

/**
 * A step that waits for checks must list them. The step that ends a workflow that commits and
 * waits for you to approve may list them too; it runs the repo's checks when it lists none.
 */
function buildChecks(step: StepFile, doneWhen: string, name: string, at: (...rest: PropertyKey[]) => Path, report: Report, commits: boolean): WorkflowStepDef["checks"] {
  const listed = step.checks === "from-repo" || (step.checks !== undefined && step.checks.length > 0);
  const asksAfterChecks = doneWhen === "you approve" && commits;
  if (doneWhen !== "checks pass" && !asksAfterChecks) {
    if (listed) report(at("checks"), `${name} lists checks, but checks run only with done_when: checks pass, or done_when: you approve on the last step of a workflow that commits.`);
    return undefined;
  }
  if (step.checks === "from-repo") return { from: "repo" };
  if (step.checks === undefined || step.checks.length === 0) {
    if (!asksAfterChecks) report(at("done_when"), `${name} waits for checks to pass but lists none: add checks: from-repo or a list of commands.`);
    return undefined;
  }
  for (const [j, command] of step.checks.entries()) {
    const problem = commandProblem(command);
    if (problem) report(at("checks", j), `${name}: the check ${quote(command)} ${problem}.`);
  }
  return { commands: step.checks };
}

/**
 * Every `{{ step.x }}` the instructions of a cloud step with data: repo-and-diff or results use
 * must be in its `sees`: it sends what it sees with no one reading it first. Summary steps are
 * exempt: the engineer reads the summary before it is sent.
 */
function checkCloudData(file: WorkflowFile, steps: readonly WorkflowStepDef[], scope: StepScope): void {
  for (const [i, step] of steps.entries()) {
    if (!sendsRepo(scope, file.steps[i]!)) continue;
    const name = `Step ${quote(step.id)}`;
    const referenced = new Set([...step.instructions.text.matchAll(STEP_REFERENCE)].map((match) => match[1]!));
    for (const id of referenced) {
      if (scope.indexOf.has(id) && !step.sees.includes(id as StepId)) {
        scope.report(["steps", i, "instructions"], `${name} uses {{ ${clean(id)}... }} in its instructions, but does not list ${quote(id)} in sees.`);
      }
    }
  }
}

/**
 * Every `{{ root.field }}` in a step's instructions must start with the id of a step of this
 * workflow, or be `{{ inputs.<id> }}` with the id of one of its inputs (any step may use any
 * input). A reference with no `root.` shape is left to the prompt builder's own warning.
 */
function checkReferences(steps: readonly WorkflowStepDef[], scope: StepScope): void {
  for (const [i, step] of steps.entries()) {
    const roots = new Set<string>();
    const badInputs = new Set<string>();
    for (const match of step.instructions.text.matchAll(REFERENCE_PLACEHOLDER)) {
      const root = /^\s*([^\s.{}]+)\./.exec(match[1]!)?.[1];
      if (root === "inputs") {
        const id = INPUT_REFERENCE.exec(match[1]!)?.[1];
        if (id === undefined || !scope.inputIds.includes(id)) badInputs.add(match[1]!.trim());
      } else if (root !== undefined && !scope.indexOf.has(root)) roots.add(root);
    }
    for (const reference of badInputs) {
      const id = INPUT_REFERENCE.exec(reference)?.[1];
      const list = scope.inputIds.length === 0 ? "This workflow has no inputs: declare them in inputs:." : `Its inputs are ${scope.inputIds.map(clean).join(", ")}.`;
      const how = id === undefined ? "An input is written {{ inputs.<id> }}, with the id of one of the workflow's inputs." : `The workflow has no input ${quote(id)}.${didYouMean(id, scope.inputIds)}`;
      scope.report(["steps", i, "instructions"], `Step ${quote(step.id)} uses {{ ${clean(reference)} }} in its instructions. ${how} ${list}`);
    }
    for (const root of roots) {
      scope.report(
        ["steps", i, "instructions"],
        `Step ${quote(step.id)} uses {{ ${clean(root)}... }} in its instructions, but ${quote(root)} is not a step in this workflow. Only {{ <step id>.<field> }} references are allowed.${didYouMean(root, scope.stepIds)}`,
      );
    }
  }
}

async function instructions(value: string, name: string, path: Path, ctx: ValidateContext, report: Report): Promise<WorkflowStepDef["instructions"]> {
  if (!isInstructionFile(value)) {
    if (/^\S+$/.test(value) && (value.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(value))) {
      report(path, `${name}: ${quote(value)} looks like a file name, but instruction files must end in .md. Inline instructions are a sentence.`);
    }
    return { text: value };
  }
  const file = { file: value, text: value };
  if (!INSTRUCTION_FILE_CHARS.test(value)) {
    report(path, `${name}: the instructions file name ${quote(value)} may use only letters, digits, ".", "_", "/" and "-".`);
    return file;
  }
  if (value.length > MAX_INSTRUCTION_FILE_CHARS) {
    report(path, `${name}: the instructions file name ${quote(value)} is longer than ${MAX_INSTRUCTION_FILE_CHARS} characters.`);
    return file;
  }
  if (value.startsWith("/") || value.split("/").includes("..")) {
    report(path, `${name}: the instructions file ${quote(value)} must be a path inside the workflows folder, without "..".`);
    return file;
  }
  if (ctx.readInstructions === undefined) {
    report(path, `${name}: built-in workflows keep their instructions inline, not in ${quote(value)}.`);
    return file;
  }
  const read = await ctx.readInstructions(value);
  if (!read.ok) {
    report(path, `${name}: the instructions file ${quote(value)} ${read.error}.`);
    return file;
  }
  if (read.value.trim() === "") report(path, `${name}: the instructions file ${quote(value)} is empty.`);
  return { file: value, text: read.value };
}

// ---- Paths and lines

function findLine(doc: Document, path: Path, key: string | undefined, lineAt: (offset: number) => number): number {
  for (let length = path.length; length >= 0; length--) {
    const node = (length === 0 ? doc.contents : doc.getIn(path.slice(0, length), true)) as Node | null | undefined;
    if (node?.range == null) continue;
    if (key !== undefined && length === path.length && isMap(node)) {
      const pair = node.items.find((item) => (item.key as { value?: unknown } | null)?.value === key);
      const keyNode = pair?.key as Node | undefined;
      if (keyNode?.range) return lineAt(keyNode.range[0]);
    }
    // A missing field is reported on its parent's line; for a map that is its first field.
    return lineAt(node.range[0]);
  }
  return 1;
}

function valueAt(data: unknown, path: Path): unknown {
  let current = data;
  for (const segment of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** `step "fix"` for a path inside a step, `input "ticket"` for a path inside an input, else undefined. */
function subjectOf(path: Path, data: unknown): string | undefined {
  if (path[0] === "inputs" && path.length >= 3 && typeof path[1] === "string") return `input ${quote(path[1])}`;
  if (path[0] !== "steps" || typeof path[1] !== "number") return undefined;
  const id = valueAt(data, ["steps", path[1], "id"]);
  return typeof id === "string" && id !== "" ? `step ${quote(id)}` : `step ${path[1] + 1}`;
}

/** The field a problem is about: the last name in the path; for a list entry, the list's name. */
function fieldOf(path: Path): string {
  const last = path.at(-1);
  if (typeof last === "number") return String(path.at(-2) ?? "");
  return last === undefined ? "workflow" : String(last);
}

/** Whose field an unknown field is: the workflow, a step, or a named field such as "uses". */
function ownerOf(path: Path, subject: string | undefined): string {
  if (path.length === 0) return "the workflow";
  if (subject === undefined) return quote(fieldOf(path));
  return path.length === 2 ? subject : `${subject}: ${quote(fieldOf(path))}`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const prefixed = (subject: string | undefined, message: string) => (subject ? `${capitalize(subject)}: ${message}` : capitalize(message));
