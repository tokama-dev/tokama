// Where an attempt keeps its files, relative to the item's folder, and what its transcript
// looks like on disk. The run loop writes the files; restart recovery reads the transcript size.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { StepId } from "../../kernel/schemas/index.js";

export const TRANSCRIPT_FILE = "transcript.txt";

/** The attempt's folder, with "/" separators, relative to the item's folder. */
export const attemptDir = (stepId: StepId, attempt: number): string => `attempts/${stepId}-${attempt}`;

/** The size of the attempt's transcript file, or undefined when the attempt saved none. */
export function transcriptBytes(itemDir: string, stepId: StepId, attempt: number): number | undefined {
  try {
    const stat = lstatSync(join(itemDir, ...attemptDir(stepId, attempt).split("/"), TRANSCRIPT_FILE));
    return stat.isFile() ? stat.size : undefined;
  } catch {
    // No such file: the attempt saved no transcript.
    return undefined;
  }
}

/** The two fields an ended attempt records about its transcript. */
export function transcriptFields(itemDir: string, stepId: StepId, attempt: number): { transcriptSaved: boolean; transcriptBytes?: number } {
  const bytes = transcriptBytes(itemDir, stepId, attempt);
  return { transcriptSaved: bytes !== undefined, ...(bytes !== undefined && { transcriptBytes: bytes }) };
}
