import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkflowRecordSchema } from "../../kernel/schemas/index.js";
import { BUILTIN_WORKFLOWS, loadBuiltins, loadWorkflows, workflowJsonSchema, type WorkflowLoad } from "./index.js";
import type { AgentLocation } from "./validate.js";

const AGENTS: ReadonlyMap<string, AgentLocation> = new Map([
  ["analyst", { cloud: true }],
  ["architect", { cloud: true }],
  ["builder", { cloud: true }],
  ["investigator", { cloud: true }],
  ["reviewer", { cloud: true }],
]);

const workflow = (name: string, instructions = "Do the work.") => `format: 1
name: ${name}
uses:
  repos: read
start:
  needs: [text, repo]
steps:
  - id: work
    name: Work
    agent: builder
    instructions: ${instructions}
    data: repo-and-diff
finish: [findings]
`;

let root: string;
let outside: string;
beforeEach(() => {
  // realpath: on macOS the temp folder is behind the /var -> /private/var link.
  root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-workflows-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "tokama-workflows-outside-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Makes a repo folder with the given files under `.tokama/workflows/`. */
function repo(id: string, files: Record<string, string> = {}): { id: string; path: string } {
  const path = join(root, id);
  const dir = join(path, ".tokama", "workflows");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return { id, path };
}

const workflowsDir = (repoPath: string) => join(repoPath, ".tokama", "workflows");
const failures = (loads: WorkflowLoad[]) => loads.filter((load) => !load.ok);
const loaded = (loads: WorkflowLoad[]) => loads.flatMap((load) => (load.ok ? [load.workflow] : []));

describe("loadWorkflows", () => {
  it("loads each repo's workflows as <repo>/<id>, keeping the same id in two repos apart", async () => {
    const orders = repo("orders-api", { "quick-fix.yaml": workflow("Orders fix") });
    const billing = repo("billing", { "quick-fix.yaml": workflow("Billing fix") });
    const loads = await loadWorkflows({ repos: [orders, billing], agents: AGENTS });

    expect(failures(loads)).toEqual([]);
    expect(loaded(loads).map((t) => [t.ref, t.id, t.name, t.source])).toEqual([
      ["orders-api/quick-fix", "quick-fix", "Orders fix", { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/quick-fix.yaml" }],
      ["billing/quick-fix", "quick-fix", "Billing fix", { kind: "repo", repoId: "billing", file: ".tokama/workflows/quick-fix.yaml" }],
      ["builtin/quick-change", "quick-change", "Quick change", { kind: "builtin" }],
      ["builtin/plan-and-build", "plan-and-build", "Plan and build", { kind: "builtin" }],
      ["builtin/ask", "ask", "Ask", { kind: "builtin" }],
      ["builtin/review-only", "review-only", "Review code", { kind: "builtin" }],
      ["builtin/investigate-incident", "investigate-incident", "Investigate incident", { kind: "builtin" }],
    ]);
  });

  it("loads a reviewer step with if_failed and warns with the line of the field", async () => {
    const text = `${workflow("Review it").replace("finish: [findings]\n", "")}  - id: review
    name: Review
    agent: reviewer
    instructions: Review the diff.
    done_when: reviewer approves
    if_failed: { back: work }
    data: repo-and-diff
finish: [findings]
`;
    const orders = repo("orders-api", { "a.yaml": text });
    const [first] = await loadWorkflows({ repos: [orders], agents: AGENTS });
    expect(first).toMatchObject({
      ok: true,
      warnings: ['Line 18: Step "review": "if_failed" has no effect on a reviewer step; use "if_changes_requested".'],
    });
  });

  it("keeps machine paths out of the records", async () => {
    const orders = repo("orders-api", { "a.yaml": workflow("A", "instructions/a.md"), "instructions/a.md": "Steps.\n" });
    const loads = await loadWorkflows({ repos: [orders], agents: AGENTS });
    expect(failures(loads)).toEqual([]);
    expect(JSON.stringify(loads)).not.toContain(root);
  });

  it("reads instruction files next to the workflow", async () => {
    const orders = repo("orders-api", { "a.yaml": workflow("A", "instructions/a.md"), "instructions/a.md": "Fix it.\n" });
    const [first] = loaded(await loadWorkflows({ repos: [orders], agents: AGENTS }));
    expect(first?.steps[0]?.instructions).toEqual({ file: "instructions/a.md", text: "Fix it.\n" });
  });

  it("reports a missing instructions file with its line", async () => {
    const orders = repo("orders-api", { "a.yaml": workflow("A", "instructions/gone.md") });
    expect(failures(await loadWorkflows({ repos: [orders], agents: AGENTS }))).toEqual([
      {
        ok: false,
        ref: "orders-api/a",
        origin: "orders-api",
        file: ".tokama/workflows/a.yaml",
        problems: [{ line: 11, message: 'Step "work": the instructions file "instructions/gone.md" does not exist.' }],
        text: workflow("A", "instructions/gone.md"),
      },
    ]);
  });

  it("keeps the text of every file it could read", async () => {
    const orders = repo("orders-api", { "good.yaml": workflow("Good"), "bad.yaml": "name: [\n" });
    const loads = await loadWorkflows({ repos: [orders], agents: AGENTS });
    expect(loads.map((load) => [load.ok ? load.workflow.ref : load.ref, load.text])).toEqual(
      expect.arrayContaining([
        ["orders-api/good", workflow("Good")],
        ["orders-api/bad", "name: [\n"],
        ["builtin/quick-change", BUILTIN_WORKFLOWS.get("quick-change")],
      ]),
    );
  });

  it("reports a broken workflow without hiding the others", async () => {
    const orders = repo("orders-api", { "bad.yaml": "name: [\n", "good.yaml": workflow("Good") });
    const loads = await loadWorkflows({ repos: [orders], agents: AGENTS });
    expect(failures(loads).map((load) => !load.ok && load.ref)).toEqual(["orders-api/bad"]);
    expect(loaded(loads).map((t) => t.ref)).toContain("orders-api/good");
  });

  it("ignores files that are not .yaml, folders, and a repo without a workflows folder", async () => {
    const orders = repo("orders-api", { "notes.md": "x", "sub/inner.yaml": workflow("Nested") });
    const bare = { id: "billing", path: join(root, "billing") };
    mkdirSync(bare.path);
    expect(await loadWorkflows({ repos: [orders, bare], agents: AGENTS })).toHaveLength(BUILTIN_WORKFLOWS.size);
  });

  it("refuses a file name that is not a workflow id", async () => {
    const orders = repo("orders-api", { "Quick Fix.yaml": workflow("A") });
    const [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
    expect(failure).toMatchObject({ ok: false, file: ".tokama/workflows/Quick Fix.yaml", problems: [{ line: 1 }] });
    expect(failure && !failure.ok && failure.ref).toBeUndefined();
  });

  it("refuses a repo named builtin, so builtin/<id> always means a built-in", async () => {
    const named = repo("builtin", { "quick-fix.yaml": workflow("Fake") });
    const loads = await loadWorkflows({ repos: [named], agents: AGENTS });
    expect(failures(loads)).toEqual([
      { ok: false, origin: "builtin", file: ".tokama/workflows", problems: [{ line: 1, message: expect.stringContaining('cannot be named "builtin"') }] },
    ]);
    expect(loaded(loads).map((t) => t.name)).toEqual(["Quick change", "Plan and build", "Ask", "Review code", "Investigate incident"]);
  });

  it("refuses a repo named personal, so personal/<id> is kept for personal workflows", async () => {
    const named = repo("personal", { "quick-fix.yaml": workflow("Fake") });
    const loads = await loadWorkflows({ repos: [named], agents: AGENTS });
    expect(failures(loads)).toEqual([
      { ok: false, origin: "personal", file: ".tokama/workflows", problems: [{ line: 1, message: expect.stringContaining('cannot be named "personal"') }] },
    ]);
    expect(loaded(loads).map((t) => t.name)).toEqual(["Quick change", "Plan and build", "Ask", "Review code", "Investigate incident"]);
  });

  describe("files refused by the safe reads", () => {
    it("refuses a symlinked workflow file", async () => {
      const orders = repo("orders-api");
      writeFileSync(join(outside, "real.yaml"), workflow("Outside"));
      symlinkSync(join(outside, "real.yaml"), join(workflowsDir(orders.path), "linked.yaml"));
      expect(failures(await loadWorkflows({ repos: [orders], agents: AGENTS }))).toEqual([
        {
          ok: false,
          ref: "orders-api/linked",
          origin: "orders-api",
          file: ".tokama/workflows/linked.yaml",
          problems: [{ line: 1, message: `Tokama doesn't follow links in config folders: ".tokama/workflows/linked.yaml"` }],
        },
      ]);
    });

    it("refuses a linked workflow file that stays inside the workflows folder", async () => {
      const orders = repo("orders-api", { "real.yaml": workflow("Real") });
      symlinkSync(join(workflowsDir(orders.path), "real.yaml"), join(workflowsDir(orders.path), "linked.yaml"));
      const loads = await loadWorkflows({ repos: [orders], agents: AGENTS });
      expect(loaded(loads).map((t) => t.ref)).toContain("orders-api/real");
      expect(failures(loads)).toEqual([
        {
          ok: false,
          ref: "orders-api/linked",
          origin: "orders-api",
          file: ".tokama/workflows/linked.yaml",
          problems: [{ line: 1, message: `Tokama doesn't follow links in config folders: ".tokama/workflows/linked.yaml"` }],
        },
      ]);
    });

    it("refuses a workflow that is too big", async () => {
      const orders = repo("orders-api", { "big.yaml": `${workflow("Big")}# ${"x".repeat(300 * 1024)}\n` });
      const [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
      expect(failure && !failure.ok && failure.problems[0]?.message).toMatch(/^The workflow is too big/);
    });

    it("reports a .yml file and asks for .yaml", async () => {
      const orders = repo("orders-api", { "old.yml": workflow("Old") });
      expect(failures(await loadWorkflows({ repos: [orders], agents: AGENTS }))).toEqual([
        {
          ok: false,
          origin: "orders-api",
          file: ".tokama/workflows/old.yml",
          problems: [{ line: 1, message: 'The file "old.yml" ends in .yml; Tokama reads only .yaml workflows, so rename it to "old.yaml".' }],
        },
      ]);
    });

    it("quotes an unsafe file name instead of printing its control characters", async () => {
      const orders = repo("orders-api", { "bad\u001b[2Jname\u202e.yaml": workflow("A") });
      const [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
      const message = failure && !failure.ok ? (failure.problems[0]?.message ?? "") : "";
      expect(message).toContain('"bad\\u{1b}[2Jname\\u{202e}.yaml"');
      expect(message.includes("\u001b") || message.includes("\u202e")).toBe(false);
    });

    it("refuses a symlinked instructions file", async () => {
      const orders = repo("orders-api", { "a.yaml": workflow("A", "a.md") });
      writeFileSync(join(outside, "secret.md"), "secret");
      symlinkSync(join(outside, "secret.md"), join(workflowsDir(orders.path), "a.md"));
      const [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
      expect(failure && !failure.ok && failure.problems).toEqual([
        { line: 11, message: `Step "work": the instructions file "a.md" is not read. Tokama doesn't follow links in config folders: ".tokama/workflows/a.md".` },
      ]);
    });

    it("refuses an instructions file reached through a linked folder, also one that stays inside", async () => {
      const orders = repo("orders-api", { "a.yaml": workflow("A", "shared/deep/a.md"), "real/deep/a.md": "Do the work." });
      writeFileSync(join(outside, "a.md"), "secret");
      mkdirSync(join(outside, "deep"));
      symlinkSync(outside, join(workflowsDir(orders.path), "shared"));
      const refused = `Step "work": the instructions file "shared/deep/a.md" is not read. Tokama doesn't follow links in config folders: `;
      let [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
      expect(failure && !failure.ok && failure.problems).toEqual([{ line: 11, message: `${refused}".tokama/workflows/shared".` }]);

      // A link deeper on the path, to a folder inside the workflows folder.
      rmSync(join(workflowsDir(orders.path), "shared"));
      mkdirSync(join(workflowsDir(orders.path), "shared"));
      symlinkSync(join(workflowsDir(orders.path), "real", "deep"), join(workflowsDir(orders.path), "shared", "deep"));
      [failure] = failures(await loadWorkflows({ repos: [orders], agents: AGENTS }));
      expect(failure && !failure.ok && failure.problems).toEqual([{ line: 11, message: `${refused}".tokama/workflows/shared/deep".` }]);
    });

    it("refuses a workflows folder that links outside the repo", async () => {
      const path = join(root, "orders-api");
      mkdirSync(join(path, ".tokama"), { recursive: true });
      writeFileSync(join(outside, "x.yaml"), workflow("Outside"));
      symlinkSync(outside, join(path, ".tokama", "workflows"));
      const loads = await loadWorkflows({ repos: [{ id: "orders-api", path }], agents: AGENTS });
      expect(failures(loads)).toEqual([
        { ok: false, origin: "orders-api", file: ".tokama/workflows", problems: [{ line: 1, message: `Tokama doesn't follow links in config folders: ".tokama/workflows"` }] },
      ]);
    });

    it("refuses a linked workflows or .tokama folder that stays inside the repo", async () => {
      const path = join(root, "orders-api");
      mkdirSync(join(path, "team", "workflows"), { recursive: true });
      writeFileSync(join(path, "team", "workflows", "x.yaml"), workflow("Team"));
      mkdirSync(join(path, ".tokama"));
      symlinkSync(join(path, "team", "workflows"), join(path, ".tokama", "workflows"));
      const refused = (file: string) => [{ ok: false, origin: "orders-api", file: ".tokama/workflows", problems: [{ line: 1, message: `Tokama doesn't follow links in config folders: "${file}"` }] }];
      expect(failures(await loadWorkflows({ repos: [{ id: "orders-api", path }], agents: AGENTS }))).toEqual(refused(".tokama/workflows"));

      rmSync(join(path, ".tokama"), { recursive: true });
      symlinkSync(join(path, "team"), join(path, ".tokama"));
      expect(failures(await loadWorkflows({ repos: [{ id: "orders-api", path }], agents: AGENTS }))).toEqual(refused(".tokama"));
    });
  });
});

describe("built-in workflows", () => {
  it("ships Quick change: Start (text, one repo), Change until you approve, then a commit", async () => {
    const [load] = await loadBuiltins(AGENTS);
    if (!load?.ok) throw new Error(JSON.stringify(load));
    expect(WorkflowRecordSchema.parse(load.workflow)).toEqual(load.workflow);
    expect(load.workflow).toMatchObject({
      ref: "builtin/quick-change",
      name: "Quick change",
      icon: expect.any(String),
      color: expect.any(String),
      uses: { repos: { picked: "edit", named: [] } },
      start: { needs: ["text", "repo"] },
      finish: ["commit"],
    });
    expect(load.workflow.steps).toEqual([
      expect.objectContaining({
        id: "change",
        name: "Change",
        agentId: "builder",
        doneWhen: "you approve",
        ifFailed: { action: "ask" },
        maxAttempts: 3,
        data: "repo-and-diff",
      }),
    ]);
  });

  it("loads clean with a local builder too", async () => {
    const [load] = await loadBuiltins(new Map([["builder", { cloud: false }]]));
    expect(load?.ok).toBe(true);
  });

  it("reports a missing builder agent", async () => {
    const [load] = await loadBuiltins(new Map());
    expect(load).toMatchObject({ ok: false, ref: "builtin/quick-change", origin: "builtin", problems: [{ line: 17, message: expect.stringContaining('agent "builder", which is not set up') }] });
  });
});

describe("workflowJsonSchema", () => {
  it("describes the file format for editors", () => {
    const schema = workflowJsonSchema() as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(schema.required).toEqual(["format", "name", "steps", "finish"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["name", "uses", "start", "setup", "steps", "finish", "budget"]));
    expect(JSON.stringify(schema)).toContain('"reviewer approves"');
  });
});
