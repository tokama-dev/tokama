// What a Claude Code call runs, for a page that shows it. Built from the same functions the runtime
// uses (`argGroups`, the env allowlist), with placeholders where a step supplies the value, so the
// text cannot drift from what runs. Holds no values: not a role, not a settings path, not an env value.
import { ENV_ALLOWLIST } from "../../../kernel/process/index.js";
import { argGroups } from "./args.js";
import { CLAUDE_CODE_COMMAND } from "./command.js";
import { LOGIN_COMMAND } from "./status.js";

export interface ClaudeCodeLaunch {
  /** The executable, looked up on the allowlisted PATH. */
  readonly command: string;
  readonly headlessArgs: readonly string[];
  readonly modelArgs: readonly string[];
  /** For a step that edits, runs commands and uses the web. A step that may do less denies the rest by name. */
  readonly permissionArgs: readonly string[];
  /** The step's prompt goes to standard input; the agent's role is an argument. */
  readonly promptVia: "stdin";
  readonly roleArgs: readonly string[];
  /** What continues an earlier session: the next message of that session goes to standard input. */
  readonly resumeArgs: readonly string[];
  /** Names only. These are the only variables the CLI gets from Tokama's own environment. */
  readonly envNames: readonly string[];
  readonly loginCommand: string;
}

const SAMPLE_SESSION = "00000000-0000-4000-8000-000000000000";

export function claudeCodeLaunch(): ClaudeCodeLaunch {
  const groups = argGroups({ model: "{model}", prompt: "", cwd: "", role: "{role}", limits: { edit: true, shell: true, web: true, mcp: true } }, { closedDirs: [], mcp: { configFile: "{mcp-config}", servers: [] } });
  // The sample request is fixed and valid.
  if (!groups.ok) throw new Error(groups.error);
  // A real id is checked as a UUID, so the sample carries one and the settings page shows its placeholder in its place.
  const resumed = argGroups({ model: "{model}", prompt: "", cwd: "", resume: { sessionId: SAMPLE_SESSION } }, { closedDirs: [] });
  if (!resumed.ok) throw new Error(resumed.error);
  return {
    command: CLAUDE_CODE_COMMAND,
    headlessArgs: groups.value.headless,
    modelArgs: groups.value.model,
    permissionArgs: groups.value.permission,
    promptVia: "stdin",
    roleArgs: groups.value.instructions,
    resumeArgs: resumed.value.resume.map((arg) => arg.replace(SAMPLE_SESSION, "{session}")),
    envNames: [...ENV_ALLOWLIST],
    loginCommand: LOGIN_COMMAND,
  };
}
