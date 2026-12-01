import { describe, expect, it } from "vitest";
import type { AgentCallEvent, RepoId } from "../../kernel/schemas/index.js";
import { checkReadRepoIds, countOpened, mayReadRepos, openedEntry, readFolders, type ReadRepoFacts } from "./reads.js";

const ask = { ref: "builtin/ask", name: "Ask", uses: { repos: { picked: "read", named: [] }, connections: [], commands: [] } } as never;
const fix = { ref: "builtin/quick-fix", name: "Quick fix", uses: { repos: { picked: "edit", named: [] }, connections: [], commands: [] } } as never;
const review = { ref: "builtin/review-only", name: "Review code", uses: { repos: { picked: "read", named: [] }, connections: [], commands: [] } } as never;
const ownRead = { ref: "orders-api/incident-triage", name: "Incident triage", uses: { repos: { picked: "read", named: [] }, connections: [], commands: [] } } as never;
const ownFix = { ref: "orders-api/careful-fix", name: "Careful fix", uses: { repos: { picked: "edit", named: [] }, connections: [], commands: [] } } as never;
const repos = new Map<string, ReadRepoFacts>([
  ["orders-api", { id: "orders-api" as RepoId }],
  ["payments-api", { id: "payments-api" as RepoId }],
  ["inventory-service", { id: "inventory-service" as RepoId }],
  ["ledger", { id: "ledger" as RepoId, localOnly: true }],
]);
const check = (over: { workflow?: never; readRepoIds?: string[]; cloud?: boolean } = {}) =>
  checkReadRepoIds({ workflow: over.workflow ?? ask, mainRepoId: "orders-api" as RepoId, readRepoIds: (over.readRepoIds ?? ["payments-api"]) as RepoId[], repo: (id) => repos.get(id), cloud: over.cloud ?? true });
const code = (result: ReturnType<typeof check>) => (result.ok ? "ok" : result.error.code);

describe("checkReadRepoIds", () => {
  it("accepts one or two other repos for Ask", () => {
    expect(code(check())).toBe("ok");
    expect(code(check({ readRepoIds: ["payments-api", "inventory-service"] }))).toBe("ok");
  });

  it("accepts any workflow that only reads, built-in or the repo's own", () => {
    expect(mayReadRepos(ask)).toBe(true);
    expect(code(check({ workflow: review }))).toBe("ok");
    expect(code(check({ workflow: ownRead, readRepoIds: ["payments-api", "inventory-service"] }))).toBe("ok");
  });

  it("refuses a workflow that edits, with its own code, also when it is the repo's own", () => {
    expect(code(check({ workflow: fix }))).toBe("reads_not_allowed");
    expect(code(check({ workflow: ownFix }))).toBe("reads_not_allowed");
    expect(mayReadRepos(fix)).toBe(false);
  });

  it("refuses three repos, a repeat, the item's own repo and an unknown repo, each with its code", () => {
    expect(code(check({ readRepoIds: ["payments-api", "inventory-service", "ledger"] }))).toBe("too_many_reads");
    expect(code(check({ readRepoIds: ["payments-api", "payments-api"] }))).toBe("invalid_request");
    expect(code(check({ readRepoIds: ["orders-api"] }))).toBe("invalid_request");
    expect(code(check({ readRepoIds: ["billing"] }))).toBe("read_repo_unknown");
  });

  it("refuses a repo that stays on this machine only when a step runs on a cloud agent", () => {
    expect(code(check({ readRepoIds: ["ledger"], cloud: true }))).toBe("read_repo_local_only");
    expect(code(check({ readRepoIds: ["ledger"], cloud: false }))).toBe("ok");
  });
});

describe("readFolders", () => {
  it("names each repo's folder by its id, and refuses a repeat", () => {
    expect(readFolders(["orders-api", "payments-api"])).toEqual({ ok: true, value: ["orders-api", "payments-api"] });
    expect(readFolders(["orders-api", "orders-api"])).toMatchObject({ ok: false, error: expect.stringContaining("share the folder") });
  });

  it("refuses a name with a leading dot or one the sandbox makes placeholders for", () => {
    for (const name of [".claude", ".idea", ".vscode", ".bashrc", "../x", "A", "a/b", ""]) expect(readFolders(["orders-api", name]).ok, name).toBe(false);
  });
});

const tool = (name: string, input: Record<string, string>) => ({ type: "tool_call", id: "t", name, kind: "other", input }) as Extract<AgentCallEvent, { type: "tool_call" }>;
const ids = ["orders-api", "payments-api"];

describe("openedEntry and countOpened", () => {
  it("takes the repo folder from the first part of a Read, Grep or Glob path", () => {
    expect(openedEntry(tool("Read", { file_path: "payments-api/db/schema.sql" }), ids)).toEqual({ repoId: "payments-api", path: "payments-api/db/schema.sql" });
    expect(openedEntry(tool("Grep", { pattern: "x", path: "orders-api/src" }), ids)).toEqual({ repoId: "orders-api", path: "orders-api/src" });
    expect(openedEntry(tool("Glob", { pattern: "*.ts", path: "./payments-api" }), ids)).toEqual({ repoId: "payments-api", path: "payments-api" });
  });

  it("ignores other tools, paths outside the folders, a climb out of a folder and a name that only starts like a repo", () => {
    expect(openedEntry(tool("Bash", { command: "ls" }), ids)).toBeUndefined();
    expect(openedEntry(tool("Read", { file_path: "outside:abc123" }), ids)).toBeUndefined();
    expect(openedEntry(tool("Read", { file_path: "billing/x.ts" }), ids)).toBeUndefined();
    expect(openedEntry(tool("Read", { file_path: "payments-api-old/x.ts" }), ids)).toBeUndefined();
    expect(openedEntry(tool("Read", { file_path: "payments-api/../billing/x.ts" }), ids)).toBeUndefined();
    expect(openedEntry(tool("Read", { file_path: "payments-api/a\tb" }), ids)).toBeUndefined();
  });

  it("counts different files per repo, and a repo with none as 0", () => {
    const text = "payments-api\tpayments-api/a.ts\npayments-api\tpayments-api/a.ts\npayments-api\tpayments-api/b.ts\n";
    expect(countOpened(text, ids)).toEqual([
      { repoId: "orders-api", files: 0 },
      { repoId: "payments-api", files: 2 },
    ]);
    expect(countOpened("", ids).every((entry) => entry.files === 0)).toBe(true);
  });
});
