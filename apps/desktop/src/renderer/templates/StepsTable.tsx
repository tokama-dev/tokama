// The Steps of a template as a table: Step, Agent, Done when, Sends, If it fails, in short words
// taken from the file. A row is a button that lights its box in the flow; the agent's name is a link
// to the agent in Settings. Under 560 px of the pane's width the same markup turns into stacked
// rows with the labels shown (a container query). Engine text renders as text only.
import type { AgentTarget } from "../settings/describe.js";
import { AgentName } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { markOf } from "../ui/status.js";
import type { StepFacts } from "./describe.js";

const TEXT = {
  label: "Steps",
  step: "Step",
  agent: "Agent",
  done: "Done when",
  sends: "Sends",
  fail: "If it fails",
  notSetUp: "is not set up",
} as const;

export interface StepsTableProps {
  readonly facts: readonly StepFacts[];
  readonly picked: string | undefined;
  readonly onPick: (stepId: string) => void;
  readonly onOpenAgent: ((agent: AgentTarget) => void) | undefined;
}

export function StepsTable({ facts, picked, onPick, onOpenAgent }: StepsTableProps) {
  return (
    <div className="tp-steps" role="table" aria-label={TEXT.label}>
      <div className="tp-steps-head" role="row">
        {[TEXT.step, TEXT.agent, TEXT.done, TEXT.sends, TEXT.fail].map((heading) => (
          <span key={heading} role="columnheader">
            {heading}
          </span>
        ))}
      </div>
      {facts.map((step) => {
        const { agent } = step;
        return (
          <div key={step.id} className="tp-steps-row" role="row" data-on={picked === step.id || undefined}>
            <span className="tp-steps-cell tp-steps-first" role="cell">
              <span className="tp-steps-n mono">{step.number}</span>
              <Button variant="plain" className="tp-steps-pick" aria-pressed={picked === step.id} onClick={() => onPick(step.id)}>
                {step.name}
              </Button>
            </span>
            <span className="tp-steps-cell" role="cell">
              <span className="tp-steps-k">{TEXT.agent}</span>
              <span>
                {agent.known ? (
                  <>
                    <Button variant="plain" className="tp-steps-agent" onClick={() => onOpenAgent?.(agent.target)}>
                      <AgentName name={agent.name} hue={agent.hue} coloured />
                    </Button>
                    {agent.tool !== undefined && <span className="tp-steps-sub">{` · ${agent.tool}`}</span>}
                  </>
                ) : (
                  <span className="tp-bad">{`${markOf("failed").symbol} ${agent.id}`}</span>
                )}
              </span>
            </span>
            <span className="tp-steps-cell" role="cell">
              <span className="tp-steps-k">{TEXT.done}</span>
              <span>{step.done}</span>
            </span>
            <span className="tp-steps-cell" role="cell">
              <span className="tp-steps-k">{TEXT.sends}</span>
              <span>{step.sends}</span>
            </span>
            <span className="tp-steps-cell" role="cell">
              <span className="tp-steps-k">{TEXT.fail}</span>
              <span>{step.fail}</span>
            </span>
            {!agent.known && (
              <span className="tp-steps-problem tp-bad" aria-hidden="true">
                {`${markOf("failed").symbol} ${agent.id} ${TEXT.notSetUp}`}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
