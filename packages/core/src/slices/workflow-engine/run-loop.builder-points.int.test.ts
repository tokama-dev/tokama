import { describe, expect, it } from "vitest";
import type { Agent } from "../config/index.js";
import { BUILDER_POINTS_RULE } from "./headline.js";
import { VERDICT_RULE } from "./verdict.js";
import { edits, fakeRuntime, says } from "./testing/fake-runtime.js";
import { agent, AGENTS, engine, FIXED, NORTHWIND_LOGS, northwindLogs, QUIET_CHECKED, repo, SLOW, start, useRunLoopFixture, withMcp, workflow } from "./testing/run-loop-fixture.js";

// The Reviewer never sees the Builder's reply, so a doubt the Builder wrote about its own change
// reached no one. The headline and POINT lines of each reviewed step go to the Reviewer as a data
// block, with a rule that is sent only with the block.

useRunLoopFixture();

const REVIEW = { id: "review", agentId: "reviewer", doneWhen: "reviewer approves" };
const BUILD_REVIEW = () => workflow([QUIET_CHECKED, REVIEW]);
const APPROVE = "Fine.\nHEADLINE: Ok.\nVERDICT: approve";
const CHANGES = "Bad.\nHEADLINE: Not ok.\nMUST: app.txt:1 | The count is hidden.\nVERDICT: changes";
const NAME = `name="builder's points"`;

async function reviewPrompt(buildReply: string) {
  const builder = fakeRuntime([edits(FIXED, buildReply)]);
  const reviewer = fakeRuntime([says(APPROVE)]);
  await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), BUILD_REVIEW());
  return reviewer.calls[0]!.request.prompt;
}

describe("run loop: the builder's points reach the reviewer", () => {
  it("a Build attempt with a headline and points gives the Reviewer a builder's points block naming the step, with those lines and the rule", SLOW, async () => {
    const prompt = await reviewPrompt("Body text only the builder wrote.\nHEADLINE: Hid the file count on read-only items.\nPOINT: Review-code rows no longer show N files changed.\nPOINT: Not run on Linux.\nREAD: no");
    expect(prompt).toContain(NAME);
    expect(prompt).toContain("Step build:\nHEADLINE: Hid the file count on read-only items.\nPOINT: Review-code rows no longer show N files changed.\nPOINT: Not run on Linux.\n");
    expect(prompt).not.toContain("Body text only the builder wrote.");
    expect(prompt).not.toContain("READ: no");
    expect(prompt).toContain(BUILDER_POINTS_RULE);
    expect(prompt.indexOf(BUILDER_POINTS_RULE)).toBeLessThan(prompt.indexOf(VERDICT_RULE.trim()));
  });

  it("a Build attempt with no headline block adds neither the block nor the rule", SLOW, async () => {
    const prompt = await reviewPrompt("Done, nothing else to say.");
    expect(prompt).not.toContain(NAME);
    expect(prompt).not.toContain(BUILDER_POINTS_RULE);
  });

  it("a point that holds a token is sent with the token scrubbed", SLOW, async () => {
    const prompt = await reviewPrompt("Body.\nHEADLINE: Fixed.\nPOINT: I used ghp_abcdefghijklmnopqrstuvwxyz0123456789 to read it.");
    expect(prompt).toContain(NAME);
    expect(prompt).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("a rework whose reply has no headline block sends nothing: the points of the first attempt are not sent again", SLOW, async () => {
    const builder = fakeRuntime([edits(FIXED, "Body.\nHEADLINE: First build.\nPOINT: The count is hidden on read-only items."), edits({ "app.txt": "fixed\nmore\n" }, "I fixed the count. Nothing else to say.")]);
    const reviewer = fakeRuntime([says(CHANGES), says(APPROVE)]);
    await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), workflow([QUIET_CHECKED, { ...REVIEW, ifChangesRequested: { action: "back", stepId: "build" }, maxAttempts: 3 }]));
    expect(reviewer.calls).toHaveLength(2);
    expect(reviewer.calls[0]!.request.prompt).toContain("POINT: The count is hidden on read-only items.");
    expect(reviewer.calls[1]!.request.prompt).not.toContain("The count is hidden on read-only items.");
    expect(reviewer.calls[1]!.request.prompt).not.toContain(NAME);
    expect(reviewer.calls[1]!.request.prompt).not.toContain(BUILDER_POINTS_RULE);
  });

  it("two reviewed steps give one section each, named by step", SLOW, async () => {
    const builder = fakeRuntime([edits({ "t.txt": "x\n" }, "Body.\nHEADLINE: Tests added.\nPOINT: Tests doubt."), edits(FIXED, "Body.\nHEADLINE: Built.\nPOINT: Build doubt: the count is hidden.")]);
    const reviewer = fakeRuntime([says(APPROVE)]);
    await start(engine(builder, { runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), workflow([{ id: "tests" }, QUIET_CHECKED, REVIEW]));
    const prompt = reviewer.calls[0]!.request.prompt;
    expect(prompt).toContain("Step tests:\nHEADLINE: Tests added.\nPOINT: Tests doubt.\n\nStep build:\nHEADLINE: Built.\nPOINT: Build doubt: the count is hidden.\n");
  });

  it("a cloud reviewer on a summary-after-approval rule gets neither the block nor the rule: the call is refused and nothing is sent", SLOW, async () => {
    const agents: Record<string, Agent> = { ...AGENTS, reviewer: { ...agent("reviewer", false), cliId: "claude-code" } };
    const builder = fakeRuntime([edits(FIXED, "Body.\nHEADLINE: Fixed.\nPOINT: A doubt.")]);
    const reviewer = fakeRuntime([says(APPROVE)]);
    await start(engine(builder, { agent: (_repo, id) => agents[id], runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), workflow([QUIET_CHECKED, { ...REVIEW, data: "summary-after-approval" }]));
    expect(reviewer.calls).toHaveLength(0);
  });

  describe("a step that has results from a connection", () => {
    const agents: Record<string, Agent> = { ...AGENTS, builder: withMcp(AGENTS["builder"]!), reviewer: { ...agent("reviewer", false), cliId: "claude-code" } };
    const flow = () => workflow([{ ...QUIET_CHECKED, connections: [{ connectionId: "northwind-logs", access: "query" }] }, { ...REVIEW, data: "repo-and-diff" }], { uses: { repos: { picked: "edit", named: [] }, connections: [{ connectionId: "northwind-logs", access: "query" }] } });
    const said = "Body.\nHEADLINE: Fixed the null total that customer 4411 hit.\nPOINT: The logs show 212 more orders with the same fault.";

    it("reaches a cloud reviewer like any other step while the connection's Local AI only switch is off", SLOW, async () => {
      const builder = fakeRuntime([edits(FIXED, said)]);
      const reviewer = fakeRuntime([says(APPROVE)]);
      await start(engine(builder, { connections: NORTHWIND_LOGS, agent: (_repo, id) => agents[id], runtime: (a) => (a.id === "reviewer" ? reviewer : builder) }), flow());
      expect(reviewer.calls).toHaveLength(1);
      expect(reviewer.calls[0]!.request.prompt).toContain("212 more orders");
      expect(reviewer.calls[0]!.request.prompt).toContain(NAME);
    });

    it("does not start with a cloud reviewer while the switch is on: the reviewer gets the notes block, which can carry the step's words", SLOW, async () => {
      const builder = fakeRuntime([edits(FIXED, said)]);
      const reviewer = fakeRuntime([says(APPROVE)]);
      const loop = engine(builder, { connections: northwindLogs(true), agent: (_repo, id) => agents[id], runtime: (a) => (a.id === "reviewer" ? reviewer : builder) });
      const started = await loop.startItem({ workflow: flow(), repoId: repo.id, text: "Fix the app\nIt is broken." });
      expect(started).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining("'Northwind logs' is set to Local AI only, and the step 'review' runs on") } });
      expect(builder.calls).toHaveLength(0);
      expect(reviewer.calls).toHaveLength(0);
    });
  });
});
