// Claude Code as one AI CLI adapter: everything the engine asks of a CLI, from the functions of this folder.
import { join } from "node:path";
import type { AiCliAdapter } from "../../../kernel/ports/index.js";
import { claudeCodeLaunch } from "./launch.js";
import { readRepoMcpFile } from "./mcp-servers.js";
import { CLAUDE_PROVIDER, claudeRouted } from "./provider.js";
import { CLAUDE_MODELS } from "./models.js";
import { readClaudePlanCache, requestClaudePlan } from "./plan-usage.js";
import { createClaudeCodeRuntime } from "./runtime.js";
import { scanClaudeLogs } from "./session-logs.js";
import { claudeCodeStatus, LOGIN_COMMAND } from "./status.js";
import { UPDATE_COMMAND } from "./version.js";

export const claudeCodeAdapter: AiCliAdapter = {
  kind: "ai-cli",
  id: "claude-code",
  name: "Claude Code",
  description: "Coding agent CLI from Anthropic. Reads code, edits files, runs commands.",
  loginCommand: LOGIN_COMMAND,
  updateCommand: UPDATE_COMMAND,
  ownSetupPaths: ["~/.claude/"],
  provider: CLAUDE_PROVIDER,
  routed: claudeRouted,
  createRuntime: (options) => createClaudeCodeRuntime(options),
  repoMcpServers: async ({ repoPath }) => {
    const servers = await readRepoMcpFile(repoPath);
    return Object.keys(servers).length === 0 ? undefined : { file: ".mcp.json", servers };
  },
  status: (options) => claudeCodeStatus(options),
  launch: claudeCodeLaunch,
  models: () => Promise.resolve(CLAUDE_MODELS),
  plan: {
    request: (signal) => requestClaudePlan(signal === undefined ? {} : { signal }),
    cache: () => readClaudePlanCache(),
  },
  localUsage: { root: (home) => join(home, ".claude", "projects"), scan: scanClaudeLogs },
};
