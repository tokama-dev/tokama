// The line that says an AI tool cannot run an agent's work, and the way out: where to change the
// agent, how to install the tool or the command that signs in. One place holds the words, so New
// work and the workflow page say the same thing. `text` is the engine's sentence or ours, shown as text.
import type { AiCliId, AiCliState } from "@tokama/core";
import { Fragment } from "react";
import type { AgentTarget } from "../settings/describe.js";
import { INSTALL_LINKS, LOGIN_COMMANDS, toolName } from "../tools.js";
import { Button } from "./Button.js";
import { CommandCopy } from "./CommandCopy.js";
import { ExternalLink } from "./ExternalLink.js";
import { StatusMark } from "./status.js";

const TEXT = {
  change: "Change in Settings › Agents",
  changeEach: "Change in Settings › Agents: ",
  howToInstall: (tool: string) => `How to install ${tool}`,
  howToUpdate: (tool: string) => `How to update ${tool}`,
  loginIn: "Run this in a terminal and follow the login steps:",
} as const;

export interface ToolProblemLineProps {
  readonly text: string;
  readonly cliId: AiCliId;
  readonly state: AiCliState;
  /** The agents that run on the tool, to open in Settings; without any, or without `onOpenAgent`, there is no change link. */
  readonly agents: readonly AgentTarget[];
  /** Their names, in the same order: with several agents each name opens its own agent. */
  readonly names?: readonly string[] | undefined;
  readonly onOpenAgent: ((agent: AgentTarget) => void) | undefined;
  /** The screen's class for the line's place. */
  readonly className?: string | undefined;
}

export function ToolProblemLine({ text, cliId, state, agents, names = [], onOpenAgent, className }: ToolProblemLineProps) {
  const install = INSTALL_LINKS[cliId];
  const login = LOGIN_COMMANDS[cliId];
  const several = agents.length > 1 && names.length === agents.length;
  return (
    <p className={className} role="status">
      <StatusMark status="failed" className="symbol" />
      {text}{" "}
      {onOpenAgent !== undefined && agents[0] !== undefined && !several && (
        <Button variant="link" inline onClick={() => onOpenAgent(agents[0] as AgentTarget)}>
          {TEXT.change}
        </Button>
      )}
      {onOpenAgent !== undefined && several && (
        <>
          <span>{TEXT.changeEach}</span>
          {agents.map((agent, index) => (
            <Fragment key={`${agent.owner}:${agent.repoId}:${agent.id}`}>
              {index > 0 && ", "}
              <Button variant="link" inline onClick={() => onOpenAgent(agent)}>
                {names[index]}
              </Button>
            </Fragment>
          ))}
        </>
      )}
      {install !== undefined && state === "not_installed" && (
        <>
          {" "}
          <ExternalLink href={install}>{TEXT.howToInstall(toolName(cliId))}</ExternalLink>
        </>
      )}
      {install !== undefined && state === "needs_fix" && (
        <>
          {" "}
          <ExternalLink href={install}>{TEXT.howToUpdate(toolName(cliId))}</ExternalLink>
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
