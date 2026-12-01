// The models an agent can name on Codex CLI: the list the installed CLI ships with
// (`codex debug models --bundled`). `--bundled` reads the CLI's own copy and makes no network call.
// The answer is one JSON document with long instruction texts (about 1 MB), so it is read with a cap.
import { tmpdir } from "node:os";
import { z } from "zod";
import type { AiCliModelList } from "../../../kernel/ports/index.js";
import type { ProcessRunner } from "../../../kernel/process/index.js";
import { SAFE_MODEL_NAME } from "../../../kernel/schemas/index.js";
import { CODEX_CLI_COMMAND, NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";

/** The most output read from the call; more is a CLI Tokama does not understand. */
export const MODELS_OUTPUT_CAP = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_MODELS = 100;

export type CodexModelsResult = AiCliModelList | { readonly problem: string };

const CouldNotRead = "Tokama could not read the model list of Codex CLI. You can still type a model name in the agent's file.";

const ListSchema = z.object({
  models: z.array(
    z.object({
      slug: z.string(),
      display_name: z.string().optional(),
      visibility: z.string().optional(),
      priority: z.number().optional(),
    }),
  ),
});

// A model the list offers must be one `set_agent_tool` accepts.
const usable = (slug: string): boolean => slug.length <= 100 && SAFE_MODEL_NAME.test(slug);

/** The shown models of `codex debug models --bundled` output, best first; the first is the default. Never throws. */
export function parseCodexModels(text: string): CodexModelsResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: CouldNotRead };
  }
  const parsed = ListSchema.safeParse(json);
  if (!parsed.success) return { problem: CouldNotRead };
  const seen = new Set<string>();
  const shown = parsed.data.models
    .filter((model) => model.visibility === "list" && usable(model.slug))
    .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
    .filter((model) => !seen.has(model.slug) && seen.add(model.slug))
    .slice(0, MAX_MODELS)
    .map((model) => {
      const label = model.display_name?.trim().slice(0, 100);
      return { id: model.slug, ...(label !== undefined && label !== "" && label !== model.slug ? { label } : {}) };
    });
  const [first] = shown;
  if (first === undefined) return { problem: "Codex CLI lists no models to pick from. You can still type a model name in the agent's file." };
  // A model family is named by its ending (`-astra` strong, `-luna` light), so a new version of
  // the CLI needs no change here. A tier without a match is left out; the default stands for `standard`.
  const ending = (suffix: string) => shown.find((model) => model.id.endsWith(suffix))?.id;
  const strong = ending("-astra");
  const light = ending("-luna");
  return { models: shown, defaultModel: first.id, tiers: { ...(strong === undefined ? {} : { strong }), standard: first.id, ...(light === undefined ? {} : { light }) } };
}

export interface CodexModelsOptions {
  /** argv that starts the CLI. Default: `[CODEX_CLI_COMMAND]`, found on the allowlisted PATH. */
  readonly command?: readonly [string, ...string[]];
  readonly runner: ProcessRunner;
  readonly timeoutMs?: number;
}

class OutputTooLarge extends Error {}

/** Asks the installed Codex CLI for its models. A call that fails, times out or answers too much is a `problem`, never a throw. */
export async function codexModels(options: CodexModelsOptions): Promise<CodexModelsResult> {
  const command = options.command ?? [CODEX_CLI_COMMAND];
  const lines: string[] = [];
  let size = 0;
  try {
    const result = await options.runner.run({
      command: { argv: [...command, ...NO_DAEMON, "debug", "models", "--bundled", ...NO_DAEMON_FEATURE] },
      cwd: tmpdir(),
      timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
      stdout: {
        onLine: (line) => {
          size += Buffer.byteLength(line) + 1;
          // A throw stops the process: it never fills memory with more than the cap and one line.
          if (size > MODELS_OUTPUT_CAP) throw new OutputTooLarge();
          lines.push(line);
        },
      },
    });
    if (result.kind === "not-started") return { problem: CouldNotRead };
    if (result.timedOut) return { problem: "Codex CLI did not give its model list in time. You can still type a model name in the agent's file." };
    if (result.exitCode !== 0) return { problem: CouldNotRead };
  } catch {
    // The output went over the cap, or the runner could not run the call.
    return { problem: CouldNotRead };
  }
  return parseCodexModels(lines.join("\n"));
}
