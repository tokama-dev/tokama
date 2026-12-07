// Workflows that ship with Tokama, as the YAML an engineer would write. They load through the same
// validator as repo workflows, and can be copied into a repo's `.tokama/workflows/` as they are.
import { sha256Hex } from "../../kernel/hash/index.js";

const QUICK_CHANGE = `# You review the change yourself. Tokama runs the repo's checks first, when it has any, and shows
# what failed with the diff. Approve commits the diff you saw; Request changes runs the step again
# with your note and the output of a failed check. With "Commit by itself when the checks pass" on
# at Start, Tokama asks nothing: a failed check goes back to the builder (up to 3 attempts), and a
# pass commits.
format: 1
name: Quick change
icon: bolt
color: rose
uses:
  repos: edit
start:
  needs: [text, repo]
steps:
  - id: change
    name: Change
    agent: builder
    instructions: |
      Make the change described below in this repository, keeping the diff small: change only what the task needs.
      When you finish, Tokama runs the repo's check commands if the repo has any, and sends you the output of one that fails.
      If the repo has none, no checks run: do not count on them.
      Do not promise that checks will run or will be the first run: say only what you ran yourself.
    done_when: you approve
    max_attempts: 3
    data: repo-and-diff
finish: [commit]
`;

const PLAN_AND_BUILD = `format: 1
name: Plan and build
icon: list-check
color: teal
uses:
  repos: edit
start:
  needs: [text, repo]
steps:
  - id: plan
    name: Plan
    agent: architect
    instructions: |
      Read the task and the code around it, then write a short plan: the files to change,
      the tests to add and the risks. Do not edit the repo's files.
    done_when: you approve
    data: repo-and-diff
  - id: build
    name: Build
    agent: builder
    instructions: |
      Make the change the approved plan describes, keeping the diff small.
      When you finish, Tokama runs the repo's checks and sends you what fails.

      The approved plan:
      {{ plan.summary }}
    sees: [plan]
    done_when: checks pass
    checks: from-repo
    if_failed: retry
    max_attempts: 3
    data: repo-and-diff
  - id: review
    name: Review
    agent: reviewer
    instructions: |
      Review the change in this worktree against the approved plan. Judge the diff and the
      check output, not the builder's account. Say what must change, with a file and line each.

      The approved plan:
      {{ plan.summary }}
    sees: [plan]
    done_when: reviewer approves
    if_changes_requested:
      back: build
    data: repo-and-diff
finish: [commit]
`;

const ASK = `# Answers a question about the repo and changes no file: the agent reads, and nothing is committed.
format: 1
name: Ask
icon: circle-question
color: sand
uses:
  repos: read
start:
  needs: [text, repo]
steps:
  - id: answer
    name: Answer
    agent: analyst
    instructions: |
      Answer the question below about this repository. Read the code you need. Do not edit the repo's files.
      Start with the answer in one or two sentences. Then give the reasons, each with a file and line.
      If the question is "how hard" or "how long", name the files that would change and the main risk.
      If you could not find something, say so. Do not guess, and do not write a plan unless asked.
      If the cause is not in this repository, say where the evidence points: which service or boundary,
      and what you saw there (for example "the text already arrives cut from billing-api"). Then stop.
      That is a complete answer, not a failure.
    done_when: agent finishes
    data: repo-and-diff
finish: [findings]
`;

const REVIEW_ONLY = `format: 1
name: Review code
icon: eye
color: plum
uses:
  repos: read
start:
  needs: [text, repo]
steps:
  - id: review
    name: Review
    agent: reviewer
    instructions: |
      Review the code the task below points at. Read it, do not change it.
      Report what is wrong or risky, with a file and line for each finding.
    done_when: agent finishes
    data: repo-and-diff
finish: [findings]
`;

const INVESTIGATE_INCIDENT = `# Finds the cause of an incident from logs, telemetry and, when you give it repos, code, with your own
# command-line logins, and changes nothing. A repo is optional: with none, the item works in its own
# empty scratch folder and sends the agent nothing but the text and the earlier results. A second
# step tries to prove the report wrong. You approve it or ask for another go.
format: 1
name: Investigate incident
icon: magnifying-glass
color: clay
uses:
  repos: read
start:
  needs: [text]
  notify: true
budget:
  time: 45m
steps:
  - id: investigate
    name: Investigate
    agent: investigator
    instructions: |
      The text below is a complaint or alert about a live system, as it was posted. Find the cause.
      Change nothing: only read. You have the engineer's own command-line logins in the shell.
      If the engineer gave you repos, they are in your working folder, read-only; if not, the folder is empty and the evidence is in the systems you can reach.
      Write the report with these sections: Summary, Impact, Evidence (each query or command and its key rows),
      Root cause (with file and line when the cause is in code you were given), Recommended fix, Prevention.
      Write resource ids and queries in full, never shortened.
      Under Evidence, list each check of your method that you skipped, and why you skipped it.
      If you found no cause, say what you ruled out and what access is missing.
    done_when: agent finishes
    data: repo-and-diff
  - id: challenge
    name: Challenge
    agent: investigator
    instructions: |
      Try to prove the report below wrong. Run its two strongest queries or commands again, and one that
      would show a different cause. Read the code line it names, if it names one and you were given the code. Always check the
      deploys and the merged pull requests of the incident day, even when the report names none.
      Do not repeat the whole investigation. Change nothing.
      Then write the final report in the same sections: keep what holds, correct what does not,
      write resource ids and queries in full, and list each check of the method that was skipped, and why.

      The report:
      {{ investigate.summary }}
    sees: [investigate]
    done_when: you approve
    max_attempts: 3
    data: repo-and-diff
finish: [findings]
`;

/** Built-in workflows by id; their refs are `builtin/<id>`. */
export const BUILTIN_WORKFLOWS: ReadonlyMap<string, string> = new Map([
  ["quick-change", QUICK_CHANGE],
  ["plan-and-build", PLAN_AND_BUILD],
  ["ask", ASK],
  ["review-only", REVIEW_ONLY],
  ["investigate-incident", INVESTIGATE_INCIDENT],
]);

/** The version of a built-in workflow: 8 hex of a hash of its file in this build; undefined for an id that does not ship. */
export function builtinWorkflowVersion(id: string): string | undefined {
  const text = BUILTIN_WORKFLOWS.get(id);
  return text === undefined ? undefined : sha256Hex(text, 8);
}
