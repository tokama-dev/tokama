// Codex CLI as one AI CLI adapter: what the engine asks of a CLI, from the functions of this folder.
// It has no runtime yet, so the engine leaves it out and lists Codex CLI as not supported.
import type { AiCliAdapter } from "../../../kernel/ports/index.js";
import { PLAIN_PROBLEM } from "./args.js";
import { codexCliLaunch } from "./launch.js";
import { codexCliStatus } from "./status.js";
import { CODEX_MIN, LOGIN_COMMAND, UPDATE_COMMAND } from "./version.js";

export const codexCliAdapter: AiCliAdapter = {
  kind: "ai-cli",
  id: "codex-cli",
  name: "Codex CLI",
  description: "Coding agent CLI from OpenAI. Reads code, edits files, runs commands inside its own sandbox.",
  loginCommand: LOGIN_COMMAND,
  updateCommand: UPDATE_COMMAND,
  minimumVersion: CODEX_MIN,
  helpersProblem: PLAIN_PROBLEM,
  status: (options) => codexCliStatus(options),
  launch: codexCliLaunch,
};
