// The reviewer's verdict: the last non-empty line of its last message must be
// `VERDICT: approve` or `VERDICT: changes` (the label in any of the three common cases). Anything else is no verdict, which the run loop treats
// as a run failure: a reviewer that cannot follow the format has not reviewed.
import { extraLabelOf, isBlockLine } from "./headline.js";

export type Verdict = "approve" | "changes";

/** Added to a `reviewer approves` step's instructions. */
export const VERDICT_RULE = `

End your reply with one line that is exactly \`VERDICT: approve\` if the change is ready, or exactly \`VERDICT: changes\` if it needs changes. Put the changes you ask for above that line.`;

// A terse reviewer writes the line in its own way: a list mark, bold or code marks around it, no
// space after the colon, a capitalized word, a full stop at the end. The label is `VERDICT`,
// `Verdict` or `verdict`, and the word after the colon `approve` or `changes` (`Approve` too, not
// `APPROVE`); nothing else may follow it on the line. A quote mark (`>`) is not accepted: a verdict
// quoted from a helper's report is not the reviewer's own.
const MARKS = "(?:\\*\\*|__|`)*";
const LEAD = `^(?:[-*]\\s+)*${MARKS}\\s*(?:VERDICT|Verdict|verdict)${MARKS}\\s*:`;
const WORD = "(?:approve|Approve|changes|Changes)";
/** The start of a verdict line that names `approve` or `changes`, in the forms above. */
export const VERDICT_START = new RegExp(`${LEAD}\\s*${MARKS}\\s*${WORD}\\b`);
const LINE = new RegExp(`${LEAD}\\s*${MARKS}\\s*(${WORD})${MARKS}[.!]?${MARKS}$`);
// The edge of a code fence, as a block written inside one leaves it.
const FENCE = /^(?:`{3,}|~{3,})[\w+-]*$/;

// A reviewer that writes its headline block, or its MUST or NOTE lines, below the verdict line has still given its verdict.
export function parseVerdict(lastMessage: string): Verdict | undefined {
  const lines = lastMessage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  while (lines.length > 0 && (isBlockLine(lines.at(-1)!) || ["MUST", "NOTE"].includes(extraLabelOf(lines.at(-1)!)?.label ?? "") || FENCE.test(lines.at(-1)!))) lines.pop();
  const last = lines.at(-1);
  const match = last === undefined ? null : LINE.exec(last);
  if (match === null) return undefined;
  return match[1]!.toLowerCase() as Verdict;
}
