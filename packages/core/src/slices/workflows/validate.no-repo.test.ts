// Workflows that can run with no repo: one that uses none, and one whose repos are optional to read.
import { describe, expect, it } from "vitest";
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { WorkflowRef } from "../../kernel/schemas/index.js";
import { validateWorkflow, type AgentLocation } from "./validate.js";

const AGENTS: ReadonlyMap<string, AgentLocation> = new Map([
  ["cloud-analyst", { cloud: true }],
  ["local-analyst", { cloud: false }],
  ["cloud-reviewer", { cloud: true }],
]);
const readInstructions = async (): Promise<Result<string, string>> => (Math.random() < 2 ? ok("Look.\n") : err("never"));

const validate = (text: string) => validateWorkflow(text, { ref: "personal/look" as WorkflowRef, source: { kind: "personal" }, agents: AGENTS, readInstructions });
const problems = async (text: string) => {
  const result = await validate(text);
  if (result.ok) throw new Error("expected problems, got a workflow");
  return result.error;
};
const record = async (text: string) => {
  const result = await validate(text);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

/** A workflow with no `uses.repos`: it uses no repo. Tests change one line. */
const NONE = `format: 1
name: Look into it
steps:
  - id: look
    name: Look
    agent: local-analyst
    instructions: Look.
    done_when: you approve
finish: [findings]
`;
/** A read-only workflow with no repo word in start.needs: a repo is optional. */
const OPTIONAL = `format: 1
name: Look into it
uses:
  repos: read
start:
  needs: [text]
steps:
  - id: look
    name: Look
    agent: local-analyst
    instructions: Look.
    done_when: you approve
    data: repo-and-diff
finish: [findings]
`;
const edit = (base: string, from: string, to: string) => {
  if (!base.includes(from)) throw new Error(`not in the text: ${from}`);
  return base.replace(from, to);
};

describe("a repo's own workflow", () => {
  const inRepo = { ref: "orders-api/look" as WorkflowRef, source: { kind: "repo", repoId: "orders-api" as never, file: ".tokama/workflows/look.yaml" }, agents: AGENTS, readInstructions } as const;

  it("is refused when it has no uses.repos, because it could never start", async () => {
    const result = await validateWorkflow(NONE, inRepo);
    expect(result).toMatchObject({ ok: false, error: [{ message: expect.stringContaining("Add uses.repos: read, or move the file to your personal workflows folder") }] });
  });

  it("is accepted with uses.repos: read", async () => {
    expect((await validateWorkflow(OPTIONAL, inRepo)).ok).toBe(true);
  });
});

describe("a workflow that uses no repo", () => {
  it("is a workflow with no uses.repos, and its record names no repo", async () => {
    const workflow = await record(NONE);
    expect(workflow.source).toEqual({ kind: "personal" });
    expect(workflow.uses.repos).toEqual({ named: [] });
    expect(workflow.start.needs).toEqual(["text"]);
  });

  it.each(["findings", "document", "outside-changes"])("may finish with %s", async (word) => {
    expect((await validate(edit(NONE, "finish: [findings]", `finish: [${word}]`))).ok).toBe(true);
  });

  it("refuses a repo word in start.needs, since there is no repo to pick", async () => {
    expect(await problems(edit(NONE, "steps:", "start:\n  needs: [text, repo]\nsteps:"))).toEqual([
      { line: 4, message: '"needs" asks for a repo, but the workflow has no uses.repos, so it uses no repo. Add uses.repos: read or edit, or take repo out of start.needs.' },
    ]);
  });

  it.each(["commit", "pull-request"])("refuses finish: %s", async (word) => {
    expect(await problems(edit(NONE, "finish: [findings]", `finish: [${word}]`))).toEqual([
      { line: 9, message: `"finish: ${word}" commits to a repo, but this workflow uses no repo. A workflow with no repo finishes with findings, document or outside-changes.` },
    ]);
  });

  it("refuses data: repo-and-diff and suggests results", async () => {
    expect(await problems(edit(NONE, "done_when: you approve", "done_when: you approve\n    data: repo-and-diff"))).toEqual([
      { line: 9, message: 'Step "look" has data: repo-and-diff, but this workflow uses no repo, so there is no repo or diff to send. Use data: results.' },
    ]);
  });

  it("accepts data: results, also on a cloud step", async () => {
    const text = edit(edit(NONE, "agent: local-analyst", "agent: cloud-analyst"), "done_when: you approve", "done_when: you approve\n    data: results");
    expect((await record(text)).steps[0]!.data).toBe("results");
  });

  it("tells a cloud step with no data rule to use results, not repo-and-diff", async () => {
    const [problem] = await problems(edit(NONE, "agent: local-analyst", "agent: cloud-analyst"));
    expect(problem!.message).toBe('Step "look" runs on "cloud-analyst", a cloud agent, so it must say what may leave this machine: add data: summary-after-approval or data: results.');
  });

  it("tells a cloud step with data: none to use results", async () => {
    const text = edit(edit(NONE, "agent: local-analyst", "agent: cloud-analyst"), "done_when: you approve", "done_when: you approve\n    data: none");
    expect((await problems(text)).map((p) => p.message)).toEqual([
      'Step "look" has data: none, but "cloud-analyst" is a cloud agent and would get nothing. Use summary-after-approval or results, or a local agent.',
    ]);
  });

  it("refuses done_when: checks pass", async () => {
    const text = edit(NONE, "done_when: you approve", "done_when: checks pass\n    checks: [./verify.sh]");
    expect(await problems(text)).toEqual([
      { line: 8, message: 'Step "look" waits for checks to pass, but this workflow can run with no repo, and there is no repo to run checks in. Use done_when: you approve or agent finishes, and take out the checks.' },
    ]);
  });

  it("refuses checks: from-repo", async () => {
    const text = edit(NONE, "done_when: you approve", "done_when: you approve\n    checks: from-repo");
    expect(await problems(text)).toEqual([
      { line: 9, message: 'Step "look" waits for the repo\'s checks, but this workflow can run with no repo, and there is no repo to run checks in. Use done_when: you approve or agent finishes, and take out the checks.' },
    ]);
  });

  it("refuses a reviewer step, which judges a change in a repo", async () => {
    const text = edit(NONE, "finish:", "  - id: judge\n    name: Judge\n    agent: cloud-reviewer\n    instructions: Judge.\n    done_when: reviewer approves\n    data: results\nfinish:");
    expect((await problems(text)).map((p) => p.message)).toEqual([
      'Step "judge" waits for a reviewer, who judges a change in a repo, but this workflow can run with no repo. Use done_when: you approve.',
    ]);
  });

  it("refuses a setup command, which would never run", async () => {
    expect(await problems(edit(NONE, "steps:", "setup: pnpm install\nsteps:"))).toEqual([
      { line: 3, message: '"setup" runs in a repo\'s worktree, but this workflow uses no repo, so it would never run.' },
    ]);
  });

  it("keeps the refusal of a cloud results step that sees results from connections", async () => {
    const text = `format: 1
name: Look into it
uses:
  connections: { boards: read }
steps:
  - id: fetch
    name: Fetch
    agent: local-analyst
    instructions: Fetch.
    uses: { connections: { boards: read } }
  - id: write
    name: Write
    agent: cloud-analyst
    instructions: Write.
    sees: [fetch]
    data: results
finish: [findings]
`;
    expect((await problems(text)).map((p) => p.message)).toEqual([
      'Step "write" sends the repo to a cloud agent with no summary to approve, so it cannot see "fetch", which has results from connections. Use data: summary-after-approval.',
    ]);
  });
});

describe("a workflow whose repos are optional", () => {
  it("is read-only with no repo word in start.needs, and takes zero or more repos", async () => {
    const workflow = await record(OPTIONAL);
    expect(workflow.uses.repos).toEqual({ picked: "read", named: [] });
    expect(workflow.start.needs).toEqual(["text"]);
  });

  it("keeps data: repo-and-diff, which an item with no repo narrows to results at Start", async () => {
    expect((await record(OPTIONAL)).steps[0]!.data).toBe("repo-and-diff");
  });

  it("refuses data: results, which says no repo content goes out, when a repo may be given", async () => {
    expect(await problems(edit(OPTIONAL, "data: repo-and-diff", "data: results"))).toEqual([
      { line: 13, message: 'Step "look" has data: results, which sends no repo content, but this workflow may get a repo. Use data: repo-and-diff, or take uses.repos out of the workflow.' },
    ]);
  });

  it("refuses repos: edit with no repo word: a repo to edit is always picked", async () => {
    expect((await problems(edit(OPTIONAL, "repos: read", "repos: edit"))).map((p) => p.message)).toEqual([
      '"repos: edit" gives access to the repos picked at Start, but start.needs asks for no repo. Add repo to start.needs, or name the repos.',
    ]);
  });

  it("refuses done_when: checks pass and checks: from-repo, as there may be no repo", async () => {
    const pass = edit(OPTIONAL, "done_when: you approve", "done_when: checks pass\n    checks: from-repo");
    expect((await problems(pass)).map((p) => p.line)).toEqual([12]);
    const fromRepo = edit(OPTIONAL, "done_when: you approve", "done_when: agent finishes\n    checks: from-repo");
    expect((await problems(fromRepo)).map((p) => p.line)).toEqual([13]);
  });

  it("refuses finish: commit, as it reads", async () => {
    expect((await problems(edit(OPTIONAL, "finish: [findings]", "finish: [commit]"))).map((p) => p.message)).toEqual([
      '"finish: commit" needs a repo with edit access, but uses.repos gives none.',
    ]);
  });

  it("still takes a repo word, and then needs no narrowing", async () => {
    const workflow = await record(edit(OPTIONAL, "needs: [text]", "needs: [text, repo]"));
    expect(workflow.uses.repos.picked).toBe("read");
  });
});
