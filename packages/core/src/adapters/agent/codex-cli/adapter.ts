// Codex CLI as one AI CLI adapter: everything the engine asks of a CLI, from the functions of this folder.
import type { AiCliAdapter } from "../../../kernel/ports/index.js";
import { PLAIN_PROBLEM, SHELL_OFF_WARNING } from "./args.js";
import { codexCliLaunch } from "./launch.js";
import { codexModels } from "./models.js";
import { createCodexCliRuntime } from "./runtime.js";
import { codexCliStatus } from "./status.js";
import { CODEX_MIN, LOGIN_COMMAND, UPDATE_COMMAND } from "./version.js";

export const codexCliAdapter: AiCliAdapter = {
  kind: "ai-cli",
  id: "codex-cli",
  name: "Codex CLI",
  description: "Coding agent CLI from OpenAI. Reads code, edits files, runs commands inside its own workspace sandbox.",
  loginCommand: LOGIN_COMMAND,
  updateCommand: UPDATE_COMMAND,
  minimumVersion: CODEX_MIN,
  ownSetupPaths: ["~/.codex/config.toml"],
  createRuntime: (options) => createCodexCliRuntime(options),
  plainProblem: PLAIN_PROBLEM,
  shellOffWarning: SHELL_OFF_WARNING,
  status: (options) => codexCliStatus(options),
  launch: codexCliLaunch,
  models: ({ runner }) => codexModels({ runner }),
};
