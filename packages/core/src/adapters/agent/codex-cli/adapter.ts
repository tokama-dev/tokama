// Codex CLI as one AI CLI adapter: everything the engine asks of a CLI, from the functions of this folder.
import type { AiCliAdapter } from "../../../kernel/ports/index.js";
import { findCli } from "../../../kernel/process/index.js";
import { SHELL_OFF_WARNING } from "./args.js";
import { CODEX_CLI_COMMAND } from "./command.js";
import { codexCliLaunch } from "./launch.js";
import { readRepoCodexFile } from "./mcp-servers.js";
import { codexModels } from "./models.js";
import { CODEX_PROVIDER, codexRouted } from "./provider.js";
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
  provider: CODEX_PROVIDER,
  routed: codexRouted,
  createRuntime: (options) => createCodexCliRuntime(options),
  shellOffWarning: SHELL_OFF_WARNING,
  repoMcpServers: async ({ repoPath, runner, env, signal, runDir }) => {
    // The CLI itself, never a wrapper script earlier on the PATH, as the runtime finds it.
    const found = findCli(CODEX_CLI_COMMAND, { ...process.env, ...env });
    if (!("file" in found)) return undefined;
    const servers = await readRepoCodexFile({ command: [found.file], runner, cwd: repoPath, signal, ...(env !== undefined && { env }), ...(runDir !== undefined && { runDir }) });
    return servers === undefined || Object.keys(servers).length === 0 ? undefined : { file: ".codex/config.toml", servers };
  },
  status: (options) => codexCliStatus(options),
  launch: codexCliLaunch,
  models: ({ runner }) => codexModels({ runner }),
};
