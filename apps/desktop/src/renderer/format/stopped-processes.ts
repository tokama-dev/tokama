// The sentence that says Tokama stopped processes a step left running, in the words every screen
// uses: "Stopped 2 processes this step left running (java, node)". Names are program file names;
// at most three are shown, then "and N more". When no name could be read there are no brackets.

/** How many names the sentence shows before it says "and N more". */
const SHOWN_NAMES = 3;

/** What one sweep or several stopped: how many processes, and the program names that could be read. */
export interface StoppedCount {
  readonly count: number;
  readonly names: readonly string[];
}

/** "2 processes this step left running (java, node)": the part every sentence shares. `what` is the thing that left them. */
function fact({ count, names }: StoppedCount, what: "step" | "command"): string {
  const shown = names.slice(0, SHOWN_NAMES).join(", ");
  const more = names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : "";
  const list = names.length === 0 ? "" : ` (${shown}${more})`;
  return `${count} ${count === 1 ? "process" : "processes"} this ${what} left running${list}`;
}

/** "Stopped 2 processes this step left running (java, node)". */
export const stoppedLine = (count: number, names: readonly string[], what: "step" | "command"): string => `Stopped ${fact({ count, names }, what)}`;

/** "Tokama stopped 2 processes this step left running (java, node)": the Log tab's line, which a time comes before. */
export const tokamaStoppedLine = (count: number, names: readonly string[]): string => `Tokama stopped ${fact({ count, names }, "step")}`;

/** Several entries as one: the counts added, each name once in the order found. Undefined when there are none. */
export function sumStopped(entries: readonly StoppedCount[]): StoppedCount | undefined {
  if (entries.length === 0) return undefined;
  return { count: entries.reduce((sum, entry) => sum + entry.count, 0), names: [...new Set(entries.flatMap((entry) => entry.names))] };
}
