// Runs a helper: one guarded agent call with no way to act (no edits, shell or web). Tokama collects the helper's
// inputs itself, so what the prompt holds is exactly what leaves the machine; the agent only
// thinks and answers with one JSON object.
//
// The call runs in a folder of Tokama's own, `scratchDir`, that must hold nothing, with read-only
// limits, and `plain`, so the person's own instruction files, hooks and skills cannot change the one
// answer it must give. Claude Code gets file reads only (Read, Glob, Grep), no shell and no web; Codex CLI, which always has a shell, runs in
// its read-only sandbox with the network off.
//
// The AI tool and model are picked automatically (`chooseHelperTarget`), and one switch turns every
// helper off. `prepare` makes every refusal, before a run exists; `run` then gathers, asks and reads
// the answer. A bad answer gets one more try with a note of what was wrong; both tries are recorded.
import { lstat, chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../../kernel/clock/index.js";
import { hasCode } from "../../kernel/errno/index.js";
import { READ_ONLY, type AgentRuntime } from "../../kernel/ports/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  type AgentCallUsage,
  type AgentCallEvent,
  type AiCliId,
  CallIdSchema,
  type CommandErrorCode,
  type HelperAgent,
  type HelperId,
  type HelperInput,
  type HelperResult,
  type HelperRunPhase,
  type HelperRunRequest,
  type HelpersResult,
  AgentIdSchema,
  newId,
  StepIdSchema,
  terminalText,
  type TokenUsage,
  addTokens,
} from "../../kernel/schemas/index.js";
import { cutText, scrubPaths } from "../../kernel/text/index.js";
import type { Agent } from "../config/index.js";
import { type GuardReport, callUsage, helperGuardDefaults, runGuardedCall } from "../execution/index.js";
import { type HelperDefinition, type HelperInputName, HELPER_INPUTS, definitionProblem, findHelper, inputLabels, readAnswer, retryNote } from "../helpers/index.js";
import { buildHelperPrompt } from "../prompting/index.js";
import { type CliStatus, chooseHelperTarget, HELPER_OFF, type HelperTargetChoice } from "./helper-target.js";

const TEXT_CHARS = 300;
const MAX_TRIES = 2;
const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const NOT_BUILT_IN = "This helper is not in this engine yet.";
/** The agent id the usage rows of a helper call carry: a helper is no agent, and the rows need a name. */
const USAGE_AGENT = AgentIdSchema.parse("ai-suggestions");

/** What a gatherer returns: the text of each input the helper asked for, or why it could not. */
export type HelperGatherer = (input: HelperInput, signal: AbortSignal) => Promise<Result<Partial<Record<HelperInputName, string>>, string>>;

export interface HelperRunnerDeps {
  readonly clock: Clock;
  readonly definitions: readonly HelperDefinition[];
  /** Collects a helper's inputs. A helper with no gatherer is listed as unavailable. */
  readonly gatherers: Readonly<Partial<Record<HelperId, HelperGatherer>>>;
  /** The switch "AI suggestions", read for every question. Off: every helper is listed as unavailable and a run is refused. */
  readonly enabled: () => boolean;
  readonly cliStatus: (cliId: AiCliId) => Promise<CliStatus>;
  /** The small model of a CLI, or undefined when it has none to name. */
  readonly smallModel: (cliId: AiCliId) => Promise<string | undefined>;
  readonly cliName: (cliId: AiCliId) => string;
  readonly runtime: (agent: Pick<Agent, "cliId">) => AgentRuntime | undefined;
  readonly localOnly: () => boolean;
  /** The empty folder the calls run in. Its parent must exist. */
  readonly scratchDir: string;
  /** Folders written as a name in every text that comes from a CLI, as `[path, name]`. Give each folder in every form it may take (a link and its real path). */
  readonly folders: readonly (readonly [path: string, name: string])[];
}

export interface HelperCommandError {
  readonly code: CommandErrorCode;
  readonly message: string;
}

/** A run that passed every refusal and is ready to start. */
export interface PreparedHelperRun {
  readonly definition: HelperDefinition;
  readonly request: HelperRunRequest;
  /** The AI tool and model that answer, as the run record and the log show them. */
  readonly agent: HelperAgent;
  readonly runtime: AgentRuntime;
}

export interface HelperRunHooks {
  onPhase?(phase: HelperRunPhase): void;
  /** The agent's process started. */
  onProcess?(pid: number): void;
  /** One call ended, whatever came of it. `usage.attempt` is the try, from 1. */
  onUsage?(usage: AgentCallUsage): void;
}

/** What is kept of a run: names and sizes, never the text of an input or the answer. */
export interface HelperCallRecord {
  readonly helperId: HelperId;
  readonly helperVersion: number;
  readonly target: { readonly cliId: AiCliId; readonly model: string };
  readonly sentToCloud: boolean;
  readonly inputs: readonly { readonly name: string; readonly bytes: number }[];
  readonly tries: readonly { readonly attempt: number; readonly end: Extract<AgentCallEvent, { type: "end" }>; readonly guard: GuardReport }[];
}

export interface HelperOutcome {
  readonly state: "done" | "failed" | "cancelled";
  /** Set exactly when done. */
  readonly result?: HelperResult;
  /** Set exactly when failed. */
  readonly error?: { readonly code: string; readonly message: string };
  /** The tokens of every call, and their cost when each call reported one. Absent when no call ended. */
  readonly usage?: { readonly tokens: TokenUsage; readonly costUsd?: number };
  readonly record: HelperCallRecord;
}

export interface HelperRunner {
  /** The `helpers` query: the switch, the automatic pick, and each helper with whether it can run now and what a run sends where. */
  list(): Promise<HelpersResult>;
  /** Every refusal, in order, before anything is gathered or asked. `acceptedCli` is the cloud tool the person agreed to send to; a pick of another tool is refused. */
  prepare(request: HelperRunRequest, acceptedCli?: AiCliId): Promise<Result<PreparedHelperRun, HelperCommandError>>;
  /** Gathers, asks and reads the answer. Never throws. Cancelling `signal` ends the run as cancelled. */
  run(prepared: PreparedHelperRun, hooks: HelperRunHooks, signal: AbortSignal): Promise<HelperOutcome>;
}

/** The line that says what a helper sends where: `Sends file names and build files of this folder to Claude Code · haiku.` */
export function helperDisclosure(labels: readonly string[], cliName: string, model: string): string {
  const what = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : (labels[0] ?? "nothing");
  return `Sends ${what} of this folder to ${cliName} · ${model}.`;
}

/** Text that came from a CLI or a file, made safe to show: no escape sequences, our folders written as names, cut short. */
export function cleanCliText(text: string, folders: readonly (readonly [path: string, name: string])[], max = TEXT_CHARS): string {
  return cutText(scrubPaths(terminalText(text), { roots: folders }).trim(), max);
}

/**
 * Makes sure `dir` is a plain folder, owned by us, mode 0700, and (when `empty`) holds nothing.
 * Returns what is wrong, or undefined. A link or a file in its place is never followed or removed.
 */
async function prepareScratch(dir: string, empty: boolean): Promise<string | undefined> {
  try {
    let info = await lstat(dir).catch((error: unknown) => (hasCode(error, "ENOENT") ? undefined : Promise.reject(error)));
    if (info === undefined) {
      // A call that started at the same moment may have made it first: the checks below still apply.
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => (hasCode(error, "EEXIST") ? undefined : Promise.reject(error)));
      info = await lstat(dir);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return "The helper's working folder is not a plain folder.";
    if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
    if (empty) for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return `The helper's working folder cannot be used: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function createHelperRunner(deps: HelperRunnerDeps): HelperRunner {
  const { clock } = deps;
  const clean = (text: string, max = TEXT_CHARS) => cleanCliText(text, deps.folders, max);
  for (const definition of deps.definitions) {
    const problem = definitionProblem(definition);
    if (problem !== undefined) throw new Error(`Helper definition is not valid: ${problem}`);
  }
  if (new Set(deps.definitions.map((definition) => definition.id)).size !== deps.definitions.length) throw new Error("Two helper definitions have the same id.");
  // Helper calls under way, so a call never empties the folder under another.
  let active = 0;

  const choose = async (): Promise<HelperTargetChoice> => {
    const choice = await chooseHelperTarget({
      cliStatus: deps.cliStatus,
      smallModel: deps.smallModel,
      runtime: deps.runtime,
      cliName: deps.cliName,
      localOnly: deps.localOnly(),
    });
    return choice.ok ? choice : { ...choice, problem: clean(choice.problem, 400) };
  };

  return {
    async list() {
      // One pick for every helper. It shows even with the switch off, so the person sees what a click would use.
      const choice = await choose();
      const enabled = deps.enabled();
      return {
        enabled,
        ...(choice.ok && { pick: choice.summary }),
        helpers: deps.definitions.map((definition) => {
          const problem = deps.gatherers[definition.id] === undefined ? NOT_BUILT_IN : !enabled ? HELPER_OFF : choice.ok ? undefined : choice.problem;
          return {
            helperId: definition.id,
            name: definition.name,
            version: definition.version,
            where: definition.where,
            about: definition.about,
            available: problem === undefined,
            ...(problem !== undefined && { problem }),
            ...(choice.ok && { agent: choice.summary }),
            sends: inputLabels(definition),
          };
        }),
      };
    },

    async prepare(request, acceptedCli) {
      const refuse = (code: CommandErrorCode, message: string) => err<HelperCommandError>({ code, message });
      const definition = findHelper(deps.definitions, request.helperId);
      if (definition === undefined || deps.gatherers[definition.id] === undefined) return refuse("helper_unavailable", NOT_BUILT_IN);
      if (!deps.enabled()) return refuse("helper_unavailable", HELPER_OFF);
      const choice = await choose();
      if (!choice.ok) return refuse("helper_unavailable", choice.problem);
      if (choice.summary.runsOn === "cloud" && acceptedCli !== choice.summary.cliId) {
        return refuse("cloud_not_accepted", helperDisclosure(inputLabels(definition), choice.summary.name, choice.summary.model));
      }
      return ok({ definition, request, agent: choice.summary, runtime: choice.runtime });
    },

    async run(prepared, hooks, signal) {
      const { definition, request, agent: target, runtime } = prepared;
      let included: { name: string; bytes: number }[] = [];
      let sentToCloud = false;
      const tries: { attempt: number; end: Extract<AgentCallEvent, { type: "end" }>; guard: GuardReport }[] = [];
      let tokens: TokenUsage | undefined;
      let cost: number | undefined = 0;
      const outcome = (state: HelperOutcome["state"], rest: { result?: HelperResult; error?: { code: string; message: string } } = {}): HelperOutcome => ({
        state,
        ...rest,
        ...(tokens !== undefined && { usage: { tokens, ...(cost !== undefined && { costUsd: cost }) } }),
        record: {
          helperId: definition.id,
          helperVersion: definition.version,
          target: { cliId: target.cliId, model: target.model },
          sentToCloud,
          inputs: included,
          tries,
        },
      });
      const failed = (code: string, message: string) => outcome("failed", { error: { code, message } });
      try {
        const gatherer = deps.gatherers[definition.id];
        if (gatherer === undefined) return failed("crash", NOT_BUILT_IN);
        const gathered = await gatherer(request.input, signal);
        if (signal.aborted) return outcome("cancelled");
        if (!gathered.ok) return failed("crash", clean(gathered.error) || "The helper could not collect its inputs.");
        const inputs = definition.inputs.map((name) => ({ name, text: gathered.value[name], maxBytes: HELPER_INPUTS[name].maxBytes }));
        const missing = inputs.find((input) => input.text === undefined);
        if (missing !== undefined) return failed("crash", `The helper's inputs did not include ${missing.name}.`);

        let note: string | undefined;
        for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
          hooks.onPhase?.(attempt === 1 ? "asking" : "retrying");
          const built = buildHelperPrompt({
            instructions: definition.instructions,
            answerExample: definition.example,
            inputs: inputs.map((input) => ({ name: input.name, text: input.text ?? "", maxBytes: input.maxBytes })),
            cliId: target.cliId,
            localOnly: deps.localOnly(),
            ...(note !== undefined && { retryNote: note }),
          });
          if (!built.ok) return failed(built.error.code === "too-large" ? "too_large" : "crash", built.error.message);
          included = [...built.value.record.included];
          sentToCloud = built.value.record.sentToCloud;

          active++;
          let reply = "";
          let call: Awaited<ReturnType<typeof runGuardedCall>>;
          try {
            const problem = await prepareScratch(deps.scratchDir, active === 1);
            if (problem !== undefined) return failed("crash", clean(problem));
            call = await runGuardedCall(
              runtime,
              { model: target.model, prompt: built.value.user, role: built.value.system, cwd: deps.scratchDir, limits: READ_ONLY, timeoutMs: definition.maxTimeMs, plain: true },
              signal,
              {
                clock,
                settings: helperGuardDefaults(definition.maxTimeMs),
                onEvent: (event) => {
                  if (event.type === "started" && event.pid >= 2) hooks.onProcess?.(event.pid);
                  if (event.type === "text") reply = event.text;
                },
              },
            );
          } finally {
            active--;
          }

          const usage = callUsage({ callId: CallIdSchema.parse(newId("call", call.startedAt)), stepId: StepIdSchema.parse(definition.id), attempt, agentId: USAGE_AGENT, cliId: target.cliId, model: target.model, call });
          tokens = addTokens(tokens ?? NO_TOKENS, call.end.usage);
          cost = cost !== undefined && call.end.costUsd !== undefined ? cost + call.end.costUsd : undefined;
          const { error: endError, ...endRest } = call.end;
          tries.push({ attempt, end: { ...endRest, ...(endError !== undefined && { error: clean(endError) || "The call failed." }) }, guard: call.guard });
          hooks.onUsage?.(usage);

          if (signal.aborted) return outcome("cancelled");
          const { end, guard } = call;
          if (guard.stop === "timeout" || end.errorKind === "timeout") return failed("timeout", `The helper took longer than ${Math.round(definition.maxTimeMs / 1_000)} seconds.`);
          if (guard.stop === "silent" || guard.stop === "tool_silent") return failed("timeout", "The helper went silent and was stopped.");
          if (guard.stop !== null) return failed("crash", "The helper did not answer in one turn.");
          if (end.outcome === "failed") return failed(end.errorKind ?? "crash", clean(end.error ?? "") || "The helper's call failed.");
          if (end.outcome !== "completed") return failed("crash", "The helper's call ended without an answer.");

          const answer = readAnswer(definition, reply);
          if (answer.ok) return outcome("done", { result: answer.value });
          note = retryNote(answer.error);
        }
        return failed("bad_answer", "The helper's answer was not valid twice. Try again.");
      } catch (error) {
        return signal.aborted ? outcome("cancelled") : failed("crash", clean(`The helper failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    },
  };
}
