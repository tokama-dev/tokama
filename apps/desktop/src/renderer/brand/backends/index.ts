// The one place that names the AI CLIs Tokama runs. A CLI is a text name with a neutral two-letter
// monogram where a mark helps; never another company's logo. The monogram marks the tool only,
// never an agent.
import type { AiCliId } from "@tokama/core";

export interface Backend {
  readonly name: string;
  /** The name for tight spots. */
  readonly shortName: string;
  /** Two letters that mark the tool where a mark helps. */
  readonly monogram: string;
}

const BACKENDS: Readonly<Record<AiCliId, Backend>> = {
  "claude-code": { name: "Claude Code", shortName: "Claude Code", monogram: "CC" },
  "codex-cli": { name: "Codex CLI", shortName: "Codex", monogram: "CX" },
  ollama: { name: "Ollama", shortName: "Ollama", monogram: "OL" },
};

export const BACKEND_IDS = Object.keys(BACKENDS) as readonly AiCliId[];

export const backendOf = (cliId: AiCliId): Backend => BACKENDS[cliId];
