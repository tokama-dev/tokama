import { describe, expect, it } from "vitest";
import type { StepId, StoredItem, WorkflowStepDef } from "../../kernel/schemas/index.js";
import { builderPointsBlock } from "./builder-points.js";

const def = (id: string) => ({ id, name: `${id} step` }) as unknown as WorkflowStepDef;
const said = (over: Record<string, unknown>) => ({ source: "headline", headline: "Fixed the title.", points: [], morePoints: 0, bodyBytes: 0, ...over });
const itemOf = (steps: Record<string, { endedAt?: number; said?: unknown }[]>) => ({ steps: Object.entries(steps).map(([id, attempts]) => ({ id, attempts })) }) as unknown as StoredItem;

describe("builderPointsBlock", () => {
  it("names the step, then the headline and every point as stored, one per line", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({ points: ["Quote items may lose their count.", "The migration is not run."] }) }] });
    expect(builderPointsBlock(item, [def("build")])).toBe("Step build step:\nHEADLINE: Fixed the title.\nPOINT: Quote items may lose their count.\nPOINT: The migration is not run.");
  });

  it("holds the headline alone when the step wrote no point", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({}) }] }), [def("build")])).toBe("Step build step:\nHEADLINE: Fixed the title.");
  });

  it("says \"1 more point\" for one point not shown", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({ points: ["One."], morePoints: 1 }) }] }), [def("build")])).toBe("Step build step:\nHEADLINE: Fixed the title.\nPOINT: One.\n1 more point not shown");
  });

  it("says how many points were not carried, in one fixed line", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({ points: ["One."], morePoints: 2 }) }] }), [def("build")])).toBe("Step build step:\nHEADLINE: Fixed the title.\nPOINT: One.\n2 more points not shown");
  });

  it("takes the last ended attempt of a step", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({ headline: "First." }) }, { endedAt: 9, said: said({ headline: "Second." }) }, { said: said({ headline: "Running." }) }] });
    expect(builderPointsBlock(item, [def("build")])).toBe("Step build step:\nHEADLINE: Second.");
  });

  it("sends nothing for a step whose last attempt has no headline block, never the points of an older attempt (a rework)", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({ points: ["Old doubt."] }) }, { endedAt: 9, said: said({ source: "first_lines" }) }] });
    expect(builderPointsBlock(item, [def("build")])).toBeUndefined();
  });

  it("gives one section for each reviewed step in workflow order, a step with nothing leaves no section", () => {
    const item = itemOf({
      plan: [{ endedAt: 3, said: said({ headline: "Plan.", points: ["Plan doubt."] }) }],
      build: [{ endedAt: 5, said: said({ source: "first_lines" }) }],
      tests: [{ endedAt: 7, said: said({ headline: "Tests added." }) }],
    });
    expect(builderPointsBlock(item, [def("plan"), def("build"), def("tests")])).toBe("Step plan step:\nHEADLINE: Plan.\nPOINT: Plan doubt.\n\nStep tests step:\nHEADLINE: Tests added.");
  });

  it("leaves out the steps in skip", () => {
    const item = itemOf({ build: [{ endedAt: 5, said: said({}) }], tests: [{ endedAt: 7, said: said({ headline: "Tests added." }) }] });
    expect(builderPointsBlock(item, [def("build"), def("tests")], new Set(["build" as StepId]))).toBe("Step tests step:\nHEADLINE: Tests added.");
    expect(builderPointsBlock(item, [def("build")], new Set(["build" as StepId]))).toBeUndefined();
  });

  it("gives nothing for a reviewer's reply, a step that is not reviewed, or no reply", () => {
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5, said: said({ review: [] }) }] }), [def("build")])).toBeUndefined();
    expect(builderPointsBlock(itemOf({ other: [{ endedAt: 5, said: said({}) }] }), [def("build")])).toBeUndefined();
    expect(builderPointsBlock(itemOf({ build: [{ endedAt: 5 }] }), [def("build")])).toBeUndefined();
  });
});
