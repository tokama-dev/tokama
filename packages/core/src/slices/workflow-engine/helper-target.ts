// Which AI tool and model answer a helper. There is no agent file: the pick is automatic. It is the
// first AI CLI in `HELPER_CLIS` that is ready, with that CLI's small model, and it is made again for
// every question, so it follows what the person has installed and logged in to. A repo's files are
// never read here: a cloned repo must not choose where its own files are sent.
import type { AgentRuntime } from "../../kernel/ports/index.js";
import type { AiCliId, HelperAgent } from "../../kernel/schemas/index.js";
import type { Agent } from "../config/index.js";
import { runsInCloud } from "../prompting/index.js";

/** The AI CLIs a helper can run on, best first. A newly supported CLI adds one entry. */
export const HELPER_CLIS: readonly AiCliId[] = ["claude-code", "codex-cli"];

export const HELPER_NO_CLI = "No AI tool ready. Set up an AI CLI: install Claude Code or Codex CLI and log in, then try again.";
export const HELPER_LOCAL_ONLY = "Local-only mode is on. AI suggestions need a cloud AI tool.";
export const HELPER_OFF = "AI suggestions are off";

/** How far a CLI can run a helper now. `problem` says why not, in plain words. */
export interface CliStatus {
  readonly ready: boolean;
  readonly problem?: string;
}

export interface HelperTargetDeps {
  readonly cliStatus: (cliId: AiCliId) => Promise<CliStatus>;
  /** The small model of a CLI (haiku on Claude Code), or undefined when it has none to name. */
  readonly smallModel: (cliId: AiCliId) => Promise<string | undefined>;
  /** The runtime of the adapter for the CLI, if this build has one. */
  readonly runtime: (agent: Pick<Agent, "cliId">) => AgentRuntime | undefined;
  readonly cliName: (cliId: AiCliId) => string;
  readonly localOnly: boolean;
}

export type HelperTargetChoice =
  | { readonly ok: true; readonly summary: HelperAgent; readonly runtime: AgentRuntime }
  | { readonly ok: false; readonly problem: string };

/** The tool and model that answer a helper now, or why none can. Reads nothing but what `deps` hold. */
export async function chooseHelperTarget(deps: HelperTargetDeps): Promise<HelperTargetChoice> {
  const cloudCli = HELPER_CLIS.filter((cliId) => runsInCloud(cliId));
  // Saying "install an AI tool" with local-only on would send the person the wrong way.
  if (deps.localOnly && cloudCli.length === HELPER_CLIS.length) return { ok: false, problem: HELPER_LOCAL_ONLY };
  for (const cliId of HELPER_CLIS) {
    const runtime = deps.runtime({ cliId });
    if (runtime === undefined || !(await deps.cliStatus(cliId)).ready) continue;
    const model = await deps.smallModel(cliId);
    if (model === undefined) continue;
    return { ok: true, summary: { cliId, name: deps.cliName(cliId), model, runsOn: runsInCloud(cliId) ? "cloud" : "local" }, runtime };
  }
  return { ok: false, problem: HELPER_NO_CLI };
}
