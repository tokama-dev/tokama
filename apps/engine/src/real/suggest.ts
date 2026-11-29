// Which workflow New work suggests for the text being typed.
import { looksLikeQuestion, type WorkflowRef } from "@tokama/core";

const ASK = "builtin/ask" as WorkflowRef;

export interface Suggestion {
  readonly workflowId: WorkflowRef | null;
  readonly reason?: "question";
}

/** The only workflow that can start, when there is exactly one; else Ask for a question, when it can start; else none. */
export function suggestFrom(startable: readonly WorkflowRef[], text: string): Suggestion {
  if (startable.length === 1) return { workflowId: startable[0]! };
  if (startable.includes(ASK) && looksLikeQuestion(text)) return { workflowId: ASK, reason: "question" };
  return { workflowId: null };
}
