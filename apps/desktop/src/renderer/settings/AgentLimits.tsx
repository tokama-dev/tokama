// The Shell, Web and MCP servers switches of an agent on Settings > Agents. A flip is saved at once, by the
// engine, to the agent's personal file; the page never writes a file itself. Codex CLI cannot turn
// its shell off, so that switch shows On and is locked there, and an agent whose file says
// shell: false and whose tool is Codex CLI shows a warning (it runs with the shell on). An agent a
// repo shares, or one on a local model, shows both switches locked. Engine text is rendered as
// React text only.
import type { AgentDetail } from "@tokama/core";
import { useEffect, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { markOf, StatusMark } from "../ui/status.js";
import { Switch } from "../ui/Switch.js";
import { cliName } from "../model.js";
import { CODEX_SHELL_WARNING, codexShellOff, mcpNeedsShell, mcpShownOn } from "./describe.js";

const TEXT = {
  shell: "Shell",
  shellSwitch: "Runs commands with your access",
  web: "Web",
  webSwitch: "Searches and opens web pages",
  mcp: "MCP servers",
  mcpSwitch: (cli: string) => `Your ${cli} servers. A repo’s own servers only when you started them for that repo.`,
  mcpNeedsShell: "Needs Shell. An agent without a shell calls no MCP server.",
  mcpOff: "Steps this agent runs call no MCP server.",
  mcpEnv: "A server that reads a key from an environment variable needs that variable added in Settings › AI CLIs, under Environment and models.",
  codexLocked: "Codex CLI can’t turn its shell off yet",
  shellOffEdits: "Only reads and edits files in the worktree. Checks still run after the step.",
  shellOffReads: "Only reads files in the worktree. Checks still run after the step.",
  shared: (repo: string) => `Shared in ${repo}. Tokama never changes files in a repo: set shell, web and mcp in the agent file there.`,
  local: "This agent runs a local model. Change shell, web and mcp in the agent file, in your own editor.",
  saved: "Saved.",
  savedCopy: (builtIn: string) => `Saved as your own copy. The built-in ${builtIn} is unchanged.`,
  later: "The change counts for steps that start after it.",
  couldNotSave: "Could not save:",
} as const;

export interface AgentLimitsProps {
  readonly bridge: TokamaBridge;
  readonly agent: AgentDetail;
  /** The file changed: read the agents again. */
  readonly onChanged: () => void;
  /** A save starts (true) or ends (false); the page keeps its other buttons off for the time between. */
  readonly onBusy: (busy: boolean) => void;
  /** Something else on the page is writing this agent's file: the switches wait. */
  readonly blocked: boolean;
}

export function AgentLimits({ bridge, agent, onChanged, onBusy, blocked }: AgentLimitsProps) {
  // What was just saved shows at once; it gives way to the file's values when the agents are read again.
  const [after, setAfter] = useState<AgentDetail["limits"] | undefined>(undefined);
  useEffect(() => setAfter(undefined), [agent.limits.shell, agent.limits.web, agent.limits.mcp]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const limits = after ?? agent.limits;
  const shared = agent.owner.kind === "repo";
  const local = agent.drivenBy !== undefined || agent.cliId === "ollama";
  const codex = agent.cliId === "codex-cli";
  const locked = shared || local;

  const mcpOn = mcpShownOn({ cliId: agent.cliId, limits });
  const flip = async (key: "shell" | "web" | "mcp"): Promise<void> => {
    if (busy || blocked || locked || (key === "shell" && codex) || (key === "mcp" && mcpNeedsShell({ cliId: agent.cliId, limits }))) return;
    const replacedBuiltIn = agent.owner.kind === "builtin" && !agent.replacesBuiltin;
    // The choice is flipped, not what the switch shows: with no shell it is locked, so the two only differ there.
    const value = key === "mcp" ? !mcpOn : !limits[key];
    setBusy(true);
    onBusy(true);
    setFailed(undefined);
    const reply = await bridge.command({ type: "set_agent_limits", agentId: agent.id, [key]: value }).catch((error: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(error) } }));
    setBusy(false);
    onBusy(false);
    if (reply.ok) {
      setAfter({ ...limits, [key]: value });
      setSaved(replacedBuiltIn ? TEXT.savedCopy(agent.name) : TEXT.saved);
      onChanged();
    } else {
      // The switches still show what the file says: nothing was written.
      setSaved(undefined);
      setFailed(reply.error.message);
    }
  };

  const shellOn = codex ? true : limits.shell;
  const pending = busy || blocked;
  return (
    <>
      <div className="agent-field">
        <h3 className="agent-field-label">{TEXT.shell}</h3>
        <Switch label={TEXT.shellSwitch} on={shellOn} pending={pending} disabled={locked || codex} onFlip={() => void flip("shell")} />
        {codex && !locked && <p className="agent-help">{TEXT.codexLocked}</p>}
        {codexShellOff({ cliId: agent.cliId, limits }) && (
          <p className="agent-limit-warn" role="note">
            <StatusMark status={markOf("warning")} className="symbol" /> {CODEX_SHELL_WARNING}
          </p>
        )}
        {!shellOn && !codex && <p className="agent-help">{agent.limits.edit ? TEXT.shellOffEdits : TEXT.shellOffReads}</p>}
      </div>
      <div className="agent-field">
        <h3 className="agent-field-label">{TEXT.web}</h3>
        <Switch label={TEXT.webSwitch} on={limits.web} pending={pending} disabled={locked} onFlip={() => void flip("web")} />
      </div>
      <div className="agent-field">
        <h3 className="agent-field-label">{TEXT.mcp}</h3>
        <Switch label={TEXT.mcpSwitch(cliName(agent.cliId))} on={mcpOn} pending={pending} disabled={locked || mcpNeedsShell({ cliId: agent.cliId, limits })} onFlip={() => void flip("mcp")} />
        {mcpNeedsShell({ cliId: agent.cliId, limits }) &&<p className="agent-help">{TEXT.mcpNeedsShell}</p>}
        {!mcpNeedsShell({ cliId: agent.cliId, limits }) && !mcpOn && <p className="agent-help">{TEXT.mcpOff}</p>}
        {mcpOn && !locked && <p className="agent-help">{TEXT.mcpEnv}</p>}
      </div>
      {agent.owner.kind === "repo" && <p className="agent-help">{TEXT.shared(agent.owner.repoId)}</p>}
      {local && <p className="agent-help">{TEXT.local}</p>}
      {saved !== undefined && (
        <p role="status" className="agent-saved">
          <StatusMark status={markOf("passed")} className="symbol" /> {saved} {TEXT.later}
        </p>
      )}
      {failed !== undefined && (
        <p role="alert" className="agent-save-failed">
          <StatusMark status={markOf("failed")} className="symbol" /> {TEXT.couldNotSave} {failed}
        </p>
      )}
    </>
  );
}
