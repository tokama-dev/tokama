import { describe, expect, it } from "vitest";
import { createGit } from "../../kernel/git/index.js";
import type { ProcessRunner } from "../../kernel/process/index.js";
import { BUILD_CHECKED, engine, FIXED, item, runner, SLOW, start, useRunLoopFixture, workflow } from "./testing/run-loop-fixture.js";
import { edits, fakeRuntime } from "./testing/fake-runtime.js";

// One canonical attempt (start, an edit, the checks, the commit snapshot) on a runner that counts
// git processes. Each spawn costs real time, most of all on a CI runner that is bound by process
// starts, so the number of git processes per attempt is held under a fixed budget.

useRunLoopFixture();

/**
 * The most git processes the canonical attempt may start: 79 are counted today (162 before the probe was cached, 107 before the git calls were cut, 93 before the marker files were listed once), plus a margin of 3.
 * Three of the 79 read replace refs at Start and after setup (90 before). Two of the 79 are `cat-file`, one per recorded tree: every object the diff reads is hashed before a question about a tree and before a commit.
 * The diffs of the card run on the private object folder of that check (a view): the same processes, so the count does not rise.
 */
const GIT_SPAWN_BUDGET = 82;

/** The most config probes (`--show-scope`) of that attempt: 2 are counted, one in the repo and one in the new worktree after its push block. A cache that stops working shows here first. */
const PROBE_BUDGET = 2;

describe("run loop: git spawns per attempt", () => {
  it("a canonical attempt starts no more git processes than the budget", SLOW, async () => {
    const spawned: string[] = [];
    let probes = 0;
    const counting: ProcessRunner = {
      run: (request) => {
        if ("argv" in request.command) {
          const argv = request.command.argv;
          // The subcommand is the first word that is no option and no option value (`-c <setting>`, `--work-tree <dir>`).
          const rest = argv.slice(1).filter((arg, i, all) => !arg.startsWith("-") && all[i - 1] !== "-c" && all[i - 1] !== "--work-tree");
          spawned.push(rest[0] ?? "");
          if (argv.includes("--show-scope")) probes++;
        }
        return runner.run(request);
      },
    };
    const loop = engine(fakeRuntime([edits(FIXED)]), { git: createGit({ runner: counting }) });
    const id = await start(loop, workflow([BUILD_CHECKED]));
    expect(item(id)).toMatchObject({ state: "done", outcome: { kind: "done" } });

    const byCommand = Object.entries(Object.groupBy(spawned, (name) => name)).map(([name, list]) => `${name} ${list?.length}`);
    expect(
      spawned.length,
      `One attempt started ${spawned.length} git processes; the budget is ${GIT_SPAWN_BUDGET} (${byCommand.join(", ")}). ` +
        "If the rise is on purpose, raise GIT_SPAWN_BUDGET in this file in the same PR and give the reason in the PR text; " +
        "otherwise remove the extra git calls.",
    ).toBeLessThanOrEqual(GIT_SPAWN_BUDGET);
    expect(
      probes,
      `One attempt started ${probes} config probes; the most is ${PROBE_BUDGET}. A probe is asked again only when a config file changed or its result is older than 60 s: ` +
        "find what writes a config file between two calls, or what breaks the cache, before raising PROBE_BUDGET.",
    ).toBeLessThanOrEqual(PROBE_BUDGET);
  });
});
