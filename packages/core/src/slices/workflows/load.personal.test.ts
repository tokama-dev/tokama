import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPersonalWorkflows, loadWorkflows, type WorkflowLoad } from "./index.js";
import type { AgentLocation } from "./validate.js";

const AGENTS: ReadonlyMap<string, AgentLocation> = new Map([["analyst", { cloud: false }]]);

const WORKFLOW = `format: 1
name: Look into a page
steps:
  - id: look
    name: Look
    agent: analyst
    instructions: look.md
    done_when: you approve
finish: [findings]
`;

let root: string;
let dir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-personal-")));
  dir = join(root, "workflows");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Writes `<dir>/<id>/<name>` for each file. */
function personal(id: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, id, name, ".."), { recursive: true });
    writeFileSync(join(dir, id, name), text);
  }
}
const problemsOf = (load: WorkflowLoad | undefined) => (load && !load.ok ? load.problems.map((problem) => problem.message) : undefined);

describe("personal workflows", () => {
  it("are none when the folder is missing", async () => {
    expect(await loadPersonalWorkflows(dir, AGENTS)).toEqual([]);
  });

  it("load as personal/<id> with the instruction files beside the workflow, and no path in the record", async () => {
    personal("page-review", { "workflow.yaml": WORKFLOW, "look.md": "Look at the page.\n" });
    const [load, ...rest] = await loadPersonalWorkflows(dir, AGENTS);
    expect(rest).toEqual([]);
    expect(load).toMatchObject({ ok: true, workflow: { ref: "personal/page-review", id: "page-review", source: { kind: "personal" } } });
    if (!load?.ok) throw new Error("expected a workflow");
    expect(load.workflow.steps[0]!.instructions).toEqual({ file: "look.md", text: "Look at the page.\n" });
    expect(JSON.stringify(load)).not.toContain(root);
  });

  it("are listed after the repos' workflows and before the built-ins by loadWorkflows", async () => {
    personal("page-review", { "workflow.yaml": WORKFLOW, "look.md": "Look.\n" });
    const loads = await loadWorkflows({ repos: [], agents: AGENTS, personalDir: dir });
    const refs = loads.map((load) => (load.ok ? load.workflow.ref : load.ref));
    expect(refs.slice(0, 2)).toEqual(["personal/page-review", "builtin/quick-change"]);
  });

  it("report the same problems as a repo's workflows, with their line, under the personal origin", async () => {
    personal("page-review", { "workflow.yaml": WORKFLOW.replace("agent: analyst", "agent: nobody"), "look.md": "Look.\n" });
    const [load] = await loadPersonalWorkflows(dir, AGENTS);
    expect(load).toMatchObject({ ok: false, ref: "personal/page-review", origin: "personal", file: "workflows/page-review/workflow.yaml" });
    expect(problemsOf(load)?.[0]).toContain('uses agent "nobody"');
  });

  it("report a missing instructions file", async () => {
    personal("page-review", { "workflow.yaml": WORKFLOW });
    expect(problemsOf((await loadPersonalWorkflows(dir, AGENTS))[0])).toEqual(['Step "look": the instructions file "look.md" does not exist.']);
  });

  it("report a folder with no workflow.yaml", async () => {
    mkdirSync(join(dir, "empty"), { recursive: true });
    expect(problemsOf((await loadPersonalWorkflows(dir, AGENTS))[0])).toEqual(['The folder "workflows/empty" has no workflow.yaml.']);
  });

  it("report a folder whose name is not a workflow id", async () => {
    personal("Page Review", { "workflow.yaml": WORKFLOW, "look.md": "Look.\n" });
    const [load] = await loadPersonalWorkflows(dir, AGENTS);
    expect(load).toMatchObject({ ok: false, origin: "personal", file: "workflows/Page Review/workflow.yaml" });
    expect(problemsOf(load)?.[0]).toContain("is not a valid workflow id");
  });

  it("do not follow a linked folder, and say so", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "workflow.yaml"), WORKFLOW);
    mkdirSync(dir, { recursive: true });
    symlinkSync(elsewhere, join(dir, "linked"));
    const loads = await loadPersonalWorkflows(dir, AGENTS);
    expect(loads).toHaveLength(1);
    expect(loads[0]).toMatchObject({ ok: false, file: "workflows/linked" });
    expect(problemsOf(loads[0])?.[0]).toContain("doesn't follow links");
  });

  it("do not follow a linked workflow.yaml or instructions file", async () => {
    const elsewhere = join(root, "elsewhere.yaml");
    writeFileSync(elsewhere, WORKFLOW);
    personal("linked-file", { "look.md": "Look.\n" });
    symlinkSync(elsewhere, join(dir, "linked-file", "workflow.yaml"));
    personal("linked-instructions", { "workflow.yaml": WORKFLOW });
    symlinkSync(join(root, "elsewhere.yaml"), join(dir, "linked-instructions", "look.md"));
    const loads = await loadPersonalWorkflows(dir, AGENTS);
    expect(loads.every((load) => !load.ok)).toBe(true);
    expect(loads.flatMap((load) => problemsOf(load) ?? []).every((message) => message.includes("follow links"))).toBe(true);
  });
});
