// Draws a template's flow (flow.ts): Start and Finish as pills, each step as a box that says who
// runs it, and the arrows and loop lines in one SVG layer under them. The flow is laid out to the
// pane's width and scrolls sideways only when a box would get too narrow. In a box, the step's
// name is a button that picks the step (its row in the Steps table lights up), and the agent is a
// link to the agent in Settings, with a tooltip that says what it may do. Engine text renders as
// text only.
import type { TemplateView } from "@tokama/core";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAgentTip } from "../agent/AgentLabel.js";
import type { AgentTarget } from "../settings/describe.js";
import { TemplateIcon } from "../shell/TemplateIcon.js";
import { AgentName } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { markOf } from "../ui/status.js";
import { Tooltip } from "../ui/Tooltip.js";
import type { StepAgentFacts, StepFacts } from "./describe.js";
import { DEFAULT_WIDTH, flowOf, type FlowNode } from "./flow.js";

const TEXT = {
  runs: "runs",
  tool: "Tool",
  files: "Files",
  commands: "Commands",
  readOnly: "read-only",
  mayEdit: "may edit · the item’s worktree only",
  none: "none",
  cloud: "cloud",
  local: "this machine",
  open: "Click to open this agent in Settings › Agents",
  unknown: "unknown agent",
} as const;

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
      {agent.known ? <AgentLink step={step} onOpenAgent={onOpenAgent} /> : <UnknownAgent agent={agent} />}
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
      {open && <AgentTip id={tipId} anchor={anchor} step={step} />}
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
        {agent.tool !== undefined && <span className="tp-tool">{agent.tool}</span>}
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

function AgentTip({ id, anchor, step }: { readonly id: string; readonly anchor: string; readonly step: StepFacts }) {
  const { agent } = step;
  const where = agent.runsOn === undefined ? undefined : agent.runsOn === "cloud" ? TEXT.cloud : TEXT.local;
  const tool = [agent.tool, agent.model, where].filter((part) => part !== undefined);
  return (
    <Tooltip id={id} anchor={anchor} className="tp-tip">
      <span>
        <b className="tp-tip-name">
          <AgentName name={agent.name} hue={agent.hue} coloured />
        </b>
        <span className="tp-tip-quiet">{` · ${TEXT.runs} ${step.name}`}</span>
      </span>
      {agent.role !== undefined && <span>{agent.role}</span>}
      <dl className="tp-tip-facts">
        {tool.length > 0 && (
          <>
            <dt>{TEXT.tool}</dt>
            <dd>{tool.join(" · ")}</dd>
          </>
        )}
        {agent.edit !== undefined && (
          <>
            <dt>{TEXT.files}</dt>
            <dd>{agent.edit ? TEXT.mayEdit : TEXT.readOnly}</dd>
          </>
        )}
        {agent.commands !== undefined && (
          <>
            <dt>{TEXT.commands}</dt>
            <dd className={agent.commands.length > 0 ? "mono" : undefined}>{agent.commands.length > 0 ? agent.commands.join(", ") : TEXT.none}</dd>
          </>
        )}
      </dl>
      <span className="tp-tip-hint">{TEXT.open}</span>
    </Tooltip>
  );
}
