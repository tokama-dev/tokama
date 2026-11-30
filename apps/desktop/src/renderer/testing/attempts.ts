// A done item that ran Build three times and Review twice: the first run failed its checks, the
// second passed them, the reviewer asked for one change, and the third kept the work whole. Plain
// literals cast to the engine types, for the attempts view and its block.
import type { ItemRecord, ItemUsage } from "@tokama/core";

const MIN = 60_000;
const said = (headline: string, over: Record<string, unknown> = {}) => ({ source: "headline", headline, points: [], morePoints: 0, bodyBytes: 90, ...over });
const check = (command: string, passed: boolean) => ({ command, passed, exitCode: passed ? 0 : 1 });

const ALL_PASS = [check("pnpm typecheck", true), check("pnpm lint", true), check("pnpm test", true)];

export const wholeItem = {
  schemaVersion: 1,
  id: "item_1a2b3c4d-0040-4a1b-8c1d-000000000040",
  kind: "task",
  workflowId: "builtin/plan-and-build",
  title: "Keep the write-up button filled",
  text: "",
  repoIds: ["orders-api"],
  privacy: "local_and_cloud",
  state: "done",
  createdAt: 1_760_000_000_000,
  outcome: { kind: "done", commits: [{ repoId: "orders-api", commit: "3f2a9c1d4e5f60718293a4b5c6d7e8f901234567", branch: "tokama/0b9f3c1e" }] },
  change: { files: 5, added: 55, removed: 10 },
  steps: [
    {
      name: "Plan",
      stage: "working",
      state: "passed",
      agentId: "architect",
      data: "repo-and-diff",
      doneWhen: "you approve",
      attempts: [{ attempt: 1, startedAt: 1_000, durationMs: 1 * MIN, result: "passed", why: "first", said: said("A plan with 2 choices."), delta: { files: 0, added: 0, removed: 0 }, checks: [] }],
    },
    {
      name: "Build",
      stage: "working",
      state: "passed",
      agentId: "local-builder",
      data: "none",
      doneWhen: "checks pass",
      maxAttempts: 3,
      attempts: [
        {
          attempt: 1,
          startedAt: 2_000,
          durationMs: 5 * MIN,
          result: "failed",
          why: "first",
          said: said("Added the state mark to the Finish line, with tests."),
          delta: { files: 5, added: 48, removed: 10 },
          checks: [check("pnpm typecheck", false), check("pnpm lint", true)],
        },
        {
          attempt: 2,
          startedAt: 3_000,
          durationMs: 3 * MIN,
          result: "passed",
          why: "checks_failed",
          said: said("The Finish line shows its state mark.", { since: "Fixed the type error in finish-view.test.ts." }),
          delta: { files: 1, added: 3, removed: 2 },
          checks: ALL_PASS,
        },
        {
          attempt: 3,
          startedAt: 5_000,
          durationMs: 3 * MIN,
          result: "passed",
          why: "changes_requested",
          said: said("The Finish line shows its state mark and the write-up button stays filled.", { since: "Kept the write-up button filled; one test added." }),
          delta: { files: 2, added: 7, removed: 3 },
          checks: ALL_PASS,
        },
      ],
    },
    {
      name: "Review",
      stage: "review",
      state: "passed",
      agentId: "reviewer",
      data: "repo-and-diff",
      doneWhen: "reviewer approves",
      attempts: [
        { attempt: 1, startedAt: 4_000, durationMs: 1 * MIN, result: "failed", why: "first", said: said("One change is needed.", { review: { mustFix: [{ what: "the write-up button loses its fill" }], moreMustFix: 0 } }), checks: [] },
        { attempt: 2, startedAt: 6_000, durationMs: 1 * MIN, result: "passed", why: "first", said: said("Approved."), checks: [] },
      ],
    },
  ],
} as unknown as ItemRecord;

/** 42 % of the item's tokens went to the attempts that ran Build again. */
export const retryUsage = { tokens: 120_000, retries: [{ stepIndex: 1, attempts: [2, 3], tokensPercent: 42, failingCheck: "pnpm typecheck" }] } as unknown as ItemUsage;
