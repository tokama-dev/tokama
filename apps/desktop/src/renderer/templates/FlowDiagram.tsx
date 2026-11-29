// Draws a template's flow (flow.ts): Start and Finish as pills, each step as a box that says who
// runs it, and the arrows and loop lines in one SVG layer under them. The flow is laid out to the
// pane's width and scrolls sideways only when a box would get too narrow. In a box, the step's
// name is a button that picks the step (its row in the Steps table lights up), and the agent is a
// link to the agent in Settings, with a tooltip that says what it may do. Engine text renders as
// text only.
import type { TemplateView } from "@tokama/core";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentTip, useAgentTip } from "../agent/AgentLabel.js";
import type { AgentTarget } from "../settings/describe.js";
import { TemplateIcon } from "../shell/TemplateIcon.js";
import { stateWord } from "../tools.js";
import { AgentName, BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { CodexNote, showsCodexNote } from "../ui/CodexNote.js";
import { markOf } from "../ui/status.js";
import type { StepAgentFacts, StepFacts } from "./describe.js";
import { DEFAULT_WIDTH, flowOf, type FlowNode } from "./flow.js";

const TEXT = { unknown: "unknown agent" } as const;

/** The room the flow has, measured; the default until it has been (and where nothing can measure). */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.floor(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

export interface FlowDiagramProps {
  readonly template: Pick<TemplateView, "steps">;
  readonly facts: readonly StepFacts[];
  /** The picked step's id: its box and its row are lit. */
  readonly picked: string | undefined;
  readonly onPick: (stepId: string) => void;
  readonly onOpenAgent: ((agent: AgentTarget) => void) | undefined;
}

export function FlowDiagram({ template, facts, picked, onPick, onOpenAgent }: FlowDiagramProps) {
  const { ref, width: room } = useWidth();
  const flow = useMemo(() => flowOf(template, room), [template, room]);
  const { width, height, nodes, arrows, loops, description } = flow;
  return (
    <div className="tp-flow-scroll" ref={ref}>
      <div className="tp-flow" role="group" aria-label={description} style={{ width, height }}>
        <svg className="tp-flow-lines" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          {arrows.map((arrow) => (
            <g key={arrow.x1} className="tp-arrow">
              <line x1={arrow.x1 + 2} y1={arrow.y} x2={arrow.x2 - 3} y2={arrow.y} />
              <path d={`M${arrow.x2 - 8} ${arrow.y - 4} L${arrow.x2 - 3} ${arrow.y} L${arrow.x2 - 8} ${arrow.y + 4}`} />
            </g>
          ))}
          {loops.map((loop) => (
            <g key={`${loop.kind}-${loop.from}-${loop.to}-${loop.label}`} className="tp-loop" data-kind={loop.kind}>
              <path d={loop.path} />
              <path d={loop.head} />
            </g>
          ))}
        </svg>
        {loops.map((loop) => (
          <span key={`label-${loop.kind}-${loop.from}-${loop.to}-${loop.label}`} className="tp-loop-label mono" style={{ left: loop.labelX, top: loop.labelY }} aria-hidden="true">
            {loop.label}
          </span>
        ))}
        {nodes.map((node) => {
          const step = facts.find((candidate) => candidate.id === node.stepId);
          return step === undefined ? (
            <div key={node.key} className="tp-node" data-kind={node.kind} style={box(node)} aria-hidden="true">
              {node.label}
            </div>
          ) : (
            <StepBox key={node.key} node={node} step={step} compact={flow.compact} on={picked === step.id} onPick={onPick} onOpenAgent={onOpenAgent} />
          );
        })}
      </div>
    </div>
  );
}

const box = (node: FlowNode) => ({ left: node.x, top: node.y, width: node.width, height: node.height });

interface StepBoxProps {
  readonly node: FlowNode;
  readonly step: StepFacts;
  readonly compact: boolean;
  readonly on: boolean;
  readonly onPick: (stepId: string) => void;
  readonly onOpenAgent: FlowDiagramProps["onOpenAgent"];
}

function StepBox({ node, step, compact, on, onPick, onOpenAgent }: StepBoxProps) {
  const { agent } = step;
  return (
    <div className="tp-node" data-kind="step" data-on={on || undefined} data-compact={compact || undefined} style={box(node)}>
      <Button variant="plain" className="tp-node-step" title={step.name} aria-pressed={on} onClick={() => onPick(step.id)}>
        {step.name}
      </Button>
      {agent.known ? (
        <span className="tp-agrow">
          <AgentLink step={step} onOpenAgent={onOpenAgent} />
          {showsCodexNote(agent.cliId, agent.access?.edit === true) && <CodexNote agent={agent.name} />}
        </span>
      ) : (
        <UnknownAgent agent={agent} />
      )}
    </div>
  );
}

/** The agent's ring, name and tool; the tooltip opens on hover after a rest and at once on keyboard focus. */
function AgentLink({ step, onOpenAgent }: { readonly step: StepFacts; readonly onOpenAgent: FlowDiagramProps["onOpenAgent"] }) {
  const { agent } = step;
  const { open, triggers, button, wrapper, tipId, anchor, anchorStyle } = useAgentTip();
  return (
    <span ref={wrapper} className="tp-agw" {...triggers}>
      <Button variant="plain" ref={button} className="tp-ag" data-open={open || undefined} aria-describedby={open ? tipId : undefined} style={anchorStyle} onClick={() => onOpenAgent?.(agent.target)}>
        <Who agent={agent} />
      </Button>
      {open && <AgentTip id={tipId} anchor={anchor} info={agent} onOpen={onOpenAgent} />}
    </span>
  );
}

/** The ring (grey and still), the name in the agent's colour, and the AI tool as words. */
function Who({ agent }: { readonly agent: StepAgentFacts }) {
  return (
    <>
      <span className="ag-ring" aria-hidden="true">
        <TemplateIcon icon={agent.icon} size={10} />
      </span>
      <span className="tp-agt">
        <AgentName name={agent.name} hue={agent.hue} coloured />
        {agent.tool !== undefined && agent.cliId !== undefined && (
          <span className="tp-tool" data-missing={agent.toolMissing !== undefined || undefined}>
            {agent.toolMissing === undefined ? (
              <BackendMark cliId={agent.cliId} />
            ) : (
              <span aria-hidden="true">{`${markOf("failed").symbol} `}</span>
            )}
            {agent.tool}
            {agent.toolMissing !== undefined && ` · ${stateWord(agent.toolMissing.state)}`}
          </span>
        )}
      </span>
    </>
  );
}

/** An agent the setup does not list: its id with ✕, in the failure colour, so the step's problem shows where it is. */
function UnknownAgent({ agent }: { readonly agent: StepAgentFacts }) {
  return (
    <span className="tp-agt tp-bad">
      <span>{`${markOf("failed").symbol} ${agent.id}`}</span>
      <span className="tp-tool">{TEXT.unknown}</span>
    </span>
  );
}

