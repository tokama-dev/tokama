// The line that says an AI tool cannot run an agent's work, and the way out: where to change the
// agent, how to install the tool or the command that signs in. One place holds the words, so New
// work and the workflow page say the same thing. `text` is the engine's sentence or ours, shown as text.
import type { AiCliId, AiCliState } from "@tokama/core";
import type { AgentTarget } from "../settings/describe.js";
import { INSTALL_LINKS, LOGIN_COMMANDS, toolName } from "../tools.js";
import { Button } from "./Button.js";
import { CommandCopy } from "./CommandCopy.js";
import { ExternalLink } from "./ExternalLink.js";
import { StatusMark } from "./status.js";

const TEXT = {
  change: "Change in Settings › Agents",
  howToInstall: (tool: string) => `How to install ${tool}`,
  loginIn: "Run this in a terminal and follow the login steps:",
} as const;

export interface ToolProblemLineProps {
  readonly text: string;
  readonly cliId: AiCliId;
  readonly state: AiCliState;
  /** The agent to open in Settings; without one, or without `onOpenAgent`, there is no change link. */
  readonly agent: AgentTarget | undefined;
  readonly onOpenAgent: ((agent: AgentTarget) => void) | undefined;
  /** The screen's class for the line's place. */
  readonly className?: string | undefined;
}

export function ToolProblemLine({ text, cliId, state, agent, onOpenAgent, className }: ToolProblemLineProps) {
  const install = INSTALL_LINKS[cliId];
  const login = LOGIN_COMMANDS[cliId];
  return (
    <p className={className} role="alert">
      <StatusMark status="failed" className="symbol" />
      {text}{" "}
      {onOpenAgent !== undefined && agent !== undefined && (
        <Button variant="link" inline onClick={() => onOpenAgent(agent)}>
          {TEXT.change}
        </Button>
      )}
      {install !== undefined && state === "not_installed" && (
        <>
          {" "}
          <ExternalLink href={install}>{TEXT.howToInstall(toolName(cliId))}</ExternalLink>
        </>
      )}
      {login !== undefined && state === "not_logged_in" && (
        <>
          {" "}
          <span>{TEXT.loginIn}</span> <CommandCopy command={login} />
        </>
      )}
    </p>
  );
}
