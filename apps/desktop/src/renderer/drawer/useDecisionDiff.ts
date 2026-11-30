// The change an open decision asks you to approve, as the Diff tab and the Needs you row show it.
import type { Decision, FlagKind } from "@tokama/core";
import { useEffect, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import type { DiffState } from "../ui/DiffView.js";

const LOADING: DiffState = { kind: "loading" };

/**
 * The change of an open decision, asked for again when the decision changes. An answer is kept
 * with the decision it is for, so a newer question never shows an older change, not even for one
 * frame. With a `flag`, only the files that flag counts (and its flagged lines); the unfiltered
 * change stays the one that says how many files there are, so a flag is asked for with its own call.
 */
export function useDecisionDiff(bridge: TokamaBridge, itemId: string, decision: Decision | undefined, flag?: FlagKind): DiffState | undefined {
  const [answer, setAnswer] = useState<{ readonly for: string; readonly state: DiffState } | undefined>(undefined);
  const decisionId = decision?.hasDiff === true ? decision.id : undefined;
  const key = decisionId === undefined ? undefined : `${decisionId}\n${flag ?? ""}`;
  useEffect(() => {
    if (decisionId === undefined || key === undefined) return;
    let current = true;
    void bridge
      .query({ type: "decision_diff", itemId, decisionId, ...(flag !== undefined && { flag }) })
      .then((reply) => {
        if (current) setAnswer({ for: key, state: reply.ok ? { kind: "loaded", diff: reply.data } : { kind: "failed", message: reply.error.message } });
      })
      .catch((cause: unknown) => {
        if (current) setAnswer({ for: key, state: { kind: "failed", message: String(cause) } });
      });
    return () => {
      current = false;
    };
  }, [bridge, itemId, decisionId, flag, key]);
  if (key === undefined) return undefined;
  return answer?.for === key ? answer.state : LOADING;
}
