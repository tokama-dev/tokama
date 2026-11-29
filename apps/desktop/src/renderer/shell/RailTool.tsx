// One AI tool's button in the rail: its icon inside a ring that fills to its fullest plan window, a
// red mark near and at the limit, a breathing icon and a still blue dot while an agent works on it.
// Hover or keyboard focus opens its usage tooltip (text only); a click opens Insights at that tool's list.
import type { AgentSummary, AiCliId, CliHealth, UsageReport } from "@tokama/core";
import { type CSSProperties, useEffect, useId } from "react";
import { LEVEL_MARK, LEVEL_TONE, ringOf } from "../insights/usage-model.js";
import { type CliIssue } from "../model.js";
import { Badge } from "../ui/Badge.js";
import { BackendMark } from "../ui/agent.js";
import { useBreath } from "../ui/breath.js";
import { Button } from "../ui/Button.js";
import { RingMeter } from "../ui/RingMeter.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useEscapeDismiss, useTip } from "../ui/useTip.js";
import { toolName } from "./rail-tools.js";
import { ToolTip } from "./ToolTip.js";

export interface RailToolProps {
  readonly cliId: AiCliId;
  readonly usage: UsageReport | undefined;
  readonly issue: CliIssue | undefined;
  /** The engine's check of this tool; absent until the setup loads. */
  readonly health: CliHealth | undefined;
  /** The agents working on this tool now. */
  readonly running: readonly string[];
  /** The setup's agents, to name the ones in the tooltip's Today items. */
  readonly agents: readonly AgentSummary[];
  readonly now: number;
  readonly onInsights: ((tool: AiCliId) => void) | undefined;
  /** This tool's tooltip opened (true) or closed (false). */
  readonly onTip: (cliId: AiCliId, shown: boolean) => void;
  /** The tool whose tooltip opened last; any other tool's open tooltip closes. */
  readonly lastOpened: AiCliId | undefined;
}

export function RailTool({ cliId, usage, issue, health, running, agents, now, onInsights, onTip, lastOpened }: RailToolProps) {
  const tip = useTip((shown) => onTip(cliId, shown));
  useEscapeDismiss(tip.open, tip.dismiss);
  // Another tool's tooltip opened: this one closes at once, so two never show together.
  const { open, dismiss } = tip;
  useEffect(() => {
    if (open && lastOpened !== undefined && lastOpened !== cliId) dismiss();
  }, [open, lastOpened, cliId, dismiss]);
  // A tool that leaves the rail while its tooltip shows no longer holds the usage open.
  useEffect(() => () => onTip(cliId, false), [cliId, onTip]);
  const tipId = useId();
  const anchor = `--tool-${tipId.replace(/[^a-zA-Z0-9]/g, "")}`;
  const breath = useBreath(running.length > 0);
  const plan = usage?.clis.find((entry) => entry.cliId === cliId);
  const ring = ringOf(cliId, plan, issue, usage, now);
  const breathing = running.length > 0;
  const level = ring.kind === "reading" ? ring.level : undefined;
  const mark = level === undefined ? undefined : LEVEL_MARK[level];
  return (
    <div className="rail-tool-wrap" {...tip.triggers}>
      <Button
        variant="plain"
        className="rail-button rail-tool"
        aria-label={toolName(cliId, ring, running, plan, now)}
        style={{ anchorName: anchor } as CSSProperties}
        onClick={() => {
          tip.dismiss();
          onInsights?.(cliId);
        }}
      >
        <RingMeter percent={ring.kind === "reading" ? ring.percent : undefined} tone={level === undefined ? "pass" : LEVEL_TONE[level]} />
        <span className="rail-tool-mark" data-breathe={breathing || undefined} style={breathing ? breath : undefined}>
          <BackendMark cliId={cliId} size={16} />
        </span>
        {mark !== undefined && <Badge count={1} tone="fail" symbol={mark} />}
        {breathing && <span className="rail-tool-dot" aria-hidden="true" />}
      </Button>
      {tip.open && (
        <Tooltip id={tipId} anchor={anchor} className="tool-tip">
          <ToolTip cliId={cliId} ring={ring} plan={plan} today={usage?.today.find((entry) => entry.cliId === cliId)} agents={agents} health={health} issue={issue} running={running} now={now} />
        </Tooltip>
      )}
    </div>
  );
}
