import { describe, expect, it } from "vitest";
import { BUILDER_POINTS_RULE } from "./headline.js";
import { VERDICT_RULE } from "./verdict.js";
import { edits, fakeRuntime, says } from "./testing/fake-runtime.js";
import { engine, FIXED, QUIET_CHECKED, SLOW, start, useRunLoopFixture, workflow } from "./testing/run-loop-fixture.js";

// The Reviewer never sees the Builder's reply, so a doubt the Builder wrote about its own change
// reached no one. The headline and POINT lines go to the Reviewer as a data block, with a rule that
// is sent only with the block.

useRunLoopFixture();

const BUILD_REVIEW = () => workflow([QUIET_CHECKED, { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" }]);

async function reviewPrompt(buildReply: string) {
  const builder = fakeRuntime([edits(FIXED, buildReply)]);
  const reviewer = fakeRuntime([says("Fine.\nHEADLINE: Ok.\nVERDICT: approve")]);
  await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), BUILD_REVIEW());
  return reviewer.calls[0]!.request.prompt;
}

describe("run loop: the builder's points reach the reviewer", () => {
  it("a Build attempt with a headline and points gives the Reviewer a builder's points block with those lines word for word, and the rule", SLOW, async () => {
    const prompt = await reviewPrompt("Body text only the builder wrote.\nHEADLINE: Hid the file count on read-only items.\nPOINT: Review-code rows no longer show N files changed.\nPOINT: Not run on Linux.\nREAD: no");
    expect(prompt).toContain(`name="builder's points"`);
    expect(prompt).toContain("HEADLINE: Hid the file count on read-only items.\nPOINT: Review-code rows no longer show N files changed.\nPOINT: Not run on Linux.\n");
    expect(prompt).not.toContain("Body text only the builder wrote.");
    expect(prompt).not.toContain("READ: no");
    expect(prompt).toContain(BUILDER_POINTS_RULE);
    expect(prompt.indexOf(BUILDER_POINTS_RULE)).toBeLessThan(prompt.indexOf(VERDICT_RULE.trim()));
  });

  it("a Build attempt with no headline block adds neither the block nor the rule", SLOW, async () => {
    const prompt = await reviewPrompt("Done, nothing else to say.");
    expect(prompt).not.toContain(`name="builder's points"`);
    expect(prompt).not.toContain(BUILDER_POINTS_RULE);
  });
});
