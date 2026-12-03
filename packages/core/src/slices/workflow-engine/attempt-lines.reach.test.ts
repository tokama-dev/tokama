import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentCallEvent } from "../../kernel/schemas/index.js";
import { createAgentLines, createLineLog } from "./attempt-lines.js";

// What an attempt reached with its own tools, counted from the live log: the commands whose output
// the model got, the files its Read tool opened, and the paths outside the worktree. The events are
// what each CLI's parser gives for a recorded run (the parsers' tests replay the streams): Claude
// Code names its tools and writes a path outside the worktree as `outside:<hash>`; Codex CLI has
// one `command` tool, with the worktree written as `.` and the home folder as `~`.

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tk-reach-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function ranOf(events: readonly AgentCallEvent[]) {
  const path = join(dir, "lines.jsonl");
  const log = createLineLog({ path, now: () => 1_000_000 });
  const lines = createAgentLines(log, () => 1_000_000);
  for (const event of events) lines.event(event);
  return { ran: log.ran(), saved: readFileSync(path, "utf8") };
}

const claude = (id: string, name: string, input: Record<string, string>): AgentCallEvent[] => [
  { type: "tool_call", id, name, kind: name === "Bash" ? "command" : "other", input },
  { type: "tool_result", id, ...(name === "Bash" && { exitCode: 0, output: "ok" }) },
];
const codex = (id: string, command: string): AgentCallEvent[] => [
  { type: "tool_call", id, name: "command", kind: "command", input: { command: `/bin/zsh -c '${command}'` } },
  { type: "tool_result", id, exitCode: 0, output: "ok" },
];

describe("what the lines of an attempt say it reached", () => {
  it("counts a Claude Code run: files its Read tool opened once each, paths outside the worktree by kind, and a read through the shell as a command", () => {
    const { ran, saved } = ranOf([
      ...claude("t1", "Read", { file_path: "src/a.ts" }),
      ...claude("t2", "Read", { file_path: "src/a.ts" }),
      ...claude("t3", "Read", { file_path: "outside:9f3a1c" }),
      ...claude("t4", "Grep", { pattern: "groundY", path: "outside:77aa02" }),
      ...claude("t5", "Grep", { pattern: "groundY", path: "src" }),
      ...claude("t6", "Bash", { command: "cat src/a.ts | head -20" }),
      ...claude("t7", "Bash", { command: "cat ~/.config/app.json" }),
    ]);
    // Two different files opened (a.ts twice is one); one path outside by Read and a different one by Grep; one command names a path outside.
    expect(ran).toEqual({ commands: 2, files: 0, questions: 0, errors: 0, read: 2, outsideFiles: 2, outsideCommands: 1 });
    // Only numbers are kept: no hash, no path outside the worktree, and no `reached` field reaches the saved lines.
    expect(saved).not.toContain("9f3a1c");
    expect(saved).not.toContain("app.json");
    expect(saved).not.toContain("reached");
  });

  it("counts a Codex CLI run: it has no read tool, so every file it read is a command, and a path outside the worktree is a command that names one", () => {
    const { ran, saved } = ranOf([...codex("c1", "sed -n 1,40p src/a.ts"), ...codex("c2", "cat ~/notes/earlier.md"), ...codex("c3", "pnpm test")]);
    expect(ran).toEqual({ commands: 3, files: 0, questions: 0, errors: 0, read: 0, outsideFiles: 0, outsideCommands: 1 });
    expect(saved).not.toContain("earlier.md");
  });

  it("does not count a device file, a URL or a flag as a path outside the worktree", () => {
    const { ran } = ranOf([...codex("c1", "curl -sS https://example.com -o /dev/null"), ...codex("c2", "git log --oneline -n 5 2>&1"), ...codex("c3", "ls -la ./src")]);
    expect(ran).toMatchObject({ commands: 3, outsideCommands: 0 });
  });

  it("counts a command that names a path in the home folder, and not one that names a system or tool path or a temp file", () => {
    const outside = (command: string) => ranOf(codex("c1", command)).ran.outsideCommands;
    expect(outside("/usr/bin/git status")).toBe(0);
    expect(outside("/tmp/x --run")).toBe(0);
    expect(outside(`cat ${join(tmpdir(), "x")}`)).toBe(0);
    expect(outside("ls /opt/homebrew/bin /etc/hosts")).toBe(0);
    expect(outside("~/bin/x --run")).toBe(1);
    expect(outside("cat ~/notes/today.md")).toBe(1);
    expect(outside("cat /Volumes/data/report.csv")).toBe(1);
    expect(outside("/usr/bin/env cat ~/notes/today.md")).toBe(1);
  });

  it("does not count regex slashes, URL-like or resource paths, a container path, a bare ~ or a macOS temp folder as a file outside", () => {
    const outside = (command: string) => ranOf(codex("c1", command)).ran.outsideCommands;
    for (const command of [
      "sed -n '/startHandler/,/^}/p' src/server.ts",
      "awk '/timeout/ {print $1}' logs/app.log",
      'grep -rn "/api/v1/orders" src',
      "az resource show --ids /subscriptions/0000/resourceGroups/rg/providers/Microsoft.Web/sites/app",
      "xmllint --xpath '/project/version' pom.xml",
      "kubectl exec pod -- ls /app/config",
      "cat /private/var/folders/ab/cd/T/x.txt",
      `az monitor log-analytics query --analytics-query "traces | where type =~ 'microsoft.web/sites'"`,
      'if [[ "$line" =~ ^ERROR ]]; then echo bad; fi',
      "git show HEAD~3:src/a.ts",
    ])
      expect(outside(command), command).toBe(0);
  });

  it("does not count a quoted sed, grep or awk pattern as a path, and still counts a path named beside it", () => {
    const outside = (command: string) => ranOf(claude("t1", "Bash", { command })).ran.outsideCommands;
    // From the M1 run of dogfood round 5: the sed address is no file.
    expect(outside(`cat package.json | sed -n '/"scripts"/,/}/p'`)).toBe(0);
    expect(outside(`awk '/a/,/b/ {print "/api/x"}' src/a.log`)).toBe(0);
    // A pattern that names a path of the person's data is counted, as it is left out of the logged text.
    expect(outside(`grep -rn '/Users/x/y' src`)).toBe(1);
    // The quoted argument of a flag that reads a file is a file, not a pattern.
    for (const command of [`grep -f '/Users/x/patterns.txt' src`, `sed -f '/Users/x/script.sed' a.txt`, `awk -f '/Users/x/prog.awk' a.txt`, `rg --files '/Users/x/secrets'`, `rg --ignore-file '/Users/x/.ignore' foo`]) expect(outside(command), command).toBe(1);
    expect(outside(`sed -n '/a/,/b/p' ~/notes/today.md`)).toBe(1);
    expect(outside(`grep -rn 'x' ~/notes`)).toBe(1);
    // A quoted file argument is not the pattern.
    expect(outside(`cat '/Users/x/y.txt'`)).toBe(1);
  });

  it("counts a path of a file tool only when it is the user's own data: a Read of a system, temp or CLI-own file raises no point, though it is a file read", () => {
    const read = (id: string, hash: string, notUserData: boolean): AgentCallEvent[] => [
      { type: "tool_call", id, name: "Read", kind: "other", input: { file_path: `outside:${hash}` }, ...(notUserData && { notUserData: true as const }) },
      { type: "tool_result", id },
    ];
    const { ran } = ranOf([...read("a", "aa01", true), ...read("b", "bb02", true), ...read("c", "cc03", false)]);
    expect(ran).toMatchObject({ read: 3, outsideFiles: 1 });
  });

  it("counts a path outside the worktree by its hash, which never shows in a line", () => {
    const path = join(dir, "lines.jsonl");
    const log = createLineLog({ path, now: () => 1 });
    const lines = createAgentLines(log, () => 1);
    for (const index of [0, 1, 2, 2]) lines.event({ type: "tool_call", id: `r${index}`, name: "Read", kind: "other", input: { file_path: `outside:${index}abc` } });
    expect(log.ran()).toMatchObject({ read: 3, outsideFiles: 3 });
    expect(readFileSync(path, "utf8")).not.toContain("abc");
  });
});
