// The fact after an item's time in its header: what the item used. On a plan it is the part of the
// weekly limit it took ("~1.2% of weekly limit"; with two tools, one fact each, never added);
// with an API key, the real cost. Its tokens always follow, so every tool shows the same fact. Never
// an estimated dollar figure on a plan. Nothing for an item with no recorded calls.
import type { AiCliId, ItemUsage } from "@tokama/core";
import { formatCost, formatTokens, limitShare } from "../insights/usage-model.js";
import { ToolMark } from "../ui/agent.js";

/** The facts to show, in order; each names its tool only when there are several. */
export function usageFacts(usage: ItemUsage): readonly { readonly text: string; readonly cliId?: AiCliId }[] {
  const shares = usage.shares ?? [];
  // An item that ran on a plan tool and on one billed per use has both: the share and the cost.
  const cost = usage.costUsd === undefined ? [] : [{ text: formatCost(usage.costUsd, usage.costEstimated) }];
  const parts =
    shares.length === 1 && cost.length === 0
      ? [{ text: `${limitShare(shares[0]!.sharePercent)} of weekly limit` }]
      : shares.map((share) => ({ text: `${limitShare(share.sharePercent)} of weekly limit`, cliId: share.cliId }));
  // The tokens come last in every case, so a tool with no share (Codex CLI) and one with a share read alike.
  const tokens = usage.tokens > 0 ? [{ text: `${formatTokens(usage.tokens)} tokens` }] : [];
  return [...parts, ...cost, ...tokens];
}

export function UsageFact({ usage }: { readonly usage: ItemUsage | undefined }) {
  if (usage === undefined) return null;
  return (
    <>
      {usageFacts(usage).map((fact, index) => (
        <span key={`${fact.cliId ?? ""}:${index}`}className="drawer-position mono usage-fact">
          {" · "}
          {fact.cliId !== undefined && <ToolMark cliId={fact.cliId} />} {fact.text}
        </span>
      ))}
    </>
  );
}
