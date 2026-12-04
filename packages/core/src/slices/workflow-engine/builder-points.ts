// The warning lines a builder wrote about its own change, for the reviewer that reads the change:
// its HEADLINE line and its POINT lines, word for word, and nothing else from its reply.
import type { StoredItem, WorkflowStepDef } from "../../kernel/schemas/index.js";

/**
 * The text of the `builder's points` block: the headline and the points of the latest ended attempt
 * of a step in `reviewed` that wrote a headline block. A reply with no headline block (`first_lines`),
 * a reviewer's reply and a step that wrote neither a headline nor points give nothing. Undefined then.
 */
export function builderPointsBlock(item: StoredItem, reviewed: readonly WorkflowStepDef[]): string | undefined {
  const ids = new Set(reviewed.map((def) => def.id as string));
  let latest: { endedAt: number; headline: string; points: readonly string[] } | undefined;
  for (const step of item.steps) {
    if (!ids.has(step.id)) continue;
    for (const attempt of step.attempts) {
      const said = attempt.said;
      if (attempt.endedAt === undefined || said === undefined || said.source !== "headline" || said.review !== undefined) continue;
      if (latest === undefined || attempt.endedAt >= latest.endedAt) latest = { endedAt: attempt.endedAt, headline: said.headline, points: said.points };
    }
  }
  if (latest === undefined) return undefined;
  return [`HEADLINE: ${latest.headline}`, ...latest.points.map((point) => `POINT: ${point}`)].join("\n");
}
