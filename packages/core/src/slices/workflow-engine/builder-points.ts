// The warning lines a step's agent wrote about its own change, for the reviewer that reads the
// change: its HEADLINE line and its POINT lines as the card shows them (the stored, cut lines),
// and nothing else from its reply.
import type { StepId, StoredItem, WorkflowStepDef } from "../../kernel/schemas/index.js";

/**
 * The text of the `builder's points` block: one section for each reviewed step, in workflow order,
 * from that step's last ended attempt (the one that wrote the tree under review), under a line that
 * names the step. A step whose last attempt has no headline block (`first_lines`), a reviewer's
 * reply, or no reply gives nothing: the points of an older attempt are never sent. A step in
 * `skip` gives nothing. `morePoints` becomes one fixed line. Undefined when no section is left.
 */
export function builderPointsBlock(item: StoredItem, reviewed: readonly WorkflowStepDef[], skip: ReadonlySet<StepId> = new Set()): string | undefined {
  const sections: string[] = [];
  for (const def of reviewed) {
    if (skip.has(def.id)) continue;
    const attempts = item.steps.find((step) => step.id === def.id)?.attempts.filter((attempt) => attempt.endedAt !== undefined) ?? [];
    const last = attempts.reduce<(typeof attempts)[number] | undefined>((found, attempt) => (found === undefined || attempt.endedAt! >= found.endedAt! ? attempt : found), undefined);
    const said = last?.said;
    if (said === undefined || said.source !== "headline" || said.review !== undefined) continue;
    const more = said.morePoints > 0 ? [`${said.morePoints} more ${said.morePoints === 1 ? "point" : "points"} not shown`] : [];
    sections.push([`Step ${def.name}:`, `HEADLINE: ${said.headline}`, ...said.points.map((point) => `POINT: ${point}`), ...more].join("\n"));
  }
  return sections.length === 0 ? undefined : sections.join("\n\n");
}
