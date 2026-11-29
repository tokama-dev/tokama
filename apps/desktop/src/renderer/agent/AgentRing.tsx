// An agent named in history: its icon in a round grey ring, then its name in neutral text. Blue is
// kept for the agent that works right now (AgentBadge), so a list of past work never reads as live.
// An agent the setup no longer lists draws the neutral icon and its id as the name.
import type { AgentSummary } from "@tokama/core";
import { WorkflowIcon } from "../shell/WorkflowIcon.js";

export interface AgentRingProps {
  readonly agentId: string;
  readonly agents: readonly Pick<AgentSummary, "id" | "name" | "icon">[];
  readonly className?: string | undefined;
}

/** An agent's own icon (from its file) in the round 18 px grey ring; never the mark of its AI tool. */
export function AgentIcon({ icon }: { readonly icon: string | undefined }) {
  return (
    <span className="ag-ring" aria-hidden="true">
      <WorkflowIcon icon={icon} size={10} />
    </span>
  );
}

export function AgentRing({ agentId, agents, className }: AgentRingProps) {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return (
    <span className={["ag-ring-name", className].filter(Boolean).join(" ")}>
      <AgentIcon icon={agent?.icon} />
      <span className="ag-ring-text">{agent?.name ?? agentId}</span>
    </span>
  );
}
