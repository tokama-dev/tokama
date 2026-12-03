import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentCallEvent, type DecisionId, type ItemEventBody, type LogLine, MAX_ATTEMPT_LINES, outputHead, outputTail, type StepId } from "../../kernel/schemas/index.js";
import { commandFailed, commandText, createAgentLines, createLineLog, type EventContext, type LineInput, linesForEvent, readLines, secondsText } from "./attempt-lines.js";

let dir: string;
let now: number;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tk-lines-")));
  now = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const path = () => join(dir, "lines.jsonl");
const open = (onSaved?: (seq: number) => void) => createLineLog({ path: path(), now: () => now, ...(onSaved !== undefined && { onSaved }) });
const saved = (): LogLine[] =>
  readFileSync(path(), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogLine);

/** Runs the events an agent CLI's parser gives (the parsers' own tests replay the recorded streams) through the agent mapper, one second apart. */
function replay(events: readonly AgentCallEvent[]): LogLine[] {
  const log = open();
  const lines = createAgentLines(log, () => now);
  for (const event of events) {
    now += 1000;
    lines.event(event);
  }
  return saved();
}

describe("the agent's lines from what an agent CLI's parser gives", () => {
  const call = (id: string, name: string, kind: "edit" | "command" | "other", input: Record<string, string>): AgentCallEvent => ({ type: "tool_call", id, name, kind, input });

  it("maps the words, the file it wrote and the command it ran with its output", () => {
    const lines = replay([
      { type: "text", text: "I'll create a simple Python script." },
      call("a", "Write", "edit", { file_path: "hello.py" }),
      { type: "tool_result", id: "a" },
      { type: "text", text: "Now I'll run it:" },
      call("b", "Bash", "command", { command: "python3 hello.py" }),
      { type: "tool_result", id: "b", isError: false, exitCode: 0, output: "hello" },
    ]);
    expect(lines.map((line) => [line.kind, line.text])).toEqual([
      ["say", "I'll create a simple Python script."],
      ["edit", "hello.py"],
      ["say", "Now I'll run it:"],
      ["run", "python3 hello.py"],
      ["run_end", "hello"],
    ]);
    // The edit leads to the Diff tab at its file; the end of the command points back at its run.
    expect(lines[1]).toMatchObject({ by: "agent", ref: { tab: "diff", path: "hello.py" } });
    expect(lines[4]).toMatchObject({ of: lines[3]!.seq, exitCode: 0, durationMs: 1000 });
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("writes a failed command as an error line with its exit code, and a search, a read and any other tool as the lines of their kind", () => {
    const lines = replay([
      call("a", "Read", "other", { file_path: "src/a.ts" }),
      call("b", "Grep", "other", { pattern: "groundY", path: "." }),
      call("c", "WebFetch", "other", { url: "https://tokama.dev" }),
      call("d", "Bash", "command", { command: "pnpm lint" }),
      { type: "tool_result", id: "d", isError: true, exitCode: 1, output: "src/a.ts:41  'rows' is never reassigned", more: 2 },
      call("e", "Edit", "edit", { file_path: "outside:3fa9c1d2" }),
      { type: "tool_result", id: "e" },
    ]);
    expect(lines.map((line) => [line.kind, line.text])).toEqual([
      ["read", "src/a.ts"],
      ["read", 'search "groundY"'],
      ["other", "WebFetch https://tokama.dev"],
      ["run", "pnpm lint"],
      ["error", "src/a.ts:41  'rows' is never reassigned"],
      ["edit", "a file outside the worktree"],
    ]);
    expect(lines[4]).toMatchObject({ of: lines[3]!.seq, exitCode: 1, more: 2 });
    // A file outside the worktree has no Diff link and is not counted as a changed file.
    expect(lines[5]!.ref).toBeUndefined();
  });

  it("writes a failed edit as an error: no file changed, no Diff link, and the retry that works is the only edit line", () => {
    const log = open();
    const lines = createAgentLines(log, () => now);
    lines.event(call("a", "Edit", "edit", { file_path: "src/a.ts" }));
    lines.event({ type: "tool_result", id: "a", isError: true, output: "String to replace not found in file." });
    expect(log.ran().files).toBe(0);
    lines.event(call("b", "Edit", "edit", { file_path: "src/a.ts" }));
    lines.event({ type: "tool_result", id: "b" });
    expect(saved().map((line) => [line.kind, line.text, line.ref])).toEqual([
      ["error", "Edit failed\nString to replace not found in file.", undefined],
      ["edit", "src/a.ts", { tab: "diff", path: "src/a.ts" }],
    ]);
    expect(log.ran()).toMatchObject({ commands: 0, files: 1, questions: 0, errors: 1 });
  });

  it("writes a command that was stopped by a signal with no exit code, and a failed tool that is no command as an error", () => {
    const lines = replay([
      call("a", "Bash", "command", { command: "sleep 99" }),
      { type: "tool_result", id: "a", exitCode: null },
      call("b", "WebFetch", "other", { url: "https://tokama.dev" }),
      { type: "tool_result", id: "b", isError: true, output: "timeout" },
    ]);
    expect(lines.map((line) => [line.kind, line.exitCode, line.text])).toEqual([
      ["run", undefined, "sleep 99"],
      ["error", null, ""],
      ["other", undefined, "WebFetch https://tokama.dev"],
      ["error", undefined, "WebFetch failed\ntimeout"],
    ]);
  });
});

describe("a failed command, by one rule for the lines and for what the attempt ran", () => {
  // The shapes the parsers give for a piped command that exited 0: Claude Code (`is_error: false`, no
  // exit code line) and Codex CLI (`exit_code: 0`, status completed).
  const piped = (command: string, output: string, via: "claude" | "codex"): AgentCallEvent[] => [
    { type: "tool_call", id: "p", name: via === "claude" ? "Bash" : "command", kind: "command", input: { command: via === "claude" ? command : `/bin/zsh -c '${command}'` } },
    { type: "tool_result", id: "p", isError: false, exitCode: 0, output },
  ];
  const ranOf = (events: readonly AgentCallEvent[]) => {
    const log = open();
    const lines = createAgentLines(log, () => now);
    for (const event of events) lines.event(event);
    return { kinds: saved().map((line) => line.kind), ran: log.ran() };
  };

  it.each([
    ["claude", "cat missing.txt | head -5", "cat: missing.txt: No such file or directory"],
    ["codex", "cat missing.txt | head -5", "cat: missing.txt: No such file or directory\n"],
    ["claude", "curl -sS https://example.invalid/x | jq .", "curl: (6) Could not resolve host: example.invalid"],
    ["codex", "kubectl get pods 2>&1 | tail -3", "zsh: command not found: kubectl"],
    ["claude", "az group list 2>&1 | head", "ERROR: Please run 'az login' to setup account."],
  ] as const)("counts a piped command that exited 0 but wrote an error (%s: %s)", (via, command, output) => {
    const { kinds, ran } = ranOf(piped(command, output, via));
    expect(kinds).toEqual(["run", "error"]);
    expect(ran).toMatchObject({ commands: 1, files: 0, questions: 0, errors: 1 });
  });

  it.each([
    ["claude", "az account show 2>&1; echo ---; ls", "ERROR: Please run 'az login' to setup account."],
    ["codex", "cat missing.txt; echo done", "cat: missing.txt: No such file or directory\ndone"],
    ["claude", "cat missing.txt || true", "cat: missing.txt: No such file or directory"],
    ["claude", "cd orders-api && git status && pnpm test", "fatal: not a git repository"],
    ["claude", "python3 job.py 2>&1 | tail -5", "Traceback (most recent call last):\n  File \"job.py\", line 1"],
  ] as const)("counts a chain that exited 0 but wrote an error (%s: %s)", (via, command, output) => {
    expect(ranOf(piped(command, output, via)).ran.errors).toBe(1);
  });

  it.each([
    ["for b in main dev; do git show $b:x.ts | head -3; done", "fatal: path 'x.ts' does not exist in 'main'"],
    ["if true; then az account show 2>&1 | head -3; fi", "ERROR: Please run 'az login' to setup account."],
    ["q(){ az monitor query \"$1\" 2>&1 | head; }; q orders", "ERROR: Please run 'az login' to setup account."],
    ["timeout 30 az account show 2>&1 | head -3", "ERROR: Please run 'az login' to setup account."],
    ["ls *.txt | xargs cat", "cat: b.txt: No such file or directory"],
    ["env LANG=C nice -n 5 cat missing.txt | head", "cat: missing.txt: No such file or directory"],
  ])("finds the program inside loops, ifs, function bodies and wrappers (%s)", (command, output) => {
    expect(commandFailed(command, { isError: false, exitCode: 0, output })).toBe(true);
  });

  // Recorded summaries of a piped test run that exited 0 (the `tail` or `tee` ended it).
  it.each([
    ["node --test 2>&1 | tail -25", "# tests 12\n# suites 3\n# pass 11\n# fail 1\n# cancelled 0\n# skipped 0"],
    ["cd packages/core && node --import tsx --test src/*.test.ts 2>&1 | tail -25", "# pass 4\n# fail 2"],
    ["npx vitest run 2>&1 | tail -8", " Test Files  1 failed | 2 passed (3)\n      Tests  1 failed | 9 passed (10)\n   Duration  1.2s"],
    ["pnpm exec vitest run 2>&1 | tail -8", "      Tests  12 failed | 9 passed (21)"],
    ["npx jest 2>&1 | tail -8", "Test Suites: 1 failed, 2 passed, 3 total\nTests:       2 failed, 9 passed, 11 total"],
    ["pytest -q 2>&1 | tail -5", "FAILED tests/test_orders.py::test_total - assert 3 == 4\n1 failed, 12 passed in 0.31s"],
    ["python3 -m pytest 2>&1 | tail -5", "=========== 2 failed, 3 passed in 0.52s ==========="],
    ["go test ./... 2>&1 | tail -20", "--- FAIL: TestTotal (0.00s)\nFAIL\nFAIL\torders-api/internal/cart\t0.004s"],
    ["go test ./... 2>&1 | tail -3", "FAIL\torders-api/internal/cart\t0.004s"],
    ["cargo test 2>&1 | tail -6", "test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["pnpm test 2>&1 | tail -25", "# pass 11\n# fail 1"],
    ["pnpm -r test 2>&1 | tail -25", "      Tests  1 failed | 9 passed (10)"],
    ["npm run test:unit 2>&1 | tee test.log", "1 failed, 4 passed in 0.10s"],
    ["time (node --test 2>&1) | tail -5", "# fail 3"],
    ["node --test 2>&1 | tail -8", "ℹ pass 6\nℹ fail 1\nℹ cancelled 0"],
    ["node --test 2>&1 | tail -25", "ℹ duration_ms 138.4\n\n✖ failing tests:\n\ntest at a.test.mjs:5:1"],
    ["npx tsx --test src/*.test.ts 2>&1 | tail -8", "# fail 1"],
    ["tsx --test src/a.test.ts 2>&1 | tail -8", "ℹ fail 2"],
    ["uv run pytest -q 2>&1 | tail -3", "1 failed, 12 passed in 0.31s"],
    ["poetry run pytest 2>&1 | tail -3", "=========== 1 failed, 3 passed in 0.52s ==========="],
    ["pnpm test 2>&1 | tail -25", "FAIL\torders-api/internal/cart\t0.004s"],
    ["pnpm test 2>&1 | tail -25", "--- FAIL: TestTotal (0.00s)"],
  ])("counts a piped test run that exited 0 but reported failures (%s)", (command, output) => {
    expect(commandFailed(command, { isError: false, exitCode: 0, output })).toBe(true);
    expect(ranOf(piped(command, output, "claude")).ran.errors).toBe(1);
  });

  it.each([
    ["node --test 2>&1 | tail -25", "# tests 12\n# pass 12\n# fail 0\n# cancelled 0"],
    ["npx vitest run 2>&1 | tail -8", " Test Files  3 passed (3)\n      Tests  10 passed (10)"],
    ["npx vitest run 2>&1 | tail -8", "      Tests  0 failed | 10 passed (10)"],
    ["npx jest 2>&1 | tail -8", "Tests:       0 failed, 11 passed, 11 total"],
    ["pytest -q 2>&1 | tail -5", "0 failed, 12 passed in 0.31s"],
    ["pytest -q 2>&1 | tail -5", "12 passed in 0.31s"],
    ["go test ./... 2>&1 | tail -3", "ok  \torders-api/internal/cart\t0.004s"],
    ["cargo test 2>&1 | tail -6", "test result: ok. 4 passed; 0 failed; 0 ignored"],
    ["pnpm test 2>&1 | tail -25", "# pass 12\n# fail 0"],
    ["node --test 2>&1 | tail -25", "ℹ pass 7\nℹ fail 0\nℹ cancelled 0"],
    ["uv run ruff check 2>&1 | tail -3", "1 failed, 2 passed in 0.31s"],
    // A package script may print `FAIL` for other reasons (jest names a failing file so); only go's own forms count there.
    ["pnpm test 2>&1 | tail -25", "FAIL src/a.test.ts\nFAIL: retry later"],
    // The marker belongs to the runner the command runs: another command that prints it is no test run.
    ["cat results.txt | tail -3", "# fail 2"],
    ["grep -h fail results.txt | head -3", "Tests: 2 failed"],
    ["node build.js 2>&1 | tail -3", "# fail 2"],
    ["go build ./... 2>&1 | tail -3", "FAIL"],
    ["cargo build 2>&1 | tail -3", "test result: FAILED."],
    ["pnpm lint 2>&1 | tail -3", "1 failed, 2 passed in 0.31s"],
    ["echo \"node --test\" | cat", "# fail 2"],
    ["node --test", "# fail 2"],
  ])("does not count a piped command whose output is a passing run or no test run (%s)", (command, output) => {
    expect(commandFailed(command, { isError: false, exitCode: 0, output })).toBe(false);
  });

  // Real `node --test` output (Node 26, one failing test of seven), cut as the parsers of both CLIs cut it: the first 20 lines, how many are left, and the end.
  const real = (name: string) => readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "node-test-output", name), "utf8");
  const handed = (raw: string) => {
    const head = outputHead(raw);
    return { ...head, ...(head.more > 0 && { tail: outputTail(raw) }) };
  };

  it.each([
    ["claude", "node --test 2>&1 | tail -25", "node-tap-tail25.txt", "# fail 1"],
    ["codex", "node --test 2>&1 | tail -25", "node-spec-tail25.txt", "✖ failing tests:"],
    ["claude", "pnpm test 2>&1 | cat", "node-tap-full.txt", "# fail 1"],
    ["codex", "pnpm test 2>&1 | tee test.log", "node-tap-full.txt", "# fail 1"],
    ["claude", "node --test; echo done", "node-tap-full.txt", "# fail 1"],
  ] as const)("counts a real piped test run whose summary is past the saved head, and shows the deciding line on the row (%s: %s, %s)", (via, command, file, marker) => {
    const result = handed(real(file));
    // Except in the spec format, where `✖ failing tests:` is the fourth line, the summary is not among the saved lines: only the end of the output holds it.
    if (file !== "node-spec-tail25.txt") expect(result.output?.split("\n").map((line) => line.trim())).not.toContain(marker);
    const events: AgentCallEvent[] = [
      { type: "tool_call", id: "p", name: via === "claude" ? "Bash" : "command", kind: "command", input: { command: via === "claude" ? command : `/bin/zsh -lc '${command}'` } },
      { type: "tool_result", id: "p", isError: false, exitCode: 0, ...result },
    ];
    const { kinds, ran } = ranOf(events);
    expect(kinds).toEqual(["run", "error"]);
    expect(ran.errors).toBe(1);
    const end = saved()[1];
    expect(end?.exitCode).toBe(0);
    expect(end?.more).toBe(result.more);
    expect(end?.text.split("\n").filter((line) => line.trim() === marker)).toHaveLength(1);
    // The row knows where the deciding line is, whether the head held it or it was added after the head.
    expect(end?.text.split("\n")[end.decides ?? -1]?.trim()).toBe(marker);
  });

  it("does not add a line to a row whose saved head holds the deciding line, and counts a long passing run as good", () => {
    expect(ranOf(piped("node --test 2>&1 | tail -8", "# tests 7\n# pass 6\n# fail 1", "claude")).ran.errors).toBe(1);
    expect(saved()[1]?.text).toBe("# tests 7\n# pass 6\n# fail 1");
    expect(saved()[1]?.decides).toBe(2);
    const passing = real("node-tap-full.txt").replace("not ok 7", "ok 7").replace("# pass 6", "# pass 7").replace("# fail 1", "# fail 0");
    expect(commandFailed("pnpm test 2>&1 | cat", { isError: false, exitCode: 0, ...handed(passing) })).toBe(false);
  });

  it("reads the end of a long output for test summaries only, not for the error lines of other tools", () => {
    const rows = `${Array.from({ length: 499 }, (_, i) => `row ${i}`).join("\n")}\nERROR: payment declined\nrow 501`;
    const query = "az monitor app-insights query --app orders --analytics-query \"traces | project message\" -o tsv | cat";
    expect(commandFailed(query, { isError: false, exitCode: 0, ...handed(rows) })).toBe(false);
    const log = `${Array.from({ length: 300 }, (_, i) => `commit ${i}`).join("\n")}\nfatal: not a git repository was the message\ncommit 301`;
    expect(commandFailed("git log -n 300 | cat", { isError: false, exitCode: 0, ...handed(log) })).toBe(false);
    // The first lines still decide for these tools.
    expect(commandFailed(query, { isError: false, exitCode: 0, ...handed(`ERROR: Please run 'az login'\n${rows}`) })).toBe(true);
  });

  it("keeps the deciding line on a row whose head fills the whole line length", () => {
    const head = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")} ${"x".repeat(114)}`).join("\n");
    // The parser's head is cut to 2,000 characters.
    const events: AgentCallEvent[] = [
      { type: "tool_call", id: "p", name: "Bash", kind: "command", input: { command: "node --test 2>&1 | cat" } },
      { type: "tool_result", id: "p", isError: false, exitCode: 0, output: head.slice(0, 2000), more: 12, tail: "# tests 7\n# fail 1" },
    ];
    expect(ranOf(events).kinds).toEqual(["run", "error"]);
    const text = saved()[1]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text.split("\n").at(-1)).toBe("# fail 1");
    expect(saved()[1]?.decides).toBe(text.split("\n").length - 1);
  });

  it("saves no deciding line on a command that ended well or failed by its own exit", () => {
    ranOf(piped("node --test 2>&1 | tail -8", "# tests 7\n# pass 7\n# fail 0", "claude"));
    expect(saved()[1]?.decides).toBeUndefined();
    ranOf([
      { type: "tool_call", id: "p", name: "Bash", kind: "command", input: { command: "node --test 2>&1 | tail -8" } },
      { type: "tool_result", id: "p", isError: true, exitCode: 1, output: "# fail 1" },
    ]);
    expect(saved()[1]?.decides).toBeUndefined();
  });

  it("stays fast on a very long run of digits or redirect signs", () => {
    const started = performance.now();
    expect(commandFailed(`echo ${"1".repeat(60_000)} | cat`, { exitCode: 0, output: "ok" })).toBe(false);
    expect(commandFailed(`echo ${">".repeat(60_000)} | cat`, { exitCode: 0, output: "ok" })).toBe(false);
    expect(commandFailed("pnpm test | tail", { exitCode: 0, output: `Tests ${" 1".repeat(30_000)}\n${"= 1 passed, ".repeat(5_000)}` })).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
  });

  // Each command did its work and wrote words that look like an error: log lines, query rows, files.
  it.each([
    ["grep -hE \"error|fatal\" logs/app.log", "error: connection reset by peer"],
    ["cat logs/app.log | tail -3", "ERROR:root:order 12 failed"],
    ["az monitor app-insights query --analytics-query \"exceptions | project outerMessage | take 3\" -o tsv", "Error: Network Error"],
    ["grep -h open logs/app.log | head -2", "open: orders.db: No such file or directory"],
    ["cat chart/values.yaml | head -4", "  error: ignore"],
    ["grep -rh Traceback docs | head -1", "Traceback (most recent call last):"],
    ["git log --format=%s | head -2", "error: handle a missing order"],
    ["cat logs/app.log | head -2", "ERROR: payment declined"],
    ["cat notes.txt; echo done", "curl: (6) is the text of a note"],
  ])("does not count a command whose output only contains error words (%s)", (command, output) => {
    expect(commandFailed(command, { isError: false, exitCode: 0, output })).toBe(false);
  });

  it("does not count a command whose output is fine, or a single command that wrote the same words", () => {
    expect(ranOf(piped("git log --oneline | head -3", "a1b2c3 fix the thing\n", "claude")).ran.errors).toBe(0);
    expect(ranOf(piped("grep -rn TODO src | wc -l", "0", "codex")).ran.errors).toBe(0);
    expect(ranOf(piped("a || b", "cat: x: No such file or directory", "claude")).ran.errors).toBe(0);
    expect(ranOf(piped("cat missing.txt", "cat: missing.txt: No such file or directory", "claude")).ran.errors).toBe(0);
  });

  it("counts a command by its exit code or the CLI's error flag, piped or not, as before", () => {
    expect(commandFailed("a | b", { exitCode: 1 })).toBe(true);
    expect(commandFailed("pnpm test", { exitCode: null })).toBe(true);
    expect(commandFailed("pnpm test", { isError: true })).toBe(true);
    expect(commandFailed("pnpm test", { exitCode: 0, output: "ok" })).toBe(false);
  });
});

describe("a line log", () => {
  it("numbers lines from 1, tells the engine after each one, and counts what ran", () => {
    const told: number[] = [];
    const log = open((seq) => told.push(seq));
    log.add({ by: "agent", kind: "run", text: "pnpm test" });
    log.add({ by: "agent", kind: "edit", text: "a.ts", ref: { tab: "diff", path: "a.ts" } });
    log.add({ by: "agent", kind: "edit", text: "a.ts", ref: { tab: "diff", path: "a.ts" } });
    log.add({ by: "agent", kind: "edit", text: "b.ts", ref: { tab: "diff", path: "b.ts" } });
    log.add({ by: "tokama", kind: "ask", text: "Build it this way?" });
    log.add({ by: "tokama", kind: "error", text: "Check failed" });
    expect(told).toEqual([1, 2, 3, 4, 5, 6]);
    expect(log.last()).toBe(6);
    // Two different files, not three edits.
    expect(log.ran()).toEqual({ commands: 1, files: 2, questions: 1, errors: 1, read: 0, outsideFiles: 0, outsideCommands: 0 });
  });

  it("continues the numbers of a log that exists when the engine starts again", () => {
    open().add({ by: "agent", kind: "say", text: "one" });
    open().add({ by: "agent", kind: "say", text: "two" });
    expect(saved().map((line) => line.seq)).toEqual([1, 2]);
  });

  it("removes terminal control sequences and secrets, and keeps markup as the text it is", () => {
    const log = open();
    log.add({ by: "agent", kind: "say", text: "\u001b[31m<script>alert(1)</script>\u001b[0m \u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007 <b>bold</b>\u0000\u0007 key ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    const [line] = saved();
    expect(line!.text).toContain("<script>alert(1)</script>");
    expect(line!.text).toContain("<b>bold</b>");
    for (const forbidden of ["\u001b", "\u0000", "\u0007", "evil.example", "ghp_"]) expect(line!.text).not.toContain(forbidden);
  });

  // 20,000 appends, each its own write: slow on a loaded machine.
  it("cuts a long text, and stops at the line limit with one line that says so", { timeout: 60_000 }, () => {
    const log = open();
    log.add({ by: "agent", kind: "say", text: "x".repeat(5000) });
    expect(saved()[0]!.text.length).toBe(2000);
    writeFileSync(path(), "");
    const full = createLineLog({ path: join(dir, "full.jsonl"), now: () => now });
    let last = 0;
    for (let n = 0; n < MAX_ATTEMPT_LINES + 5; n++) last = full.add({ by: "agent", kind: "read", text: `f${n}` });
    expect(last).toBe(0);
    const text = readFileSync(join(dir, "full.jsonl"), "utf8").trimEnd().split("\n");
    expect(text).toHaveLength(MAX_ATTEMPT_LINES + 1);
    expect(JSON.parse(text.at(-1)!)).toMatchObject({ kind: "event", text: expect.stringContaining("The log is full") });
    // After a restart the notice is not written again.
    const again = createLineLog({ path: join(dir, "full.jsonl"), now: () => now });
    expect(again.add({ by: "agent", kind: "read", text: "more" })).toBe(0);
    expect(readFileSync(join(dir, "full.jsonl"), "utf8").trimEnd().split("\n")).toHaveLength(MAX_ATTEMPT_LINES + 1);
  });

  it("is read back after a line number, the newest lines first cut, and a line damaged by a cut write is left out", async () => {
    const log = open();
    for (let n = 1; n <= 10; n++) log.add({ by: "agent", kind: "read", text: `f${n}` });
    writeFileSync(path(), `${readFileSync(path(), "utf8")}{"seq":11,"at":1,"by":"agent","kind":"re`);
    expect((await readLines(path(), 0, 400)).lines).toHaveLength(10);
    const page = await readLines(path(), 4, 3);
    expect(page.lines.map((line) => line.seq)).toEqual([8, 9, 10]);
    expect(page.last).toBe(10);
    expect(await readLines(join(dir, "none.jsonl"), 0, 10)).toEqual({ lines: [], last: 0 });
  });
});

describe("commandText", () => {
  it("takes the shell off, and leaves out a path outside the worktree", () => {
    expect(commandText("/bin/zsh -c 'pnpm test'")).toBe("pnpm test");
    expect(commandText('bash -lc "cat /etc/passwd"')).toBe("cat <outside path>");
    expect(commandText("pnpm test ./src")).toBe("pnpm test ./src");
    expect(commandText("/bin/zsh -c 'curl -sS https://example.com -o /dev/null'")).toBe("curl -sS https://example.com -o /dev/null");
  });
});

describe("Tokama's lines", () => {
  const STEP = "build" as StepId;
  const context = (over: Partial<EventContext> = {}): EventContext => ({ attemptOf: () => 2, stepOfDecision: () => STEP, checkCount: () => 1, ...over });
  const one = (event: ItemEventBody, over?: Partial<EventContext>): LineInput | undefined => linesForEvent(event, context(over)).find((entry) => entry.line.kind !== "event" || entry.line.text !== "")?.line;

  it("says that an attempt started, and why when it is not the first", () => {
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 1, why: "first" })).toMatchObject({ by: "tokama", kind: "event", text: "Attempt 1 started" });
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 2, why: "checks_failed" })?.text).toBe("Attempt 2 started · why: checks failed");
  });

  it("writes a check as passed or as an error, and leads to the check of its attempt", () => {
    const base = { type: "check_result" as const, stepId: STEP, attempt: 2, command: "pnpm test", durationMs: 39_000 };
    expect(one({ ...base, exitCode: 0, passed: true }, { checkCount: () => 2 })).toMatchObject({ kind: "event", text: "Check passed · pnpm test · 39 s", ref: { tab: "checks", attempt: 2, n: 2 } });
    expect(one({ ...base, exitCode: 1, passed: false })).toMatchObject({ kind: "error", text: "Check failed · pnpm test · exit 1 · 39 s" });
    expect(one({ ...base, exitCode: 1, passed: false, setup: true })).toMatchObject({ kind: "error", text: "Setup failed · pnpm test · exit 1 · 39 s", ref: { tab: "checks", n: "setup" } });
  });

  it("writes a question, and the flags a change raised, from an opened decision, and the answer from a resolved one", () => {
    const opened: ItemEventBody = {
      type: "decision_opened",
      decisionId: "decision_1" as DecisionId,
      kind: "plan_approval",
      stepId: STEP,
      choices: [{ id: "approve", label: "Approve" }],
      detail: "Build it this way?",
      change: { files: 2, flags: [{ kind: "tests_edited", count: 2, paths: ["a.test.ts"], more: 0 }] },
    };
    expect(linesForEvent(opened, context()).map(({ line }) => [line.kind, line.text, line.ref])).toEqual([
      ["event", "Flags: tests edited 2", { tab: "diff" }],
      ["ask", "Build it this way?", { tab: "needs_you" }],
    ]);
    expect(one({ type: "decision_resolved", decisionId: "decision_1" as DecisionId, choice: "approve", note: "Header row only." })?.text).toBe("You answered: approve · “Header row only.”");
    // A failure of the run has its own line, not a question.
    expect(linesForEvent({ ...opened, kind: "run_failure", change: undefined }, context())).toEqual([]);
  });

  it("writes an agent's question, the reply as the engineer's words, and the run that carries it", () => {
    const asked: ItemEventBody = { type: "decision_opened", decisionId: "decision_1" as DecisionId, kind: "agent_question", stepId: STEP, choices: [{ id: "reply", label: "Send" }], detail: "builder asks: Which parser?" };
    expect(linesForEvent(asked, context()).map(({ line }) => [line.kind, line.text, line.ref])).toEqual([["ask", "builder asks: Which parser?", { tab: "needs_you" }]]);
    expect(one({ type: "decision_resolved", decisionId: "decision_1" as DecisionId, choice: "reply", note: "Use lib." })?.text).toBe("You answered · “Use lib.”");
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 2, reply: { toAttempt: 1, sameSession: true } })?.text).toBe("Attempt 2 started · your answer · same session");
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 2, reply: { toAttempt: 1, sameSession: false } })?.text).toBe("Attempt 2 started · your answer · new session, with your answer");
  });

  it("writes a follow-up as a question and its run as a follow-up, never as an answer", () => {
    const resolved: ItemEventBody = { type: "decision_resolved", decisionId: "decision_1" as DecisionId, choice: "reply", note: "Since when?" };
    expect(linesForEvent(resolved, context({ isFollowUp: () => true })).map(({ line }) => line.text)).toEqual(["You asked · follow-up · “Since when?”"]);
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 2, reply: { toAttempt: 1, sameSession: true, followUp: true } })?.text).toBe("Attempt 2 started · your follow-up · same session");
    expect(one({ type: "attempt_started", stepId: STEP, attempt: 2, reply: { toAttempt: 1, sameSession: false, followUp: true } })?.text).toBe("Attempt 2 started · your follow-up · new session, with the findings and your question");
  });

  it("writes a run that failed as an error and a stop as an event, and nothing for the events that need no line", () => {
    expect(one({ type: "attempt_ended", stepId: STEP, attempt: 2, result: "run_failed", failure: "crash", detail: "Claude Code was silent for 5 min." })).toMatchObject({ kind: "error", text: "The run failed · Claude Code was silent for 5 min." });
    expect(one({ type: "attempt_ended", stepId: STEP, attempt: 2, result: "stopped" })).toMatchObject({ kind: "event", text: "Stopped" });
    expect(linesForEvent({ type: "attempt_ended", stepId: STEP, attempt: 2, result: "passed" }, context())).toEqual([]);
    expect(linesForEvent({ type: "step_started", stepId: STEP }, context())).toEqual([]);
  });

  it("writes time in words", () => {
    expect([secondsText(0), secondsText(6_400), secondsText(59_600), secondsText(168_000)]).toEqual(["0 s", "6 s", "1 m 0 s", "2 m 48 s"]);
  });
});
