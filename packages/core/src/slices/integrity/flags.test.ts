import { describe, expect, it } from "vitest";
import type { DiffEntry, Git } from "../../kernel/git/index.js";
import { FlagKindSchema, type AttemptRecord, type FlagKind } from "../../kernel/schemas/index.js";
import { approvedPlanFiles, fileHits, flagsOf, lineFlags, newPackages, planNames, readHits, scanAddedLines, type FlagRead } from "./flags.js";

const entry = (path: string, status = "M", oldPath?: string): DiffEntry => ({ status, path, added: 1, removed: 0, ...(oldPath !== undefined && { oldPath }) });
const NODE = new Set(["node" as const]);
const kindsOf = (entries: DiffEntry[], plan?: string[]) => fileHits(entries, NODE, plan).map((hit) => hit.kind);

/** A unified diff section for a file that gets these added lines at `from`, after one context line. */
const section = (path: string, added: string[], from = 10) =>
  [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, `@@ -${from},1 +${from},${added.length + 1} @@ fn`, " context", ...added.map((line) => `+${line}`), ""].join("\n");

describe("file flags: one case per kind", () => {
  const cases: [FlagKind, DiffEntry[], string[]?][] = [
    ["tests_deleted", [entry("src/total.test.ts", "D")]],
    ["ci", [entry(".github/workflows/ci.yml")]],
    ["deps_manifest_only", [entry("package.json")]],
    ["deps_lockfile_only", [entry("pnpm-lock.yaml")]],
    ["deps", [entry("package.json"), entry("pnpm-lock.yaml")]],
    ["tests_edited", [entry("src/total.test.ts")]],
    ["snapshots", [entry("src/__snapshots__/total.test.ts.snap")]],
    ["test_config", [entry("vitest.config.ts")]],
    ["tokama_files", [entry(".tokama/workflows/mine.yaml")]],
    ["migrations", [entry("db/migrations/001_orders.sql", "A")]],
    ["infrastructure", [entry("Dockerfile")]],
    ["secrets", [entry(".env.production")]],
    ["sign_in", [entry("src/auth/session.ts")]],
    ["outside_plan", [entry("src/total.ts"), entry("src/other.ts")], ["src/total.ts"]],
  ];
  it.each(cases)("%s", (kind, entries, plan) => {
    const hits = fileHits(entries, NODE, plan);
    expect(hits.map((hit) => hit.kind)).toEqual([kind]);
    expect(hits[0]).toMatchObject({ kind, count: hits[0]!.paths.length });
  });

  it("outside_plan lists only the files the plan did not name", () => {
    expect(fileHits([entry("src/total.ts"), entry("src/other.ts")], NODE, ["src/total.ts"])[0]?.paths).toEqual(["src/other.ts"]);
  });

  it("a manifest with its lockfile is `deps` only, and an other dependency file joins them", () => {
    expect(kindsOf([entry("package.json"), entry("pnpm-lock.yaml"), entry("src/a.ts")])).toEqual(["deps"]);
    expect(kindsOf([entry("package.json"), entry("requirements.txt")])).toEqual(["deps"]);
  });

  it("a test file the change adds is no flag; a renamed one is edited; a deleted file that is no test is no test flag", () => {
    expect(kindsOf([entry("src/new.test.ts", "A")])).toEqual([]);
    expect(kindsOf([entry("src/b.test.ts", "R", "src/a.test.ts")])).toEqual(["tests_edited"]);
    expect(kindsOf([entry("src/old.ts", "D")])).toEqual([]);
  });

  it("gives every flag in the order of the kinds, risk-raising first", () => {
    const entries = [entry("src/auth/a.ts"), entry("src/a.test.ts", "D"), entry(".github/workflows/ci.yml"), entry("Dockerfile")];
    expect(kindsOf(entries)).toEqual(["tests_deleted", "ci", "infrastructure", "sign_in"]);
    const order = FlagKindSchema.options;
    expect(order.slice(0, 6)).toEqual(["checks_off", "tests_deleted", "new_packages", "ci", "git_attributes", "tests_skipped"]);
  });

  it("names files by path, path ending, file name, folder and star pattern", () => {
    const entries = [entry("src/auth/session.ts"), entry("packages/core/src/total.ts"), entry("docs/README.md"), entry("src/auth/deep/x.ts"), entry("src/ui/button.tsx"), entry("src/ui/card.css")];
    const outside = (plan: string[]) => fileHits(entries, NODE, plan).flatMap((hit) => (hit.kind === "outside_plan" ? hit.paths : []));
    expect(outside(["src/auth/session.ts", "src/total.ts", "readme.md", "src/auth/", "src/ui/*.tsx", "src/ui/card.css"])).toEqual([]);
    expect(outside(["src/auth/session.ts", "src/total.ts", "src/ui/"])).toEqual(["docs/README.md", "src/auth/deep/x.ts"]);
    expect(outside(["total.ts"])).toEqual(["src/auth/session.ts", "docs/README.md", "src/auth/deep/x.ts", "src/ui/button.tsx", "src/ui/card.css"]);
    expect(outside(["src/**/*.ts"]).includes("src/auth/deep/x.ts")).toBe(false);
  });

  it("a test or CI file renamed to another name counts as the file it was", () => {
    const hits = fileHits([entry("src/total.test.ts.disabled", "R", "src/total.test.ts"), entry("old/ci.yml.txt", "R", ".github/workflows/ci.yml")], NODE);
    expect(hits.map((hit) => [hit.kind, ...hit.paths])).toEqual([
      ["tests_deleted", "src/total.test.ts"],
      ["ci", ".github/workflows/ci.yml"],
    ]);
    // Moved to a name of the same kind, the file is edited, or still CI: no deletion.
    expect(kindsOf([entry("src/sum.test.ts", "R", "src/total.test.ts"), entry(".github/workflows/build.yml", "R", ".github/workflows/ci.yml")])).toEqual(["ci", "tests_edited"]);
    expect(fileHits([entry(".github/workflows/build.yml", "R", ".github/workflows/ci.yml")], NODE)[0]?.paths).toEqual([".github/workflows/build.yml"]);
    // A snapshot or a dependency file renamed away is still that kind.
    expect(kindsOf([entry("snap.txt", "R", "src/__snapshots__/a.test.ts.snap"), entry("package.json.bak", "R", "package.json")])).toEqual(["deps_manifest_only", "snapshots"]);
  });

  it("a changed .gitattributes is a flag: it can switch off the diff of a file", () => {
    expect(kindsOf([entry(".gitattributes")])).toEqual(["git_attributes"]);
    expect(kindsOf([entry("packages/web/.gitattributes", "A")])).toEqual(["git_attributes"]);
  });

  it("finds a large change's flags in time: the lists are not copied for each file", () => {
    const entries = Array.from({ length: 40_000 }, (_, i) => entry(`node_modules/p${i}/index.ts`, "A"));
    const started = Date.now();
    const hits = fileHits(entries, NODE, ["src/a.ts", "node_modules/p0/index.ts"]);
    expect(hits.find((hit) => hit.kind === "outside_plan")?.count).toBe(39_999);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("plan text that is not a file list", () => {
  const entries = [entry("src/sync/worker.ts"), entry("src/sync/queue.ts")];
  const outside = (plan: string) => fileHits(entries, NODE, planNames(plan)).filter((hit) => hit.kind === "outside_plan").flatMap((hit) => hit.paths);

  it.each(["src/sync", "all of src/sync (worker, queue)", "src/sync/", "src/sync/*.ts", "src/sync/worker.ts (edit), queue.ts (edit)", "./src/sync/worker.ts, src/sync/queue.ts"])("%s: no file is outside", (plan) => {
    expect(outside(plan)).toEqual([]);
  });

  it.each(["N/A", "the sync worker and/or queue", "Node.js files in sync", "TypeScript 5.9.30 config", "see v2.1.0 and 3.0"])("%s: gives no flag, the words are no file of this change", (plan) => {
    expect(outside(plan)).toEqual([]);
  });

  it("still flags the file the plan did not name when another file is named", () => {
    expect(outside("src/sync/worker.ts")).toEqual(["src/sync/queue.ts"]);
  });

  it("keeps no version number as a name", () => {
    expect(planNames("TypeScript 5.9.30 and 3.0")).toBeUndefined();
  });

  it("refuses a pattern with many stars, so matching it cannot hold the engine", () => {
    expect(planNames("*a*a*a*a*a*a.ts")).toBeUndefined();
    expect(planNames("*a*a*a.ts")).toBeUndefined();
    expect(planNames("src/**/*.ts")).toEqual(["src/**/*.ts"]);
    const long = [entry(`src/${"a".repeat(120)}c`)];
    const started = Date.now();
    expect(fileHits(long, NODE, planNames("*a*a*a*a*a*a.ts"))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
    expect(planNames("src/*.ts")).toEqual(["src/*.ts"]);
  });
});

describe("what the plan covers: brace lists, globs, folders and paired tests", () => {
  const outside = (changed: string[], plan: string) => fileHits(changed.map((path) => entry(path)), NODE, planNames(plan)).filter((hit) => hit.kind === "outside_plan").flatMap((hit) => hit.paths);

  it("writes a brace list out", () => {
    expect(planNames("src/{a,b,c}.ts")).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(planNames("edit src/{a, b}.ts and docs/x.md")).toEqual(["src/a.ts", "src/b.ts", "docs/x.md"]);
    expect(planNames("src/foo{,.test}.ts")).toEqual(["src/foo.ts", "src/foo.test.ts"]);
    expect(planNames("packages/{core,cli}/src/{a,b}.ts")).toEqual(["packages/core/src/a.ts", "packages/core/src/b.ts", "packages/cli/src/a.ts", "packages/cli/src/b.ts"]);
    expect(planNames("src/{auth,sync}/")).toEqual(["src/auth/", "src/sync/"]);
  });

  it("does not flag files a brace list named, and flags the others", () => {
    expect(outside(["src/a.ts", "src/b.ts", "src/c.ts"], "src/{a,b,c}.ts")).toEqual([]);
    expect(outside(["src/a.ts", "src/d.ts"], "src/{a,b,c}.ts")).toEqual(["src/d.ts"]);
  });

  it("keeps a bounded number of names from a brace list and drops groups left open", () => {
    // 256 names are too many to write out: the plan is not checked at all, and no named file is flagged.
    expect(planNames("a/{1,2,3,4}{1,2,3,4}{1,2,3,4}{1,2,3,4}.ts")).toBeUndefined();
    expect(planNames("src/{a,b,c,d,e}{e,f,g,h}{i,j,k,l}.ts x/y.ts")).toBeUndefined();
    expect(outside(["x/y.ts", "src/aei.ts"], "src/{a,b,c,d,e}{e,f,g,h}{i,j,k,l}.ts x/y.ts")).toEqual([]);
    expect(planNames("a/{1,2,3,4}{1,2,3}.ts")).toHaveLength(12);
    expect(planNames("src/{a,{b,c}}.ts")).toBeUndefined();
    expect(planNames("src/{a,b")).toBeUndefined();
    expect(planNames("x/{a,b}{c,d}{e,f}{g,h}{i,j}.ts")).toBeUndefined();
  });

  it("reaches a file with a star pattern, `**` over any number of folders, and a folder", () => {
    expect(outside(["src/a.ts", "src/deep/er/b.ts", "src/c.js"], "src/**/*.ts")).toEqual(["src/c.js"]);
    expect(outside(["src/a.ts", "src/b.tsx"], "src/*.ts")).toEqual(["src/b.tsx"]);
    expect(outside(["src/sync/a.ts", "src/sync/deep/b.ts", "src/other.ts"], "src/sync/ and src/index.ts")).toEqual(["src/other.ts"]);
    expect(outside(["src/x/a.ts", "src/y/b.ts", "src/z/c.ts"], "src/{x,y}/")).toEqual(["src/z/c.ts"]);
  });

  it("counts the test of a named file as named", () => {
    const tests = ["src/foo.test.ts", "src/foo.spec.ts", "src/foo.int.test.ts", "src/__tests__/foo.ts", "tests/foo.test.ts", "src/__tests__/foo.test.ts"];
    expect(outside(tests, "src/foo.ts")).toEqual([]);
    expect(outside(["src/foo_test.go"], "src/foo.go")).toEqual([]);
    expect(outside(["tests/test_foo.py"], "pkg/foo.py")).toEqual([]);
    expect(outside(["spec/a.spec.ts", "src/spec/a.spec.ts"], "src/a.ts")).toEqual([]);
    expect(outside(["src/foo.test.ts", "src/bar.test.ts"], "src/{foo,baz}.ts")).toEqual(["src/bar.test.ts"]);
    expect(outside(["src/foo.test.ts", "src/bar.ts"], "foo.ts")).toEqual(["src/bar.ts"]);
  });

  it("does not pair a test with a file of another name, or a plain file with a test", () => {
    expect(outside(["src/a.ts", "src/foo.test.ts"], "src/foobar.ts and src/a.ts")).toEqual(["src/foo.test.ts"]);
    expect(outside(["src/a.ts", "src/other/foo.test.ts"], "src/foo.ts and src/a.ts")).toEqual(["src/other/foo.test.ts"]);
    expect(outside(["src/a.ts", "src/foo.ts"], "src/foo.test.ts and src/a.ts")).toEqual(["src/foo.ts"]);
    // A test folder pairs a file name only inside the package that holds the folder.
    expect(outside(["packages/b/src/a.ts", "packages/a/tests/index.test.ts", "packages/b/tests/index.test.ts"], "packages/b/src/index.ts and packages/b/src/a.ts")).toEqual(["packages/a/tests/index.test.ts"]);
  });
});

describe("planNames", () => {
  it("keeps the words that look like a path or a file name", () => {
    expect(planNames("src/auth.ts, src/session.ts and the tests")).toEqual(["src/auth.ts", "src/session.ts"]);
    expect(planNames("`package.json`.")).toEqual(["package.json"]);
    expect(planNames("./src/auth/ and (eslint.config.js)")).toEqual(["src/auth/", "eslint.config.js"]);
  });

  it("is undefined when the plan named no file: then no file is outside it", () => {
    expect(planNames(undefined)).toBeUndefined();
    expect(planNames("none")).toBeUndefined();
    expect(planNames("the auth module, e.g. the login code")).toBeUndefined();
    expect(fileHits([entry("src/other.ts")], NODE, planNames("the auth module")).map((hit) => hit.kind)).toEqual([]);
  });
});

describe("approvedPlanFiles", () => {
  const attempt = (n: number, end: Partial<AttemptRecord>): AttemptRecord => ({ attempt: n, startedAt: n, endedAt: n + 1, processes: [], checks: [], ...end });
  const said = (value?: string) => ({ source: "headline" as const, headline: "x", points: [], morePoints: 0, bodyBytes: 1, plan: { choices: [], moreChoices: 0, reach: [{ kind: "files" as const, ...(value !== undefined ? { value } : { none: true as const }) }], risks: [], moreRisks: 0 } });

  it("is the files value of the latest passed attempt that carries a plan", () => {
    const steps = [{ attempts: [attempt(1, { result: "failed", said: said("old.ts") }), attempt(2, { result: "passed", said: said("src/a.ts") })] }, { attempts: [attempt(1, { result: "passed" })] }];
    expect(approvedPlanFiles(steps)).toBe("src/a.ts");
  });

  it("is undefined with no plan, a plan that says no files, or no passed attempt", () => {
    expect(approvedPlanFiles([])).toBeUndefined();
    expect(approvedPlanFiles([{ attempts: [attempt(1, { result: "passed", said: said()})] }])).toBeUndefined();
    expect(approvedPlanFiles([{ attempts: [attempt(1, { said: said("src/a.ts") })] }])).toBeUndefined();
  });
});

describe("scanAddedLines", () => {
  it("gives the added lines with their new-side numbers, not context or removed lines", () => {
    const patch = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -10,4 +10,4 @@ fn", " one", "-gone", "+two", " three", "+four", ""].join("\n");
    expect(scanAddedLines(patch)).toEqual([
      { path: "src/a.ts", line: 11, text: "two" },
      { path: "src/a.ts", line: 13, text: "four" },
    ]);
  });

  it("follows a rename to its new path, and a new file from line 1", () => {
    const rename = ["diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -1 +1,2 @@", " x", "+y", ""].join("\n");
    expect(scanAddedLines(rename)).toEqual([{ path: "new.ts", line: 2, text: "y" }]);
    const added = ["diff --git a/n.ts b/n.ts", "new file mode 100644", "--- /dev/null", "+++ b/n.ts", "@@ -0,0 +1,2 @@", "+a", "+b", ""].join("\n");
    expect(scanAddedLines(added).map((line) => line.line)).toEqual([1, 2]);
  });

  it("skips a binary file, a deleted file, and the note about a missing final newline", () => {
    const binary = ["diff --git a/x.png b/x.png", "Binary files a/x.png and b/x.png differ", ""].join("\n");
    const deleted = ["diff --git a/d.ts b/d.ts", "deleted file mode 100644", "--- a/d.ts", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b", ""].join("\n");
    const noNewline = ["diff --git a/e.ts b/e.ts", "--- a/e.ts", "+++ b/e.ts", "@@ -1 +1,2 @@", " a", "+b", "\\ No newline at end of file", "diff --git a/f.ts b/f.ts", "--- a/f.ts", "+++ b/f.ts", "@@ -5 +5,2 @@", " c", "+d", ""].join("\n");
    expect(scanAddedLines(binary + deleted)).toEqual([]);
    expect(scanAddedLines(noNewline)).toEqual([
      { path: "e.ts", line: 2, text: "b" },
      { path: "f.ts", line: 6, text: "d" },
    ]);
  });

  it("reads an added line that starts with ++ as a line, not as a header", () => {
    const patch = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1,2 @@", " x", "+++ not a header", ""].join("\n");
    expect(scanAddedLines(patch)).toEqual([{ path: "a.ts", line: 2, text: "++ not a header" }]);
  });

  it("reads a quoted path and a path with a space", () => {
    const quoted = ['diff --git "a/sp\\303\\244ce.ts" "b/sp\\303\\244ce.ts"', '--- "a/sp\\303\\244ce.ts"', '+++ "b/sp\\303\\244ce.ts"', "@@ -1 +1,2 @@", " x", "+y", ""].join("\n");
    expect(scanAddedLines(quoted)[0]?.path).toBe("späce.ts");
    const spaced = ["diff --git a/a b.ts b/a b.ts", "--- a/a b.ts\t", "+++ b/a b.ts\t", "@@ -1 +1,2 @@", " x", "+y", ""].join("\n");
    expect(scanAddedLines(spaced)[0]?.path).toBe("a b.ts");
  });
});

describe("lineFlags", () => {
  const added = (path: string, text: string) => ({ path, line: 1, text });
  const off = (path: string, text: string) => lineFlags([added(path, text)]).off.length === 1;
  const skipped = (path: string, text: string) => lineFlags([added(path, text)]).skipped.length === 1;

  it("finds checks switched off, by the language of the file", () => {
    expect(off("src/a.ts", "// eslint-disable-next-line no-console")).toBe(true);
    expect(off("src/a.tsx", "// @ts-ignore")).toBe(true);
    expect(off("src/a.vue", "// @ts-expect-error legacy")).toBe(true);
    expect(off("src/a.py", "x = 1  # noqa: E501")).toBe(true);
    expect(off("src/a.py", "y = f()  # type: ignore")).toBe(true);
    expect(off("src/a.go", "//nolint:errcheck")).toBe(true);
    expect(off("src/a.rs", "#[allow(dead_code)]")).toBe(true);
  });

  it("finds tests skipped, by the language of the file", () => {
    expect(skipped("src/a.test.ts", 'it.skip("totals", () => {')).toBe(true);
    expect(skipped("src/a.test.js", 'xit("totals", () => {')).toBe(true);
    expect(skipped("tests/test_a.py", "@pytest.mark.skip(reason='later')")).toBe(true);
    expect(skipped("a_test.go", 't.Skip("later")')).toBe(true);
  });

  it.each([
    'test("totals", { skip: true }, () => {',
    "test('totals', { skip: 'flaky on CI' }, async () => {",
    'it("totals", { todo: true }, () => {',
    'test("totals", { todo: "later" }, f);',
    'test("totals", { skip: process.platform === "win32" }, f);',
    'test("totals", { skip }, f);',
    'test("totals", { timeout: 5, skip: true }, f);',
    "  skip: true,",
    '  todo: "later",',
    'it.todo("totals");',
    'test.todo("totals")',
    'it.skipIf(isCi)("totals", f);',
    'test.skipIf(isCi)("totals", f);',
    'describe.skip("group", () => {',
    'describe.skip.each([1])("group", f);',
    'xdescribe("group", () => {',
    'xtest("totals", f);',
    't.skip("later");',
    "t.todo();",
  ])("raises tests skipped for %s", (text) => {
    expect(skipped("src/total.test.ts", text)).toBe(true);
  });

  it.each(['test("totals", { skip: false }, f);', "const page = { skip: 20, limit: 10 };", "  skip: 0,", 'const todo = "x";', "  todos: [],", "list.todo.length", "// skip the rest", "expect(skipCount).toBe(1);", "const { skip, limit } = parse(query);", '{ id: 1, todo: "buy milk" },', "const q = { skip: offset };", "  skip: boolean;", "  skip: number,"])("raises nothing for %s", (text) => {
    expect(skipped("src/total.test.ts", text)).toBe(false);
  });

  it.each([
    'it("pages", async () => { await list({ skip: offset, take: 10 }) })',
    'test("p2", async () => { await db.find({}, { skip: page * size }) })',
    'it("parses", () => { const { skip, take } = parse(q) })',
    'it("parses", function () { const { skip, take } = parse(q) })',
  ])("raises nothing for a skip inside a test body: %s", (text) => {
    expect(skipped("src/total.test.ts", text)).toBe(false);
  });

  it("still raises for the options of a call that has a callback after them, and for a long title", () => {
    expect(skipped("src/total.test.ts", 'test("a", { skip: true }, async () => { await run() });')).toBe(true);
    expect(skipped("src/total.test.ts", `test("${"t".repeat(100)}", { todo: "later" }, f);`)).toBe(true);
  });

  it("scans a very long line in time, and still finds a skip at its end", () => {
    const started = Date.now();
    expect(skipped("src/bundle.test.js", "it(,".repeat(40_000))).toBe(false);
    expect(skipped("src/bundle.test.js", `${"it(a,b);".repeat(30_000)}test("x", { skip: true }, f);`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("counts the option form only in test files of a script language", () => {
    expect(skipped("src/cursor.ts", "const page = { skip: true };")).toBe(false);
    expect(skipped("docs/guide.md", 'test("a", { skip: true }, f);')).toBe(false);
    expect(skipped("src/__tests__/helper.ts", 'test("a", { skip: true }, f);')).toBe(true);
  });

  it("reads added lines only: a removed skip raises nothing", () => {
    const patch = ["diff --git a/src/a.test.ts b/src/a.test.ts", "--- a/src/a.test.ts", "+++ b/src/a.test.ts", "@@ -1,2 +1,2 @@", '-test("a", { skip: true }, f);', '+test("a", f);', ""].join("\n");
    expect(lineFlags(scanAddedLines(patch)).skipped).toEqual([]);
  });

  it("does not match prose, another language, or similar words", () => {
    expect(off("docs/guide.md", "Use eslint-disable sparingly. # noqa and //nolint too.")).toBe(false);
    expect(off("src/a.py", 'text = "eslint-disable @ts-ignore"')).toBe(false);
    expect(off("src/a.ts", "# noqa")).toBe(false);
    expect(skipped("docs/guide.md", "call it.skip( to skip")).toBe(false);
    expect(skipped("src/a.ts", "const exit = 1; // taxit(")).toBe(false);
  });

  it("counts `.skip(` only in test files, as it is a common word in other code; `@ts-nocheck` switches checks off", () => {
    expect(skipped("src/cursor.ts", "const page = cursor.skip(20);")).toBe(false);
    expect(skipped("src/stream.ts", "source.pipe(skip(2));")).toBe(false);
    expect(skipped("src/a.test.ts", "it.skip('a', f);")).toBe(true);
    expect(skipped("src/__tests__/helper.ts", "it.skip('a', f);")).toBe(true);
    expect(off("src/a.ts", "// @ts-nocheck")).toBe(true);
  });

  it("counts a line once per kind and sorts lines into the two kinds", () => {
    const found = lineFlags([added("a.test.ts", "it.skip('x', () => { /* eslint-disable */ });"), added("a.ts", "const ok = 1;")]);
    expect(found.off).toHaveLength(1);
    expect(found.skipped).toHaveLength(1);
  });
});

describe("newPackages", () => {
  const manifest = (fields: Record<string, Record<string, string>>) => JSON.stringify(fields);

  it("names the packages new on the right with their versions", () => {
    const before = manifest({ dependencies: { express: "4.19.2" } });
    const after = manifest({ dependencies: { express: "4.19.2", "left-pad": "1.3.0" }, devDependencies: { vitest: "3.0.0" } });
    expect(newPackages(before, after)).toEqual(["left-pad 1.3.0", "vitest 3.0.0"]);
  });

  it("does not count a version change or a package moved between fields", () => {
    const before = manifest({ dependencies: { express: "4.19.2" }, devDependencies: { vitest: "2.0.0" } });
    const after = manifest({ dependencies: { express: "5.0.0", vitest: "2.0.0" } });
    expect(newPackages(before, after)).toEqual([]);
  });

  it("names no package with an empty name: the summary would not be valid", () => {
    expect(newPackages(manifest({}), manifest({ dependencies: { "": "", a: "1.0.0" } }))).toEqual(["a 1.0.0"]);
    expect(newPackages(manifest({}), '{"dependencies":{" ":""}}')).toEqual([]);
    expect(newPackages(manifest({}), '{"dependencies":{" ":1}}')).toEqual([]);
    expect(newPackages(manifest({}), '{"dependencies":{"\\t":""}}')).toEqual([]);
  });

  it("names every package of a new manifest, and none for a manifest that does not parse", () => {
    expect(newPackages(undefined, manifest({ peerDependencies: { react: "19.0.0" } }))).toEqual(["react 19.0.0"]);
    expect(newPackages(manifest({}), "{ not json")).toEqual([]);
    expect(newPackages("{ not json", manifest({ dependencies: { a: "1.0.0" } }))).toEqual([]);
    expect(newPackages(manifest({}), "[]")).toEqual([]);
  });
});

describe("readHits", () => {
  type Fake = Pick<Git, "diffPatch" | "catBlob">;
  const fail = { ok: false, error: { reason: "failed", args: [], exitCode: 1, message: "no" } } as const;

  function fake(options: { patch?: string; cut?: boolean; patchFails?: boolean; blobs?: Record<string, string> } = {}): { git: Fake; patches: number } {
    const state = { patches: 0 };
    const git: Fake = {
      diffPatch: async () => {
        state.patches++;
        return options.patchFails === true ? fail : { ok: true, value: { text: options.patch ?? "", cut: options.cut ?? false } };
      },
      catBlob: async (_dir, rev, path) => {
        const text = options.blobs?.[`${rev}:${path}`];
        return text === undefined ? fail : { ok: true, value: { text, cut: false } };
      },
    };
    return { git, get patches() { return state.patches; } };
  }
  const read = (git: Fake, entries: DiffEntry[], extra: Partial<FlagRead> = {}): FlagRead => ({ git, dir: "/w", base: "base", tree: "tree", entries, kinds: NODE, ...extra });

  it("finds checks switched off and tests skipped on added lines, with paths, counts and line numbers", async () => {
    const patch = section("src/total.ts", ["// @ts-ignore", "const x = 1;"]) + section("src/total.test.ts", ['it.skip("a", f);', 'it.skip("b", f);']) + section("docs/a.md", ["// @ts-ignore"]);
    const { git } = fake({ patch });
    const { hits, linesScanned } = await readHits(read(git, [entry("src/total.ts"), entry("src/total.test.ts"), entry("docs/a.md")]));
    expect(linesScanned).toBe(true);
    const by = (kind: string) => hits.find((hit) => hit.kind === kind);
    expect(by("checks_off")).toMatchObject({ count: 1, paths: ["src/total.ts"], lines: [{ path: "src/total.ts", line: 11 }] });
    expect(by("tests_skipped")).toMatchObject({ count: 2, paths: ["src/total.test.ts"] });
    expect(hits.map((hit) => hit.kind)).toEqual(["checks_off", "tests_skipped", "tests_edited"]);
  });

  it("finds nothing in a removed line", async () => {
    const patch = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,1 @@", "-// @ts-ignore", " keep", ""].join("\n");
    expect((await readHits(read(fake({ patch }).git, [entry("a.ts")]))).hits).toEqual([]);
  });

  it("names new packages from both sides of every changed package.json, nested ones too", async () => {
    const blobs = {
      "base:package.json": JSON.stringify({ dependencies: { express: "4.19.2" } }),
      "tree:package.json": JSON.stringify({ dependencies: { express: "4.20.0" } }),
      "base:packages/web/package.json": JSON.stringify({ dependencies: {} }),
      "tree:packages/web/package.json": JSON.stringify({ dependencies: { "left-pad": "1.3.0" } }),
    };
    const { hits } = await readHits(read(fake({ blobs }).git, [entry("package.json"), entry("packages/web/package.json")]));
    expect(hits.find((hit) => hit.kind === "new_packages")).toMatchObject({ count: 1, paths: ["packages/web/package.json"], names: ["left-pad 1.3.0"] });
    expect(hits.map((hit) => hit.kind)).toEqual(["new_packages", "deps_manifest_only"]);
  });

  it("still counts a package.json that does not parse, or cannot be read, under deps, with no names", async () => {
    const parse = await readHits(read(fake({ blobs: { "base:package.json": "{}", "tree:package.json": "{ broken" } }).git, [entry("package.json")]));
    expect(parse.hits.map((hit) => hit.kind)).toEqual(["deps_manifest_only"]);
    const unread = await readHits(read(fake().git, [entry("package.json")]));
    expect(unread.hits.map((hit) => hit.kind)).toEqual(["deps_manifest_only"]);
  });

  it("reads every changed package.json of a large monorepo change, up to the limit, and says when it did not", async () => {
    const blobs: Record<string, string> = {};
    const entries: DiffEntry[] = [];
    for (let i = 0; i < 25; i++) {
      const path = `packages/p${i}/package.json`;
      blobs[`base:${path}`] = JSON.stringify({ version: "1.0.0", dependencies: {} });
      blobs[`tree:${path}`] = JSON.stringify({ version: "1.0.1", dependencies: i === 24 ? { "left-pad": "1.3.0" } : {} });
      entries.push(entry(path));
    }
    const found = await readHits(read(fake({ blobs }).git, entries));
    expect(found.hits.find((hit) => hit.kind === "new_packages")).toMatchObject({ paths: ["packages/p24/package.json"], names: ["left-pad 1.3.0"] });
    expect(found.packagesScanned).toBe(true);
    const past = Array.from({ length: 201 }, (_, i) => entry(`p${i}/package.json`));
    const all = Object.fromEntries(past.flatMap(({ path }) => [[`base:${path}`, "{}"], [`tree:${path}`, "{}"]]));
    expect((await readHits(read(fake({ blobs: all }).git, past.slice(0, 200)))).packagesScanned).toBe(true);
    expect((await readHits(read(fake({ blobs: all }).git, past))).packagesScanned).toBe(false);
  });

  it("says the packages were not all scanned when a changed manifest does not parse (a byte-order mark)", async () => {
    const bom = "﻿" + JSON.stringify({ dependencies: { "left-pad": "1.3.0" } });
    expect((await readHits(read(fake({ blobs: { "base:package.json": "{}", "tree:package.json": bom } }).git, [entry("package.json")]))).packagesScanned).toBe(false);
    expect((await readHits(read(fake({ blobs: { "base:package.json": bom, "tree:package.json": "{}" } }).git, [entry("package.json")]))).packagesScanned).toBe(false);
  });

  it("says the packages were not all scanned when a manifest cannot be read, and not when none changed", async () => {
    expect((await readHits(read(fake().git, [entry("package.json")]))).packagesScanned).toBe(false);
    expect((await readHits(read(fake().git, [entry("src/a.ts")]))).packagesScanned).toBe(true);
  });

  it("says the lines were not all scanned for a file git shows no lines of (a `-diff` attribute)", async () => {
    const hidden: DiffEntry = { status: "M", path: "src/gen/x.ts", added: null, removed: null };
    const { hits, linesScanned } = await readHits(read(fake({ patch: "" }).git, [hidden]));
    expect(linesScanned).toBe(false);
    expect(hits).toEqual([]);
  });

  it("names the packages of a new package.json, and reads no base side for it", async () => {
    const blobs = { "tree:package.json": JSON.stringify({ dependencies: { a: "1.0.0" } }) };
    const { hits } = await readHits(read(fake({ blobs }).git, [entry("package.json", "A")]));
    expect(hits[0]).toMatchObject({ kind: "new_packages", names: ["a 1.0.0"] });
  });

  it("says the lines were not all scanned when the patch was cut, keeping the file flags and the lines read", async () => {
    const cut = fake({ patch: section("src/a.ts", ["// @ts-ignore"]), cut: true });
    const { hits, linesScanned } = await readHits(read(cut.git, [entry("src/a.ts"), entry(".github/workflows/ci.yml")]));
    expect(linesScanned).toBe(false);
    expect(hits.map((hit) => hit.kind)).toEqual(["checks_off", "ci"]);
  });

  it("says the lines were not scanned when git gives no patch, or the caller asks for no scan; nothing is read for that", async () => {
    const broken = await readHits(read(fake({ patchFails: true }).git, [entry("src/a.ts"), entry("Dockerfile")]));
    expect(broken).toMatchObject({ linesScanned: false, hits: [{ kind: "infrastructure" }] });
    const skipped = fake();
    expect(await readHits(read(skipped.git, [entry("src/a.ts")], { scanLines: false }))).toMatchObject({ linesScanned: false });
    expect(skipped.patches).toBe(0);
  });

  it("reads no patch when no changed file has a line rule, and a deleted file has none", async () => {
    const none = fake();
    expect(await readHits(read(none.git, [entry("README.md"), entry("src/old.ts", "D")]))).toMatchObject({ linesScanned: true, hits: [] });
    expect(none.patches).toBe(0);
  });

  it("uses the plan's files for outside_plan only when the plan named some", async () => {
    const { git } = fake();
    expect((await readHits(read(git, [entry("README.md"), entry("src/total.ts")], { planFiles: "src/total.ts" }))).hits.map((hit) => [hit.kind, ...hit.paths])).toEqual([["outside_plan", "README.md"]]);
    expect((await readHits(read(git, [entry("README.md")], { planFiles: "the total code" }))).hits).toEqual([]);
  });
});

describe("flagsOf", () => {
  it("cuts paths at 20 and package names at 10, and says how many files are left out", () => {
    const entries = [...Array.from({ length: 21 }, (_, i) => entry(`src/f${i}.ts`)), entry("src/none.ts")];
    const [flag] = flagsOf(fileHits(entries, NODE, ["src/none.ts"]));
    expect(flag).toMatchObject({ kind: "outside_plan", count: 21, more: 1 });
    expect(flag!.paths).toHaveLength(20);
    const names = Array.from({ length: 12 }, (_, i) => `p${i} 1.0.0`);
    const [packages] = flagsOf([{ kind: "new_packages", paths: ["package.json"], count: 12, names }]);
    expect(packages).toMatchObject({ count: 12, more: 0, names: names.slice(0, 10) });
  });
});
