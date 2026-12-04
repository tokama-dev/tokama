import { describe, expect, it } from "vitest";
import type { StoredItem, WorkflowStepDef } from "../../kernel/schemas/index.js";
import { builderPointsBlock } from "./builder-points.js";

const def = (id: string) => ({ id }) as unknown as WorkflowStepDef;
const said = (over: Record<string, unknown>) => ({ source: "headline", headline: "Fixed the title.", points: [], morePoints: 0, bodyBytes: 0, ...over });
const itemOf = (steps: Record<string, { endedAt?: number; said?: unknown }[]>) => ({ steps: Object.entries(steps).map(([id, attempts]) => ({ id, attempts })) }) as unknown as StoredItem;

describe("builderPointsBlock", () => {
  it("holds the headline and every point word for word, one per line", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({ points: ["Quote items may lose their count.", "The migration is not run."] }) }] });
    expect(builderPointsBlock(item, [def("build")])).toBe("HEADLINE: Fixed the title.\nPOINT: Quote items may lose their count.\nPOINT: The migration is not run.");
  });

  it("holds the headline alone when the builder wrote no point", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({}) }] }), [def("build")])).toBe("HEADLINE: Fixed the title.");
  });

  it("takes the latest ended attempt", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({ headline: "First." }) }, { endedAt: 9, said: said({ headline: "Second." }) }, { said: said({ headline: "Running." }) }] });
    expect(builderPointsBlock(item, [def("build")])).toBe("HEADLINE: Second.");
  });

  it("gives nothing for a reply with no headline block, a reviewer's reply, a step that is not reviewed, or no reply", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({ source: "first_lines" }) }] }), [def("build")])).toBeUndefined();
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({ review: [] }) }] }), [def("build")])).toBeUndefined();
    expect(builderPointsBlock(itemOf({ other: [{ endedAt: 5, said: said({}) }] }), [def("build")])).toBeUndefined();
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5 }] }), [def("build")])).toBeUndefined();
  });
});
