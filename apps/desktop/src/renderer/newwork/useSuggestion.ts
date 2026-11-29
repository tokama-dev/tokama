// The workflow the engine suggests for the text being typed. The query waits for a pause in
// typing; blank text asks nothing and clears the suggestion; a reply for text that has changed
// since is dropped; an error clears the suggestion. Each suggestion is stored with the text it
// was asked for and is `fresh` only while that text is the current text: until the next reply the
// old workflow can still be shown, but not started with.
import { useEffect, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";

export const SUGGEST_DELAY_MS = 250;

export interface Suggestion {
  readonly workflowId: string;
  /** The suggestion was made for the text as it is now. */
  readonly fresh: boolean;
  /** Set when the text is why the workflow is suggested: it reads like a question. */
  readonly reason?: "question";
}

export function useSuggestion(bridge: TokamaBridge, text: string, delayMs = SUGGEST_DELAY_MS): Suggestion | undefined {
  const [suggested, setSuggested] = useState<{ readonly text: string; readonly workflowId: string; readonly reason?: "question" } | undefined>(undefined);
  const asked = text.trim();
  useEffect(() => {
    if (asked === "") {
      setSuggested(undefined);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void bridge
        .query({ type: "suggest_workflow", text: asked })
        .then((reply) => {
          if (current) setSuggested(reply.ok && reply.data.workflowId !== null ? { text: asked, workflowId: reply.data.workflowId, ...(reply.data.reason !== undefined && { reason: reply.data.reason }) } : undefined);
        })
        .catch(() => {
          if (current) setSuggested(undefined);
        });
    }, delayMs);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [bridge, asked, delayMs]);
  return asked === "" || suggested === undefined ? undefined : { workflowId: suggested.workflowId, fresh: suggested.text === asked, ...(suggested.reason !== undefined && { reason: suggested.reason }) };
}
