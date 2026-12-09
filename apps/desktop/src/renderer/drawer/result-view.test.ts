import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { setup } from "../testing/drawer.js";
import { endedNothingChanged, followUpText, hasFindings, resultView, unansweredQuestion } from "./result-view.js";

// What the Sent out row adds when a cloud step has no counted attempt (a fixture with no `ran`).
const NOT_COUNTED = " · what the agent fetched itself was not counted";
const attempt = (over: Record<string, unknown> = {}) => ({ attempt: 1, result: "passed", checks: [], ...over });
const check = (command: string, passed = true) => ({ command, passed, exitCode: passed ? 0 : 1 });
const said = (over: Record<string, unknown> = {}) => ({ source: "headline", headline: "Receipt total now includes tax.", points: [], morePoints: 0, bodyBytes: 90, ...over });

const plan = { name: "Plan", stage: "working", state: "passed", agentId: "architect", data: "repo-and-diff", doneWhen: "you approve", attempts: [attempt()] };
const build = { name: "Build", stage: "working", state: "passed", agentId: "local-builder", data: "none", doneWhen: "agent finishes", attempts: [attempt({ said: said() })] };
const checks = { name: "Run checks", stage: "working", state: "passed", data: "none", doneWhen: "checks pass", attempts: [attempt({ checks: [check("pnpm lint"), check("pnpm test")] })] };
const review = { name: "Review", stage: "review", state: "passed", agentId: "reviewer", data: "repo-and-diff", doneWhen: "reviewer approves", attempts: [attempt()] };

const item = (steps: object[], over: Record<string, unknown> = {}): ItemRecord =>
  ({
    schemaVersion: 1,
    id: "item_1a2b3c4d-0030-4a1b-8c1d-000000000030",
    kind: "task",
    workflowId: "builtin/plan-and-build",
    title: "Add order export endpoint",
    text: "",
    repoIds: ["orders-api"],
    privacy: "local_and_cloud",
    state: "done",
    createdAt: 1_760_000_000_000,
    steps,
    outcome: { kind: "done", commits: [{ repoId: "orders-api", commit: "3f2a9c1d4e5f60718293a4b5c6d7e8f901234567", branch: "tokama/0b9f3c1e" }] },
    ...over,
  }) as unknown as ItemRecord;

const reviewedWith = (words: object) => ({ ...review, attempts: [attempt({ said: said({ headline: "Approved, with two things to watch.", ...words }) })] });

describe("Reviewer says", () => {
  it("carries the last Reviewer's headline and points", () => {
    const view = resultView(item([plan, build, checks, reviewedWith({ points: ["No upper bound on retries."], morePoints: 2, bodyBytes: 900 })]), setup);
    expect(view.reviewer).toEqual({ agent: "Reviewer", stepIndex: 3, headline: "Approved, with two things to watch.", points: ["No upper bound on retries."], morePoints: 2, more: "900 B" });
  });

  it("is absent when the Reviewer wrote no points, or its lines are not points", () => {
    expect(resultView(item([plan, build, checks, reviewedWith({})]), setup).reviewer).toBeUndefined();
    expect(resultView(item([plan, build, checks, reviewedWith({ source: "first_lines", points: ["a line"] })]), setup).reviewer).toBeUndefined();
    expect(resultView(item([plan, build, checks, review]), setup).reviewer).toBeUndefined();
    expect(resultView(item([plan, build, checks]), setup).reviewer).toBeUndefined();
  });

  it("is not shown twice when it is the only step that said anything", () => {
    const silent = { ...build, attempts: [attempt()] };
    const view = resultView(item([plan, silent, checks, reviewedWith({ points: ["x"] })]), setup);
    expect(view.words).toMatchObject({ kind: "said", agent: "Reviewer" });
    expect(view.reviewer).toBeUndefined();
  });

  it("is absent on an item that did not finish: the card says where it stopped", () => {
    const failed = item([plan, build, checks, reviewedWith({ points: ["x"] })], { state: "failed", outcome: undefined });
    expect(resultView(failed, setup).reviewer).toBeUndefined();
  });
});

const rowsOf = (record: ItemRecord) => resultView(record, setup).rows.map((row) => [row.key, row.mark?.symbol ?? "", row.text, row.detail ?? ""]);

describe("the facts of a done item", () => {
  it("names the checks that passed, the reviewer that approved, and who got what", () => {
    expect(rowsOf(item([plan, build, checks, review]))).toEqual([
      ["checked", "✓", "2 of 2 check commands passed", "pnpm lint · pnpm test"],
      ["reviewed", "✓", "Reviewer approved", "Codex CLI · gpt-5-codex"],
      ["sent", "↗", `Code and diffs to Claude Code and Codex CLI${NOT_COUNTED}`, ""],
    ]);
  });

  it("says who ran the checks and after which attempt when it was not the first", () => {
    const retried = { ...checks, maxAttempts: 3, attempts: [attempt({ checks: [check("pnpm test", false)], result: "failed" }), attempt({ attempt: 2, result: "failed", checks: [check("pnpm test", false)] }), attempt({ attempt: 3, checks: [check("pnpm test")] })] };
    expect(rowsOf(item([plan, build, retried, review]))[0]).toEqual(["checked", "✓", `1 of 1 check command passed · run by Tokama after ${build.name} 3`, "pnpm test"]);
  });

  it("counts only the latest attempt of each step, and names the check that failed with its exit code", () => {
    const failing = { ...checks, state: "failed", attempts: [attempt({ result: "failed", checks: [check("pnpm lint"), check("pnpm test", false)] })] };
    expect(rowsOf(item([plan, build, failing], { state: "failed", outcome: undefined }))[0]).toEqual(["checked", "✕", "1 of 2 check commands passed", "pnpm test exit 1"]);
  });

  it("warns when the workflow runs no checks, and when it has a checks step that recorded none", () => {
    expect(rowsOf(item([review]))[0]).toEqual(["checked", "!", "This workflow runs no checks", ""]);
    // The step before the commit runs the repo's checks, whatever it waits for: a workflow that ends on the agent's word runs them too.
    expect(rowsOf(item([plan, build, review]))[0]).toEqual(["checked", "!", "No checks ran", ""]);
    const bare = { ...setup, repos: [{ ...setup.repos[0]!, checks: [] }] };
    const row = resultView(item([plan, build, review]), bare).rows[0]!;
    expect([row.text, row.addChecks]).toEqual(["No checks ran · this repo has no check commands", true]);
    expect(rowsOf(item([plan, build, { ...checks, attempts: [attempt()] }, review]))[0]).toEqual(["checked", "!", "No checks ran", ""]);
  });

  describe("a workflow that edits and commits nothing", () => {
    const ended = { kind: "done", detail: "Findings delivered. 2 files changed in the worktree; this workflow commits nothing." };
    const notes = item([plan, build], { commitsNothing: true, outcome: ended });

    it("has no Checked row and no warning, shows the Changed row as the engine sends it (a change, no risk), and the findings still read as delivered", () => {
      const view = resultView({ ...notes, change: { files: 2, added: 9, removed: 1 } } as ItemRecord, setup);
      expect(view.rows.find((row) => row.key === "changed")?.text).toContain("2 files");
      expect(view.rows.map((row) => row.key)).not.toContain("checked");
      expect(view.rows.map((row) => row.key)).not.toContain("risk");
      expect(view.rows.some((row) => row.mark?.symbol === "!")).toBe(false);
      expect(view.heading).toBe("Done · findings delivered");
    });

    it("keeps the Checked row of a check the workflow listed itself", () => {
      expect(rowsOf(item([plan, build, checks], { commitsNothing: true, outcome: ended }))[0]).toEqual(["checked", "✓", "2 of 2 check commands passed", "pnpm lint · pnpm test"]);
    });

    it("a workflow that commits still warns when no check ran", () => {
      expect(rowsOf(item([plan, build]))[0]).toEqual(["checked", "!", "No checks ran", ""]);
    });
  });

  describe("a workflow whose last step you approve (Quick change)", () => {
    const approve = { name: "Approve", stage: "review", state: "passed", data: "none", doneWhen: "you approve", attempts: [attempt()] };
    const quick = [build, approve];
    const bare = { ...setup, repos: [{ ...setup.repos[0]!, checks: [] }] };

    it("says the repo has no check commands, and offers to add some", () => {
      const row = resultView(item(quick), bare).rows[0]!;
      expect([row.key, row.mark?.symbol, row.text, row.addChecks]).toEqual(["checked", "!", "No checks ran · this repo has no check commands", true]);
    });

    it("says it too for an item with Commit by itself on, whose last step waits for checks", () => {
      const waits = { name: "Change", stage: "review", state: "passed", agentId: "local-builder", data: "none", doneWhen: "checks pass", attempts: [attempt()] };
      const row = resultView(item([waits], { commitByItself: true }), bare).rows[0]!;
      expect([row.text, row.addChecks]).toEqual(["No checks ran · this repo has no check commands", true]);
    });

    it("never says the workflow runs no checks, also when the repo has some that left no record", () => {
      const row = resultView(item(quick), setup).rows[0]!;
      expect([row.text, row.addChecks]).toEqual(["No checks ran", undefined]);
    });

    it("shows the result of the check commands the approval ran", () => {
      const ran = [{ ...build, attempts: [attempt({ checks: [check("pnpm test")] })] }, approve];
      expect(rowsOf(item(ran))[0]).toEqual(["checked", "✓", "1 of 1 check command passed", "pnpm test"]);
    });
  });

  it("leaves Checked out for an item that ended with nothing to change", () => {
    expect(rowsOf(item([plan, build], { outcome: { kind: "no_action_needed" } })).map(([key]) => key)).toEqual(["reviewed", "sent"]);
  });

  it("says a missing review with the workflow's name, so it is seen and not guessed", () => {
    expect(rowsOf(item([plan, build, checks]))[1]).toEqual(["reviewed", "–", "Plan and build has no review step", ""]);
    // A workflow the setup does not list is named by its id.
    expect(resultView(item([plan, build, checks], { workflowId: "acme/quick-fix" }), setup).rows[1]?.text).toBe("acme/quick-fix has no review step");
  });

  it("says a reviewer that asked for changes, not the review of an earlier run that failed", () => {
    const asked = { ...review, state: "failed", attempts: [attempt({ result: "failed" }), attempt({ attempt: 2, result: "run_failed" })] };
    expect(rowsOf(item([plan, build, checks, asked], { state: "failed", outcome: undefined }))[1]).toEqual(["reviewed", "!", "Reviewer asked for changes", ""]);
    const never = { ...review, state: "pending", attempts: undefined };
    expect(rowsOf(item([plan, build, checks, never], { state: "failed", outcome: undefined }))[1]).toEqual(["reviewed", "–", "Review did not run", ""]);
  });

  it("lists a step that never ran nowhere in what was sent out, and says nothing left only when no step that ran may send", () => {
    const neverRan = { ...review, state: "pending", attempts: undefined };
    expect(rowsOf(item([{ ...plan, data: "none" }, build, checks, neverRan], { state: "failed", outcome: undefined })).at(-1)).toEqual(["sent", "", "Nothing to a cloud AI", ""]);
    expect(rowsOf(item([plan, build, checks, neverRan], { state: "failed", outcome: undefined })).at(-1)).toEqual(["sent", "↗", `Code and diffs to Claude Code${NOT_COUNTED}`, ""]);
  });

  describe("what the agents fetched themselves", () => {
    const ran = (over: Record<string, unknown> = {}) => ({ commands: 0, files: 0, questions: 0, errors: 0, read: 0, outsideFiles: 0, outsideCommands: 0, ...over });
    const sentOf = (record: ItemRecord) => resultView(record, setup).rows.find((row) => row.key === "sent")!;

    it("adds the output of the commands and the files read, added up over the attempts of the steps that sent", () => {
      const planRan = { ...plan, attempts: [attempt({ ran: ran({ commands: 5, read: 3 }) }), attempt({ attempt: 2, ran: ran({ commands: 2, read: 1 }) })] };
      const reviewRan = { ...review, attempts: [attempt({ ran: ran({ commands: 1, read: 2 }) })] };
      const row = sentOf(item([planRan, build, checks, reviewRan]));
      expect(row.text).toBe("Code and diffs to Claude Code and Codex CLI · plus the output of 8 commands and 6 files read");
      expect(row.help).toContain("numbers only");
      expect(row.points).toBeUndefined();
    });

    it("counts a shell read as a command: a run that only used the shell says commands, and no files", () => {
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran({ commands: 1, read: 1 }) })] }])).text).toBe("Code and diffs to Claude Code · plus the output of 1 command and 1 file read");
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran({ commands: 12 }) })] }])).text).toBe("Code and diffs to Claude Code · plus the output of 12 commands");
    });

    it("says the code, not code and diffs, when the item has no change to diff: an Ask whose agent only reads", () => {
      const reads = { ...setup, workflows: [{ id: "builtin/plan-and-build", steps: [{ agentId: "architect", agentAccess: { name: "Architect", owner: "builtin", edit: false, shell: true, web: true } }] }] } as unknown as typeof setup;
      expect(resultView(item([{ ...plan, attempts: [attempt({ ran: ran() })] }]), reads).rows.find((row) => row.key === "sent")?.text).toBe("The code to Claude Code");
      // A reviewer judges a change, so there is a diff.
      const reviewed = { ...review, attempts: [attempt({ ran: ran() })] };
      expect(resultView(item([reviewed]), reads).rows.find((row) => row.key === "sent")?.text).toBe("Code and diffs to Codex CLI");
    });

    it("leaves out what a local step or a step with no data ran, and says nothing extra when nothing ran", () => {
      const localRan = { ...build, attempts: [attempt({ ran: ran({ commands: 40, read: 9 }) })] };
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran() })] }, localRan])).text).toBe("Code and diffs to Claude Code");
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran() })] }])).text).toBe("Code and diffs to Claude Code");
      expect(sentOf(item([{ ...plan, data: "none", attempts: [attempt({ ran: ran({ commands: 3 }) })] }, build])).text).toBe("Nothing to a cloud AI");
    });

    it("says how many ended attempts were not counted, and that a record from before the counts has no files read", () => {
      const counted = { ...plan, attempts: [attempt({ ran: { commands: 4, files: 0, questions: 0, errors: 0 } }), attempt({ attempt: 2, result: "run_failed" })] };
      expect(sentOf(item([counted])).text).toBe("Code and diffs to Claude Code · plus the output of 4 commands (1 attempt not counted)");
      // A cloud step with no counted attempt at all (a record from before the counts) says so, and a count of 0 says nothing.
      expect(sentOf(item([{ ...plan, attempts: [attempt({ result: "failed" })] }], { state: "failed", outcome: undefined })).text).toBe(`Code and diffs to Claude Code${NOT_COUNTED}`);
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran() })] }])).text).toBe("Code and diffs to Claude Code");
      // A local step has no such note.
      expect(sentOf(item([{ ...build, attempts: [attempt({ result: "failed" })] }])).text).toBe("Nothing to a cloud AI");
    });

    it("says an attempt with no count beside attempts that ran nothing, so the zero does not hide it", () => {
      const mixed = { ...plan, attempts: [attempt({ ran: ran() }), attempt({ attempt: 2, result: "run_failed" })] };
      expect(sentOf(item([mixed])).text).toBe("Code and diffs to Claude Code · 1 attempt not counted");
      const two = { ...plan, attempts: [attempt({ ran: ran() }), attempt({ attempt: 2, result: "run_failed" }), attempt({ attempt: 3, result: "run_failed" })] };
      expect(sentOf(item([two])).text).toBe("Code and diffs to Claude Code · 2 attempts not counted");
    });

    it("decides cloud or local, and the tool, from what the step ran with, not from its agent today", () => {
      const launch = (cliId: string) => ({ cliId, model: "m", shell: true, web: false });
      // The agent is a cloud one today, but the step ran on a local model: nothing was sent, whatever it fetched.
      const ranLocal = { ...plan, attempts: [attempt({ launch: launch("ollama"), ran: ran({ commands: 40, outsideCommands: 2 }) })] };
      const local = sentOf(item([ranLocal]));
      expect(local.text).toBe("Nothing to a cloud AI");
      expect(local.points).toBeUndefined();
      // The agent is local today, but the step ran on Codex CLI: it sent, and the row names that tool.
      const ranCloud = { ...build, data: "repo-and-diff", attempts: [attempt({ launch: launch("codex-cli"), ran: ran({ commands: 3 }) })] };
      expect(sentOf(item([ranCloud])).text).toBe("Code and diffs to Codex CLI · plus the output of 3 commands");
    });

    it("raises one point for files outside the repo, with its counts by kind, numbers only", () => {
      const both = { ...plan, attempts: [attempt({ ran: ran({ commands: 3, outsideFiles: 1, outsideCommands: 2 }) })] };
      expect(sentOf(item([both])).points).toEqual(["Files outside the repo · 1 path named in its file tools · 2 commands that name a file outside the repo"]);
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran({ outsideCommands: 1 }) })] }])).points).toEqual(["Files outside the repo · 1 command that names a file outside the repo"]);
      expect(sentOf(item([{ ...plan, attempts: [attempt({ ran: ran({ commands: 3, read: 2 }) })] }])).points).toBeUndefined();
    });
  });

  it("separates what each data rule sent, and a step that ran without attempts (an old record) still counts", () => {
    const summary = { name: "Propose a fix", stage: "review", state: "passed", agentId: "reviewer", data: "summary-after-approval", doneWhen: "you approve" };
    expect(rowsOf(item([plan, summary])).at(-1)?.[2]).toBe(`Code and diffs to Claude Code · The summary you approved to Codex CLI${NOT_COUNTED}`);
  });

  it("says which setup the agents ran with, once an attempt recorded it, and says nothing for an older record", () => {
    const withSetup = (ownSetup: boolean) => ({ ...build, attempts: [attempt({ said: said(), ownSetup })] });
    expect(rowsOf(item([plan, build])).map(([key]) => key)).not.toContain("ownSetup");
    expect(rowsOf(item([plan, withSetup(true)])).find(([key]) => key === "ownSetup")?.[2]).toBe("Your own setup was on");
    expect(rowsOf(item([plan, withSetup(false)])).find(([key]) => key === "ownSetup")?.[2]).toBe("Repo setup only: your own setup was off");
    expect(rowsOf(item([{ ...plan, attempts: [attempt({ ownSetup: true })] }, withSetup(true)])).find(([key]) => key === "ownSetup")?.[2]).toBe("Your own setup was on");
    // One attempt on among several off is not "was on".
    expect(rowsOf(item([{ ...plan, attempts: [attempt({ ownSetup: false }), attempt({ ownSetup: false }), attempt({ ownSetup: false })] }, { ...build, attempts: [attempt({ ownSetup: true }), attempt({ ownSetup: false }), attempt({ ownSetup: false })] }])).find(([key]) => key === "ownSetup")?.[2]).toBe("Your own setup was on for 1 of 6 attempts");
  });

  it("lists no local agent, whatever its data rule allows: it ran on this machine", () => {
    const local = { ...build, data: "repo-and-diff" };
    expect(rowsOf(item([{ ...plan, data: "none" }, local])).at(-1)).toEqual(["sent", "", "Nothing to a cloud AI", ""]);
  });

  it("does not list a cloud step that stopped at its approval question, and adds the branch Open PR pushed", () => {
    const asked = { name: "Propose a fix", stage: "review", state: "stopped", agentId: "reviewer", data: "summary-after-approval", doneWhen: "you approve" };
    expect(rowsOf(item([{ ...plan, data: "none" }, asked], { state: "stopped", outcome: undefined })).at(-1)).toEqual(["sent", "", "Nothing to a cloud AI", ""]);
    const pushed = item([{ ...plan, data: "none" }, build], { finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api", pullRequest: { url: "https://github.com/northwind/orders-api/pull/1" } } });
    expect(rowsOf(pushed).at(-1)).toEqual(["sent", "↗", "The branch to github.com/northwind/orders-api", ""]);
  });

  it("lists the pushed branch when gh then failed and no pull request was opened", () => {
    const failed = item([{ ...plan, data: "none" }, build], { finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api", pushed: true, failed: { action: "pull_request", detail: "gh could not open the pull request" } } });
    expect(rowsOf(failed).at(-1)).toEqual(["sent", "↗", "The branch to github.com/northwind/orders-api", ""]);
    const notPushed = item([{ ...plan, data: "none" }, build], { finish: { worktreeRemoved: false, pushTarget: "github.com/northwind/orders-api", failed: { action: "pull_request", detail: "Nothing was pushed." } } });
    expect(rowsOf(notPushed).at(-1)?.[2]).not.toContain("The branch to");
  });

  it("names a step's agent by its id when the setup does not list it", () => {
    const stranger = { ...plan, agentId: "retired-agent" };
    expect(rowsOf(item([stranger])).at(-1)?.[2]).toBe(`Code and diffs to retired-agent${NOT_COUNTED}`);
  });
});

describe("an investigation", () => {
  const find = { name: "Find the cause", stage: "working", state: "passed", agentId: "local-investigator", data: "none", doneWhen: "agent finishes", attempts: [attempt()] };
  const approve = { name: "Propose a fix", stage: "review", state: "passed", agentId: "architect", data: "summary-after-approval", doneWhen: "you approve", attempts: [attempt()] };

  it("says that it changed nothing, and has no Checked, Reviewed or Risk row: an approval is no check", () => {
    expect(rowsOf(item([find, approve], { kind: "investigation", outcome: { kind: "done" } }))).toEqual([
      ["changed", "", "Nothing: read-only", ""],
      ["sent", "↗", `The summary you approved to Claude Code${NOT_COUNTED}`, ""],
    ]);
  });

  it("has no Checked row when nothing was approved either", () => {
    expect(rowsOf(item([find], { kind: "investigation", outcome: { kind: "done" } })).map(([key]) => key)).toEqual(["changed", "sent"]);
  });
});

describe("the change and the risk of a done task", () => {
  const sensitive = { files: 5, added: 61, removed: 40, touches: [{ kind: "dependencies", files: 2 }, { kind: "tests_added", files: 1 }] };
  const row = (record: ItemRecord, key: string) => resultView(record, setup).rows.find((candidate) => candidate.key === key);

  it("puts Changed after Reviewed and Risk last, in the order Checked, Reviewed, Changed, Sent out, Risk", () => {
    const record = item([plan, build, checks, review], { change: { files: 6, added: 214, removed: 12 }, risk: { level: "low", reasons: ["small_checked_reviewed"] } });
    expect(resultView(record, setup).rows.map((candidate) => candidate.key)).toEqual(["checked", "reviewed", "changed", "sent", "risk"]);
  });

  it("says the files, the lines and what kind of files, as words", () => {
    expect(row(item([plan, build, checks], { change: { files: 6, added: 214, removed: 12, touches: [{ kind: "tests_added", files: 2 }] } }), "changed")?.text).toBe("6 files +214 −12 · 2 new test files");
    expect(row(item([plan, build, checks], { change: sensitive }), "changed")?.text).toBe("5 files +61 −40 · 2 dependency files · 1 new test file");
  });

  it("says a change it could not count, and a task that changed no file", () => {
    expect(row(item([build], { change: { files: 212, unreadable: "binary_only" } }), "changed")?.text).toBe("212 files · binary, no line counts");
    expect(row(item([build], { change: { files: 900, unreadable: "too_large" } }), "changed")?.text).toBe("900 files · too many files to count lines");
    expect(row(item([build], { change: { files: 0 } }), "changed")?.text).toBe("No files changed");
    expect(row(item([build], { change: { files: 0, unreadable: "unknown" } }), "changed")?.text).toBe("Tokama could not count the change");
    const unknown = item([build], { change: { files: 0, unreadable: "unknown" }, risk: { level: "not_rated", reasons: ["unreadable_change"] } });
    expect(row(unknown, "risk")?.text).toBe("Not rated · Tokama could not read the change");
    expect(row(item([build], { change: undefined }), "changed")).toBeUndefined();
  });

  it("has no Changed row for an item that did not finish", () => {
    expect(row(item([build], { state: "failed", outcome: undefined, change: { files: 4, added: 96, removed: 8 } }), "changed")).toBeUndefined();
  });

  it("says Low in plain text, with no mark", () => {
    const low = row(item([build], { change: { files: 3, added: 48, removed: 6 }, risk: { level: "low", reasons: ["small_checked"] } }), "risk");
    expect(low).toMatchObject({ label: "Risk", text: "Low · 54 changed lines, checks passed, no review step" });
    expect(low?.mark).toBeUndefined();
  });

  it("says High with ! and a word, with its reasons", () => {
    const high = row(item([build], { change: sensitive, risk: { level: "high", reasons: ["no_review_sensitive"] } }), "risk");
    expect(high).toMatchObject({ text: "High · changes dependencies and no second agent reviewed", mark: { symbol: "!", tone: "fail" } });
    expect(high?.help).toBe("Rated by fixed rules from what Tokama measured: how unusual the change is, not whether it is right.");
  });

  it("names two reasons, then the others behind +N more", () => {
    const record = item([build], { change: sensitive, risk: { level: "high", reasons: ["no_checks", "no_review_sensitive", "very_large"] } });
    expect(row(record, "risk")).toMatchObject({
      text: "High · no checks ran on these changes; changes dependencies and no second agent reviewed",
      more: ["more than 30 files or 800 changed lines"],
    });
  });

  it("says Not rated with ? and why, also for an item from before risk was rated", () => {
    const binary = row(item([build], { change: { files: 212, unreadable: "binary_only" }, risk: { level: "not_rated", reasons: ["unreadable_change"] } }), "risk");
    expect(binary).toMatchObject({ text: "Not rated · Tokama could not read the change: binary files only", mark: { symbol: "?", tone: "muted" } });
    const old = row(item([build], { risk: { level: "not_rated", reasons: ["unreadable_change"] } }), "risk");
    expect(old?.text).toBe("Not rated · Tokama could not read the change: this item is from before risk was rated");
  });

  it("has no Risk row for an item with no risk", () => {
    expect(row(item([build], { change: { files: 0 } }), "risk")).toBeUndefined();
  });

  describe("what the repo's setup command did", () => {
    const small = { files: 1, added: 3, removed: 0 };

    it("says the files setup wrote, after Changed, and does not claim a file the agent changed too is left out of the change", () => {
      const record = item([plan, build, checks], { change: small, risk: { level: "low", reasons: ["small_checked"] }, setupWrote: { files: ["package-lock.json"], git: [] } });
      expect(resultView(record, setup).rows.map((candidate) => candidate.key)).toEqual(["checked", "reviewed", "changed", "setup", "sent", "risk"]);
      const text = row(record, "setup")?.text;
      expect(text).toBe("Wrote 1 file (package-lock.json) · counted in the change only where the agent changed it too");
      expect(text).not.toContain("not counted");
    });

    it("counts the files past the ones it names", () => {
      const record = item([build], { change: small, setupWrote: { files: ["a.lock", "b.lock"], moreFiles: 3, git: [] } });
      expect(row(record, "setup")?.text).toBe("Wrote 5 files (a.lock, b.lock and 3 more) · counted in the change only where the agent changed it too");
    });

    it("says a git config change once, with its before and after", () => {
      const record = item([build], { change: small, setupWrote: { files: [], git: [{ what: "setting core.hooksPath", after: ".husky/_" }, { what: "setting core.pager", before: "less", after: "cat" }] } });
      expect(row(record, "setup")).toMatchObject({
        text: "Changed the repo's git config, hooks or object redirects · not the agent's work",
        repoLines: ["Changed git config, hooks or object redirects: setting core.hooksPath → .husky/_", "Changed git config, hooks or object redirects: setting core.pager less → cat"],
      });
    });

    it("has no Setup row for a setup that wrote and changed nothing", () => {
      expect(row(item([build], { change: small }), "setup")).toBeUndefined();
    });
  });
});

describe("a record the workflow's own words do not describe", () => {
  it("says what was measured and what was sent, and claims nothing about what a workflow lacks", () => {
    const bare = [{ ...plan, doneWhen: undefined }, { ...build, doneWhen: undefined }];
    expect(rowsOf(item(bare)).map(([key]) => key)).toEqual(["sent"]);
  });
});

describe("unansweredQuestion", () => {
  const asks = { questions: [{ title: "Which parser?", type: "pick", options: ["lib", "tools"], picks: [] }], moreQuestions: 0 };
  const stopped = (state: string, result = "asked"): ItemRecord =>
    ({
      id: "item_1a2b3c4d-0001-4a1b-8c1d-000000000001",
      state,
      text: "Speed up the parser.",
      repoIds: ["orders-api"],
      steps: [{ name: "Fix", state: "stopped", agentId: "local-builder", data: "none", attempts: [{ attempt: 1, startedAt: 1, result, checks: [], said: { source: "headline", headline: "Need an answer.", points: [], morePoints: 0, bodyBytes: 4, asks } }] }],
    }) as unknown as ItemRecord;

  it("is the question that ended a stopped item, with the text New work starts from", () => {
    const found = unansweredQuestion(stopped("stopped"), setup);
    expect(found).toMatchObject({ question: "Which parser?", options: ["lib", "tools"] });
    expect(found?.start).toBe(`Speed up the parser.\n\n${found?.agent} asked: Which parser?\n- lib\n- tools`);
  });

  it("is none for an item that did not stop on a question", () => {
    expect(unansweredQuestion(stopped("done"), setup)).toBeUndefined();
    expect(unansweredQuestion(stopped("stopped", "failed"), setup)).toBeUndefined();
  });
});

describe("an item that ended after its agent changed nothing", () => {
  const ended = (state: string, result = "no_change"): ItemRecord =>
    ({
      id: "item_1a2b3c4d-0002-4a1b-8c1d-000000000002",
      kind: "task",
      workflowId: "builtin/quick-change",
      state,
      text: "Make it better.",
      repoIds: ["orders-api"],
      privacy: "local_only",
      steps: [{ name: "Change", state: "stopped", agentId: "local-builder", data: "none", doneWhen: "you approve", attempts: [{ attempt: 1, startedAt: 1, result, checks: [], said: said({ headline: "Nothing to improve was named.", points: ["Say which file."] }) }] }],
      outcome: { kind: "stopped", detail: "Nothing changed · ended at Change", at: 5 },
      finish: { worktreeRemoved: true },
    }) as unknown as ItemRecord;

  it("is a stopped result: its own heading, a ■, what the agent said, the Changed and Ran rows and no Checked or Risk row", () => {
    const view = resultView(ended("stopped"), setup);
    expect(view.heading).toBe("Ended · nothing changed");
    expect(view.failure).toBe("Nothing changed · ended at Change");
    expect(view.failureMark).toMatchObject({ symbol: "■", word: "stopped" });
    expect(view.words).toMatchObject({ kind: "said", headline: "Nothing to improve was named." });
    expect(view.rows.map((row) => row.key)).toEqual(["changed", "ran", "sent"]);
    expect(view.rows[0]?.text).toBe("none · 0 files changed, nothing committed · the worktree is removed");
  });

  it("has no Checked row when an earlier attempt's checks passed on a change that was put back", () => {
    const base = ended("stopped");
    const step = base.steps[0]!;
    const earlier = { attempt: 1, startedAt: 0, result: "passed", checks: [{ command: "npm test", passed: true, exitCode: 0 }] };
    const view = resultView({ ...base, steps: [{ ...step, attempts: [earlier, { ...step.attempts![0]!, attempt: 2 }] }] } as unknown as ItemRecord, setup);
    expect(view.heading).toBe("Ended · nothing changed");
    expect(view.rows.map((row) => row.key)).toEqual(["changed", "ran", "sent"]);
  });

  it("starts new work from the task and what the agent said", () => {
    expect(endedNothingChanged(ended("stopped"), setup)?.start).toBe("Make it better.\n\nLocal builder changed nothing and said: Nothing to improve was named.\n- Say which file.");
  });

  it("is not read for a done item, or one that stopped on another result", () => {
    expect(endedNothingChanged(ended("done"), setup)).toBeUndefined();
    expect(endedNothingChanged(ended("stopped", "failed"), setup)).toBeUndefined();
  });
});

describe("followUpText", () => {
  const withText = (text: string) => item([{ ...build, attempts: [attempt({ said: said({ headline: "Done." }) })] }], { text });

  it("puts the question, the headline and the points together", () => {
    expect(followUpText(withText("How hard is it?"))).toBe("How hard is it?\n\nThe answer: Done.");
  });

  it("stays within 4000 UTF-16 units, and never leaves half an emoji at the cut", () => {
    // The 4000th unit is the first half of an emoji.
    const long = followUpText(withText(`${"a".repeat(3999)}😀${"b".repeat(100)}`))!;
    expect(long.length).toBe(3999);
    expect(long.endsWith("a")).toBe(true);
    const plain = followUpText(withText("a".repeat(5000)))!;
    expect(plain.length).toBe(4000);
  });
});

describe("the evidence and next step of an answer or investigation", () => {
  const findings = { evidence: [{ where: "src/export/query.ts:88", what: "the filter" }, { what: "no test has a refunded order" }], moreEvidence: 1, next: "Remove the filter." };
  const found = (over: Record<string, unknown> = {}, kind: "investigation" | "task" = "investigation") =>
    item([{ ...build, attempts: [attempt({ said: said({ headline: "A filter drops refunded orders.", findings, ...over }) })] }], { text: "Why does the export drop orders?", kind });
  const wordsOf = (record: ItemRecord) => resultView(record, setup).words;

  it("the card carries them under the one line, with no label of its own for the line", () => {
    expect(wordsOf(found())).toMatchObject({ kind: "said", headline: "A filter drops refunded orders.", findings: { count: 3, more: 1, next: "Remove the filter.", evidence: findings.evidence } });
  });

  it("an item from before the lines, and a reply that wrote none, have no findings: today's card", () => {
    expect(wordsOf(found({ findings: undefined }))).not.toHaveProperty("findings");
    expect(wordsOf(found({ findings: { evidence: [], moreEvidence: 0 } }))).not.toHaveProperty("findings");
  });

  it("Start work from this adds the evidence and the next step, for any investigation with findings", () => {
    expect(followUpText(found())).toBe("Why does the export drop orders?\n\nThe answer: A filter drops refunded orders.\n\nEvidence:\n- src/export/query.ts:88: the filter\n- no test has a refunded order\n\nNext step: Remove the filter.");
    expect(hasFindings(found())).toBe(true);
    expect(hasFindings(found({ findings: undefined }))).toBe(false);
    // A task is no investigation: it has no such link.
    expect(hasFindings(found({}, "task"))).toBe(false);
  });
});

describe("the agent's words", () => {
  const words = (steps: object[], over: Record<string, unknown> = {}) => resultView(item(steps, over), setup).words;

  it("has a headline in three sizes: one line, points with Read more, and a must-read", () => {
    expect(words([plan, build])).toMatchObject({ kind: "said", agent: "Local builder", stepIndex: 1, headline: "Receipt total now includes tax.", points: [], read: undefined, more: undefined });
    const points = { ...build, attempts: [attempt({ said: said({ points: ["Not done: columns."], morePoints: 1, bodyBytes: 2450 }) })] };
    expect(words([plan, points])).toMatchObject({ kind: "said", points: ["Not done: columns."], morePoints: 1, more: "2.4 KB" });
    const mustRead = { ...build, attempts: [attempt({ said: said({ bodyBytes: 3480, readMinutes: 6 }) })] };
    expect(words([plan, mustRead])).toMatchObject({ kind: "said", read: "6 min read", more: undefined });
  });

  it("offers no Read more when the reply was only the headline block", () => {
    const blockOnly = { ...build, attempts: [attempt({ said: said({ points: ["Not done: columns."], bodyBytes: 0 }) })] };
    expect(words([blockOnly])).toMatchObject({ points: ["Not done: columns."], more: undefined });
  });

  it("offers more to read for a long reply even when the agent wrote no points", () => {
    const long = { ...build, attempts: [attempt({ said: said({ bodyBytes: 1200 }) })] };
    expect(words([long])).toMatchObject({ more: "1.2 KB" });
  });

  it("shows the first lines the engine kept, as lines and not as a headline", () => {
    const lines = { ...build, attempts: [attempt({ said: said({ source: "first_lines", headline: "I updated the tax helper.", points: ["All tests pass now."], bodyBytes: 40 }) })] };
    expect(words([lines])).toEqual({ kind: "lines", agent: "Local builder", stepIndex: 0, lines: ["I updated the tax helper.", "All tests pass now."], more: "40 B" });
  });

  it("asks for the first lines of the output of the last worker that passed when nothing was said, and of no reviewer", () => {
    const plain = { ...build, attempts: [attempt({ attempt: 2 })] };
    expect(words([plan, plain, checks, review])).toEqual({ kind: "fetch", agent: "Local builder", stepIndex: 1, attempt: 2 });
    expect(words([checks])).toBeUndefined();
  });

  it("is the same for a discarded item: what it produced is still said", () => {
    const discarded = item([plan, build, checks, review], { finish: { worktreeRemoved: true } });
    expect(resultView(discarded, setup).words).toMatchObject({ kind: "said", headline: "Receipt total now includes tax." });
    expect(resultView(discarded, setup).failure).toBeUndefined();
  });
});

describe("an item that did not finish", () => {
  const stopped = (over: Record<string, unknown> = {}) => item([plan, { ...build, state: "failed", attempts: [attempt({ result: "failed", checks: [check("pnpm test", false)], said: said({ headline: "The retry test needs a fake clock." }) })] }], { state: "failed", outcome: undefined, ...over });

  it("says where it stopped, and what its agent said", () => {
    const view = resultView(stopped(), setup);
    expect(view.failure).toBe("Stopped at Build, step 2 of 2: pnpm test failed");
    expect(view.words).toMatchObject({ kind: "said", agent: "Local builder", headline: "The retry test needs a fake clock." });
    expect(view.rows.map((row) => [row.key, row.mark?.symbol, row.text])).toEqual([
      ["checked", "✕", "0 of 1 check command passed"],
      ["reviewed", "–", "Plan and build has no review step"],
      ["sent", "↗", `Code and diffs to Claude Code${NOT_COUNTED}`],
    ]);
  });

  it("shows no first lines of its output in the agent's place", () => {
    const silent = item([plan, { ...build, state: "failed", attempts: [attempt({ result: "failed" })] }], { state: "failed", outcome: undefined });
    expect(resultView(silent, setup).words).toBeUndefined();
  });

  it("does not tell the question of an earlier attempt as the words of the attempt that ran after the answer and was stopped", () => {
    const asked = attempt({ result: "asked", said: said({ headline: "Nothing changed or tested: node --test runs scripts/sync.sh." }) });
    const ran = attempt({ attempt: 2, result: "failed", why: "your_answer", reply: { toAttempt: 1, sameSession: true, note: "Create it and run the suite." } });
    const stoppedAfterRun = item([{ ...build, state: "stopped", attempts: [asked, ran] }], { state: "failed", outcome: { kind: "failed", detail: "Stopped: the item branch tokama/59958846 moved off its base commit." } });
    const view = resultView(stoppedAfterRun, setup);
    expect(view.failure).toBeDefined();
    expect(view.words).toBeUndefined();
  });

  it("warns on the Checked row, not a tick, when every check passed and the attempt still failed because a check moved the branch", () => {
    const detail = "Stopped: the item branch tokama/59958846 moved while Tokama ran its checks (node --test).";
    const ran = attempt({ result: "failed", checks: [check("node --test", true)], detail, said: said({ headline: "Added the list; a full run would commit." }) });
    const view = resultView(item([{ ...build, state: "stopped", attempts: [ran] }], { state: "failed", outcome: { kind: "failed", detail } }), setup);
    expect(view.words).toMatchObject({ kind: "said", headline: "Added the list; a full run would commit." });
    // The body line names the reason, not the step's bare "stopped": the real step detail is that word.
    const real = resultView(item([{ ...build, state: "stopped", detail: "stopped", attempts: [ran] }], { state: "failed", outcome: { kind: "failed", detail } }), setup);
    expect(real.failure).toMatch(/^Stopped at .*, step 1 of 1: the item branch tokama\/59958846 moved while Tokama ran its checks \(node --test\)\.$/);
    expect(view.rows.find((row) => row.key === "checked")).toMatchObject({ mark: { symbol: "!" }, text: "the item stopped during these checks · 1 of 1 check command passed", detail: "node --test" });
  });

  it("warns on the Checked row while the item waits on Retry or Stop, and after Stop, when a run failed after its checks passed", () => {
    const detail = "Branch from-check was created during this step. Tokama stopped the item; nothing was undone. It happened while Tokama ran its checks (sh mover.sh).";
    const ran = attempt({ result: "run_failed", checks: [check("sh mover.sh", true)], detail, said: said({ headline: "Added the list." }) });
    const warn = { mark: { symbol: "!" }, text: "the item stopped during these checks · 1 of 1 check command passed", detail: "sh mover.sh" };
    const waiting = resultView(item([{ ...build, state: "needs_you", attempts: [ran] }], { state: "needs_you" }), setup);
    expect(waiting.rows.find((row) => row.key === "checked")).toMatchObject(warn);
    const stopped = resultView(item([{ ...build, state: "stopped", attempts: [ran] }], { state: "stopped", outcome: { kind: "stopped", detail: "Stopped by you." } }), setup);
    expect(stopped.words).toMatchObject({ kind: "said", headline: "Added the list." });
    expect(stopped.rows.find((row) => row.key === "checked")).toMatchObject(warn);
  });

  it("names only the command, with no exit code, for the check a failed run recorded as failed", () => {
    const refused = attempt({ result: "run_failed", checks: [{ command: "cat ok.sh | sh", passed: false, exitCode: null }], detail: "The check could not run." });
    const left = attempt({ result: "run_failed", checks: [{ command: "sh check.sh", passed: false, exitCode: 0 }], detail: "A process this step started is still running." });
    for (const [ran, command] of [[refused, "cat ok.sh | sh"], [left, "sh check.sh"]] as const) {
      const view = resultView(item([{ ...build, state: "needs_you", attempts: [ran] }], { state: "needs_you" }), setup);
      expect(view.rows.find((row) => row.key === "checked")).toMatchObject({ mark: { symbol: "✕" }, text: "0 of 1 check command passed", detail: command });
    }
  });

  it("shows no warning when a run failed after its checks passed and a retry then passed, and the item is done", () => {
    const failed = attempt({ attempt: 1, result: "run_failed", checks: [check("sh mover.sh", true)], detail: "It happened while Tokama ran its checks (sh mover.sh)." });
    const retried = attempt({ attempt: 2, result: "passed", checks: [] });
    const view = resultView(item([{ ...build, state: "passed", attempts: [failed, retried] }], { state: "done" }), setup);
    expect(view.rows.find((row) => row.key === "checked")?.text ?? "").not.toContain("stopped during");
  });

  it("warns too when an earlier step passed its checks with a higher attempt number and the last step's checks were the ones that stopped the item", () => {
    const detail = "Stopped: the item branch tokama/59958846 moved while Tokama ran its checks (sh sync.sh).";
    const first = { ...build, name: "Build", state: "passed", doneWhen: "checks pass", attempts: [attempt({ attempt: 3, result: "passed", checks: [check("sh sync.sh", true)] })] };
    const last = { ...plan, name: "Polish", state: "stopped", agentId: "local-builder", doneWhen: "you approve", attempts: [attempt({ attempt: 1, result: "failed", checks: [check("sh sync.sh", true)], detail })] };
    const row = resultView(item([first, last], { state: "failed", outcome: { kind: "failed", detail } }), setup).rows.find((entry) => entry.key === "checked");
    expect(row).toMatchObject({ mark: { symbol: "!" }, text: "the item stopped during these checks · 2 of 2 check commands passed" });
  });

  it("says Not checked, with a ! and the number of checks, while the item waits on a setup that failed before them", () => {
    const waiting = item([plan, build, { ...checks, state: "needs_you", attempts: [attempt({ result: undefined, checks: [], setup: { command: "pnpm install", passed: false, exitCode: 1 } })] }], {
      state: "needs_you",
      outcome: undefined,
      decision: { id: "decision_1", kind: "run_failure", stepIndex: 2, question: "Setup failed, so the checks did not run. Run them again?", choices: [{ id: "stop", label: "Stop" }], setupFailed: { when: "checks", command: "pnpm install", ended: "failed", exitCode: 1, durationMs: 12_000, lastLine: "", checksNotRun: 3 } },
    });
    const row = resultView(waiting, setup).rows.find((entry) => entry.key === "checked");
    expect(row).toMatchObject({ text: "Not checked · setup failed, 3 checks did not run", mark: { symbol: "!" } });
    // One check reads in the singular, and a setup that failed at Start says nothing about checks.
    const one = { ...waiting, decision: { ...waiting.decision!, setupFailed: { ...waiting.decision!.setupFailed!, checksNotRun: 1 } } };
    expect(resultView(one, setup).rows.find((entry) => entry.key === "checked")?.text).toBe("Not checked · setup failed, 1 check did not run");
  });

  it("says Stopped, with its own mark and no cause, for an item the engineer stopped, and keeps the failed mark for a failed one", () => {
    const view = resultView(stopped({ state: "stopped" }), setup);
    expect(view.failure).toBe("Stopped at Build, step 2 of 2");
    expect(view.failureMark).toMatchObject({ symbol: "■", word: "stopped", tone: "muted" });
    expect(resultView(stopped(), setup).failureMark).toMatchObject({ symbol: "✕", word: "failed" });
  });
});

describe("an Ask item that read several repos", () => {
  const answer = { name: "Answer", stage: "working", state: "passed", agentId: "architect", data: "repo-and-diff", doneWhen: "agent finishes", attempts: [attempt({ said: said() })] };
  const reads = [
    { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: "4f1c2aa0000000000000000000000000000000aa", opened: 14 },
    { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", commit: "9be07d3000000000000000000000000000000000", opened: 9 },
    { repoId: "inventory-service", folder: "inventory-service", role: "also", branch: "develop", commit: "21a5c0e000000000000000000000000000000000", opened: 0 },
  ];
  const ask = (over: Record<string, unknown> = {}) => item([answer], { kind: "investigation", workflowId: "builtin/ask", outcome: { kind: "done", detail: "Nothing changed: the output is the result." }, reads, ...over });
  const rows = (record: ItemRecord) => Object.fromEntries(resultView(record, setup).rows.map((row) => [row.key, row]));

  it("lists each repo with its branch, commit and part under Read", () => {
    expect(rows(ask()).read).toMatchObject({
      label: "Read",
      repoLines: ["orders-api main · 4f1c2aa · main repo", "payments-api main · 9be07d3 · also read", "inventory-service develop · 21a5c0e · also read"],
    });
  });

  it("leaves out the branch and commit a repo has none of yet", () => {
    const early = ask({ reads: [{ repoId: "orders-api", folder: "orders-api", role: "main" }, reads[1]] });
    expect(rows(early).read?.repoLines).toEqual(["orders-api · main repo", "payments-api main · 9be07d3 · also read"]);
  });

  describe("a branch or tag that changed in a repo it only read", () => {
    const withRefs = (...refs: object[]) => ask({ steps: [{ ...answer, attempts: [attempt({ said: said(), readRefs: refs })] }] });

    it("raises one point under Read, with the repo and the words", () => {
      expect(rows(withRefs({ repoId: "payments-api", changes: ["branch side was created"] })).read?.points).toEqual(["Branch side was created in payments-api during a step"]);
    });

    it("lists every ref of a repo in one point, and one point for each repo", () => {
      const refs = [
        { repoId: "payments-api", changes: ["branch side was created", "tag v1 was created"] },
        { repoId: "inventory-service", changes: ["branch main changed"] },
      ];
      expect(rows(withRefs(...refs)).read?.points).toEqual(["Branch side was created; tag v1 was created in payments-api during a step", "Branch main changed in inventory-service during a step"]);
    });

    it("counts the changes the record did not keep in its \"and N more\"", () => {
      const kept = Array.from({ length: 20 }, (_, index) => `tag t${index} was created`);
      const record = withRefs({ repoId: "payments-api", changes: kept, more: 6 });
      expect(rows(record).read?.points).toEqual(["Tag t0 was created; tag t1 was created; tag t2 was created; tag t3 was created; tag t4 was created; and 21 more in payments-api during a step"]);
    });

    it("joins the attempts, names a ref once, and cuts a long list", () => {
      const many = Array.from({ length: 7 }, (_, index) => `branch b${index} was created`);
      const record = ask({ steps: [{ ...answer, attempts: [attempt({ readRefs: [{ repoId: "payments-api", changes: ["tag v1 was created"] }] }), attempt({ attempt: 2, readRefs: [{ repoId: "payments-api", changes: ["tag v1 was created", ...many] }] })] }] });
      expect(rows(record).read?.points).toEqual(["Tag v1 was created; branch b0 was created; branch b1 was created; branch b2 was created; branch b3 was created; and 3 more in payments-api during a step"]);
    });

    it("has no point when no ref changed", () => {
      expect(rows(ask()).read?.points).toBeUndefined();
    });

    it("shows the Read row with the point also on the card of an answer that changed nothing", () => {
      const noChange = ask({ outcome: { kind: "done", detail: "Nothing changed: no change needed." }, steps: [{ ...answer, attempts: [attempt({ said: said({ headline: "No change needed." }), readRefs: [{ repoId: "payments-api", changes: ["tag v1 was created"] }] })] }] });
      const view = resultView(noChange, setup);
      expect(view.rows.find((row) => row.key === "read")?.points).toEqual(["Tag v1 was created in payments-api during a step"]);
    });
  });

  it("says read-only in all the repos under Changed", () => {
    expect(rows(ask()).changed?.text).toBe("Nothing: read-only in all 3 repos");
  });

  it("says under Changed which files a step that may not edit wrote and Tokama put back", () => {
    const wrote = ask({ steps: [{ ...answer, name: "Ask", attempts: [attempt({ said: said(), discarded: 2 })] }] });
    expect(rows(wrote).changed?.text).toBe("Nothing kept. Ask changed 2 files; discarded");
    const one = ask({ steps: [{ ...answer, name: "Ask", attempts: [attempt({ said: said(), discarded: 1 })] }] });
    expect(rows(one).changed?.text).toBe("Nothing kept. Ask changed 1 file; discarded");
  });

  it("says per repo what was opened under Sent out: at least N files, and a repo in the agent's folder with no file opened is not nothing sent", () => {
    const sent = rows(ask()).sent;
    expect(sent).toMatchObject({ text: `Code and diffs to Claude Code${NOT_COUNTED}`, mark: { symbol: "↗" } });
    expect(sent?.repoLines).toEqual(["orders-api · opened at least 14 files", "payments-api · opened at least 9 files", "inventory-service · in the agent's folder, no file opened"]);
  });

  it("does not say no file was read for a repo when the agent ran commands: its file tools opened none, and a command may have read it", () => {
    const counted = ask({ steps: [{ ...answer, name: "Ask", attempts: [attempt({ said: said(), ran: { commands: 7, files: 0, questions: 0, errors: 0 } })] }] });
    const sent = rows(counted).sent;
    expect(sent?.text).toBe("Code and diffs to Claude Code · plus the output of 7 commands");
    expect(sent?.repoLines).toEqual([
      "orders-api · opened at least 14 files",
      "payments-api · opened at least 9 files",
      "inventory-service · in the agent's folder, no file opened with its file tools · it may have read some through its 7 commands",
    ]);
    const one = ask({ steps: [{ ...answer, name: "Ask", attempts: [attempt({ said: said(), ran: { commands: 1, files: 0, questions: 0, errors: 0 } })] }] });
    expect(rows(one).sent?.repoLines?.[2]).toContain("through its 1 command");
  });

  it("says not known for a repo whose count the engine did not give, never 0 files", () => {
    const unknown = ask({ reads: reads.map(({ repoId, folder, role, branch, commit }) => ({ repoId, folder, role, branch, commit })) });
    expect(rows(unknown).sent?.repoLines).toEqual(["orders-api · not known", "payments-api · not known", "inventory-service · not known"]);
  });

  it("says nothing per repo when nothing left the machine", () => {
    const local = ask({ steps: [{ ...answer, agentId: "local-builder", data: "none" }] });
    expect(rows(local).sent).toMatchObject({ text: "Nothing to a cloud AI" });
    expect(rows(local).sent?.repoLines).toBeUndefined();
  });

  it("is the same as today for an item of one repo", () => {
    const one = ask({ reads: undefined });
    expect(rows(one).read).toBeUndefined();
    expect(rows(one).changed?.text).toBe("Nothing: read-only");
    expect(rows(one).sent?.repoLines).toBeUndefined();
  });
});

describe("the agent's side of an item whose step ran again", () => {
  const scopeOf = (attempts: object[]) => {
    const words = resultView(item([plan, { ...build, attempts }, checks, review]), setup).words;
    return words?.kind === "said" ? [words.scope, words.headline] : undefined;
  };

  it("is about the whole change when the last attempt wrote its SINCE line", () => {
    expect(scopeOf([attempt({ why: "first", said: said() }), attempt({ attempt: 2, why: "checks_failed", said: said({ headline: "Receipt total includes tax and rounds half up.", since: "Fixed the rounding." }) })])).toEqual(["whole", "Receipt total includes tax and rounds half up."]);
  });

  it("is only about its last run when the attempt was asked for the whole change and left the line out", () => {
    expect(scopeOf([attempt({ why: "first", said: said() }), attempt({ attempt: 2, why: "changes_requested", said: said({ headline: "Fixed the lint error in root-install.ts." }) })])).toEqual(["last_run", "Fixed the lint error in root-install.ts."]);
  });

  it("is only about its last run for a later attempt that has no recorded reason, and has no label after a run that failed", () => {
    expect(scopeOf([attempt({ said: said() }), attempt({ attempt: 2, said: said({ headline: "Ran again." }) })])).toEqual(["last_run", "Ran again."]);
    expect(scopeOf([attempt({ result: "run_failed" }), attempt({ attempt: 2, said: said({ headline: "Second run." }) })])).toEqual([undefined, "Second run."]);
  });

  it("has no label of its own for a first attempt", () => {
    expect(scopeOf([attempt({ why: "first", said: said() })])).toEqual([undefined, "Receipt total now includes tax."]);
    expect(scopeOf([attempt({ said: said() })])).toEqual([undefined, "Receipt total now includes tax."]);
  });
});

describe("a findings item that was asked a follow-up", () => {
  const findings = { evidence: [{ where: "src/total.ts:12", what: "the rounding" }], moreEvidence: 0, next: "Revert the deploy." };
  const answer = { name: "Answer", stage: "review", state: "passed", agentId: "analyst", data: "repo-and-diff", doneWhen: "agent finishes", attempts: [attempt({ said: said({ headline: "Rounding drops cents.", findings }) }), attempt({ attempt: 2, said: said({ headline: "Not before 14:05." }), reply: { toAttempt: 1, sameSession: true, followUp: true } })] };
  const asked = [{ question: "Did it fail before?", answer: "Not before 14:05.", session: "same", newEvidence: [{ where: "error log", what: "no errors" }], at: 1 }];
  const delivered = (over: Record<string, unknown> = {}) => item([answer], { kind: "investigation", workflowId: "builtin/ask", outcome: { kind: "done", detail: "Findings delivered." }, followUps: asked, ...over });

  it("is titled Done · findings delivered, and says the cause of the findings, not the answer to the follow-up", () => {
    const view = resultView(delivered(), setup);
    expect(view.heading).toBe("Done · findings delivered");
    expect(view.failure).toBeUndefined();
    expect(view.words).toMatchObject({ kind: "said", headline: "Rounding drops cents.", findings: { next: "Revert the deploy." } });
  });

  it("is a stopped result when the engineer stopped at the findings: a grey ■ and the findings stay", () => {
    const view = resultView(delivered({ state: "stopped", outcome: { kind: "stopped", detail: "Stopped at the findings." } }), setup);
    expect(view.failure).toBe("Stopped · you stopped at the findings");
    expect(view.failureMark.word).toBe("stopped");
    expect(view.words).toMatchObject({ headline: "Rounding drops cents.", findings: { next: "Revert the deploy." } });
  });

  it("takes the follow-ups and what they added into Start work from this…", () => {
    const text = followUpText(delivered()) ?? "";
    expect(text).toContain("Follow-ups:\n- You asked: Did it fail before?\n  The answer: Not before 14:05.");
    expect(text).toContain("- error log: no errors");
    expect(text.indexOf("Evidence:")).toBeGreaterThan(text.indexOf("Follow-ups:"));
    expect(text).toContain("Next step: Revert the deploy.");
  });
});

describe("Repo MCP servers not started", () => {
  type Reason = "off" | "not_approved" | "changed" | "unchecked";
  /** Names as "sql" (switched off) or "sql:changed". */
  const left = (name: string) => {
    const [server = name, reason = "off"] = name.split(":");
    return { name: server, reason: reason as Reason };
  };
  const skipping = (...attempts: string[][]) => ({ ...plan, attempts: attempts.map((names, index) => attempt({ attempt: index + 1, ...(names.length > 0 && { repoServersSkipped: names.map(left) }) })) });
  const noteOf = (record: ItemRecord, repos = setup) => resultView(record, repos).rows.find((row) => row.key === "sent")?.notes?.[0];
  const notesOf = (record: ItemRecord, repos = setup) => resultView(record, repos).rows.find((row) => row.key === "sent")?.notes ?? [];

  it("counts the different names over all attempts and steps, not a sum per attempt", () => {
    const note = noteOf(item([skipping(["sql", "logs"], ["sql"], []), { ...review, attempts: [attempt({ repoServersSkipped: [left("logs"), left("metrics")] })] }]));
    expect(note?.text).toBe("Repo MCP servers not started (3)");
    expect(note?.mark).toMatchObject({ symbol: "–", word: "not started", tone: "muted" });
  });

  it("keeps the reason of the first attempt that names a server", () => {
    const notes = notesOf(item([skipping(["sql:changed", "logs"], ["sql", "logs:unchecked"])]));
    expect(notes.map((note) => note.text)).toEqual(["Repo MCP servers not started (1)", "Repo MCP servers not started (1) · new or changed since you turned them on"]);
  });

  it("counts by reason: off, new or changed since you turned them on, and a separate point for servers it could not check", () => {
    const notes = notesOf(item([skipping(["sql", "logs", "metrics:not_approved", "docs:changed", "hdr:unchecked"])]));
    expect(notes.map((note) => note.text)).toEqual(["Repo MCP servers not started (2)", "Repo MCP servers not started (2) · new or changed since you turned them on", "MCP servers Tokama could not check (1)"]);
    // Off and new-or-changed link to Edit repo; the servers it could not check have no link, since no switch starts them.
    expect(notes.map((note) => note.repoId)).toEqual(["orders-api", "orders-api", undefined]);
    expect(notes[2]?.mark).toMatchObject({ symbol: "–", tone: "muted" });
    expect(notes[2]?.hint).toBe("1 MCP server could not be checked. Its definition is hidden, so Tokama does not start it in a repo that defines Codex servers.");
    expect(noteOf(item([skipping(["a:unchecked", "b:unchecked"])]))?.hint).toBe("2 MCP servers could not be checked. Their definitions are hidden, so Tokama does not start them in a repo that defines Codex servers.");
  });

  it("makes one point for one reason, with no suffix for servers that are only switched off", () => {
    expect(notesOf(item([skipping(["sql", "logs"])]))).toHaveLength(1);
    expect(notesOf(item([skipping(["a:unchecked"])])).map((note) => note.text)).toEqual(["MCP servers Tokama could not check (1)"]);
    expect(notesOf(item([skipping(["a:not_approved"])])).map((note) => note.text)).toEqual(["Repo MCP servers not started (1) · new or changed since you turned them on"]);
  });

  it("is a grey note under the Sent out row, after the points, and not a warning", () => {
    const row = resultView(item([skipping(["sql", "logs"])]), setup).rows.find((entry) => entry.key === "sent")!;
    expect(row.mark?.symbol).toBe("↗");
    expect(row.points).toBeUndefined();
    expect(row.notes).toHaveLength(1);
    expect(row.notes?.[0]?.mark.tone).not.toBe("warn");
  });

  it("says one server in the same words, and its hint is about one server, as the board says it", () => {
    const note = noteOf(item([skipping(["sql"])]));
    expect(note?.text).toBe("Repo MCP servers not started (1)");
    expect(note?.hint).toBe("orders-api defines 1 MCP server. It is switched off for this repo, so no step started it. Your own MCP servers were not affected.");
    expect(noteOf(item([skipping(["sql", "logs"])]))?.hint).toBe("orders-api defines 2 MCP servers. They are switched off for this repo, so no step started them. Your own MCP servers were not affected.");
    expect(noteOf(item([skipping(["sql:changed"])]))?.hint).toBe("orders-api defines 1 MCP server. It is new or changed since you turned the repo's servers on, so no step started it. Your own MCP servers were not affected.");
  });

  it("links to Edit repo of the item's repo while it is in the setup, and says no more when the repo was removed", () => {
    expect(noteOf(item([skipping(["sql"])]))?.repoId).toBe("orders-api");
    const removed = noteOf(item([skipping(["sql"])]), { ...setup, repos: [] });
    expect(removed?.text).toBe("Repo MCP servers not started (1)");
    expect(removed?.repoId).toBeUndefined();
  });

  it("has no note when no attempt left a server out: the switch was on with all approved, the agent's MCP was off, or no repo defines one", () => {
    expect(noteOf(item([skipping([], [])]))).toBeUndefined();
    expect(noteOf(item([plan, build, checks, review]))).toBeUndefined();
  });

  it("has no note on a local step, which starts no MCP server and says nothing was sent", () => {
    const local = { ...build, attempts: [attempt({ repoServersSkipped: [left("sql")] })] };
    const row = resultView(item([local]), setup).rows.find((entry) => entry.key === "sent")!;
    expect(row.text).toBe("Nothing to a cloud AI");
    expect(row.notes).toBeUndefined();
  });

  it("keeps the point on an item that failed", () => {
    const failed = item([skipping(["sql"])], { state: "failed", outcome: undefined });
    expect(noteOf(failed)?.text).toBe("Repo MCP servers not started (1)");
  });
});
