import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AttemptRecord } from "../../kernel/schemas/index.js";
import { attemptChecks, attemptLog, toolLine } from "./attempt-files.js";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tk-attempt-")));
  mkdirSync(join(dir, "attempts", "build-1"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const files = () => ({ path: (name: string) => join(dir, "attempts", "build-1", name), itemPath: (rel: string) => join(dir, ...rel.split("/")) });
const save = (name: string, text: string) => writeFileSync(files().path(name), text);
const attempt = (over: Partial<AttemptRecord> = {}): AttemptRecord => ({ attempt: 1, startedAt: 1, processes: [], checks: [], ...over });
const PLANNED = ["pnpm test", "pnpm lint", "pnpm build"];

describe("attemptChecks", () => {
  it("lists the recorded checks with the end of their output; a check recorded before durations has none", async () => {
    save("check-1.log", "\u001b[31mFAIL\u001b[39m one\n2 failing\n\n");
    const ended = attempt({
      endedAt: 9,
      result: "failed",
      checks: [
        { command: "pnpm test", exitCode: 1, passed: false, outputFile: "attempts/build-1/check-1.log", durationMs: 1500, at: 5 },
        { command: "pnpm lint", exitCode: 0, passed: true, at: 6 },
      ],
    });
    expect(await attemptChecks(ended, files(), PLANNED)).toEqual({
      attempt: 1,
      checks: [
        { command: "pnpm test", state: "failed", exitCode: 1, durationMs: 1500, summary: "2 failing", output: { text: "FAIL one\n2 failing\n", truncated: false, cutLines: 0, totalBytes: 30, totalLines: 3 } },
        { command: "pnpm lint", state: "passed", exitCode: 0, durationMs: null, summary: "", output: null },
      ],
    });
  });

  it("joins what was stopped to the command that left it, by command and kind: runs added up, names distinct; the agent's call joins no command", async () => {
    const ended = attempt({
      endedAt: 9,
      result: "failed",
      setup: { command: "pnpm install", exitCode: 0, passed: true, at: 3 },
      checks: [
        { command: "pnpm test", exitCode: 0, passed: true, at: 5 },
        { command: "pnpm lint", exitCode: 0, passed: true, at: 6 },
      ],
      stopped: [
        { during: "agent", count: 4, names: ["java"], at: 2 },
        { during: "setup", command: "pnpm install", count: 1, names: ["esbuild"], at: 3 },
        { during: "setup", command: "pnpm install", count: 1, names: ["esbuild", "node"], at: 3 },
        { during: "check", command: "pnpm test", count: 2, names: ["java", "node"], at: 5 },
        // A check with the same command as the setup is not the setup.
        { during: "check", command: "pnpm install", count: 9, names: ["x"], at: 5 },
      ],
    });
    const reply = await attemptChecks(ended, files(), PLANNED);
    expect(reply.setup?.stopped).toEqual({ count: 2, names: ["esbuild", "node"] });
    expect(reply.checks.map((c) => c.stopped)).toEqual([{ count: 2, names: ["java", "node"] }, undefined]);
  });

  it("while the attempt runs, the check whose log exists runs with its output so far, and the rest wait", async () => {
    expect((await attemptChecks(attempt(), files(), PLANNED)).checks.map((c) => [c.command, c.state])).toEqual([
      ["pnpm test", "waiting"],
      ["pnpm lint", "waiting"],
      ["pnpm build", "waiting"],
    ]);
    save("check-2.log", "linting 3 of 9\n");
    const inLint = attempt({ checks: [{ command: "pnpm test", exitCode: 0, passed: true, at: 5 }] });
    expect((await attemptChecks(inLint, files(), PLANNED)).checks).toEqual([
      expect.objectContaining({ command: "pnpm test", state: "passed" }),
      { command: "pnpm lint", state: "running", exitCode: null, durationMs: null, summary: "linting 3 of 9", output: { text: "linting 3 of 9", truncated: false, cutLines: 0, totalBytes: 15, totalLines: 1 } },
      { command: "pnpm build", state: "waiting", exitCode: null, durationMs: null, summary: "", output: null },
    ]);
  });

  it("an ended attempt shows the check it ended in: refused or not started with the reason, stopped with what it saved", async () => {
    const passed = { command: "pnpm test", exitCode: 0, passed: true, at: 5 };
    const refused = attempt({ endedAt: 9, result: "run_failed", detail: "The check could not run. `pnpm lint` was refused by the command policy.", checks: [passed] });
    expect((await attemptChecks(refused, files(), PLANNED)).checks).toEqual([
      expect.objectContaining({ state: "passed" }),
      { command: "pnpm lint", state: "not_run", exitCode: null, durationMs: null, summary: "The check could not run. `pnpm lint` was refused by the command policy.", output: null },
    ]);
    save("check-2.log", "partial\n");
    const stopped = attempt({ endedAt: 9, result: "stopped", detail: "Stopped by the engineer.", checks: [passed] });
    expect((await attemptChecks(stopped, files(), PLANNED)).checks[1]).toEqual({ command: "pnpm lint", state: "not_run", exitCode: null, durationMs: null, summary: "Stopped by the engineer.", output: expect.objectContaining({ text: "partial" }) });
  });

  it("an attempt that ended before its checks lists none", async () => {
    expect(await attemptChecks(attempt({ endedAt: 9, result: "run_failed" }), files(), PLANNED)).toEqual({ attempt: 1, checks: [] });
  });
});

describe("attemptLog", () => {
  it("serves the transcript's end and, once the attempt ended, the final message", async () => {
    save("transcript.txt", "I'll fix it.\n\n→ Edit src/a.ts\n\nDone.");
    save("agent.txt", "Done.");
    expect(await attemptLog(attempt({ endedAt: 9, result: "passed" }), files())).toEqual({
      attempt: 1,
      transcript: { text: "I'll fix it.\n\n→ Edit src/a.ts\n\nDone.", truncated: false, cutLines: 0, totalBytes: 38, totalLines: 5 },
      final: { text: "Done.", truncated: false },
    });
    // The final message is there once the agent's call ended, while the checks still run.
    expect((await attemptLog(attempt(), files())).final).toEqual({ text: "Done.", truncated: false });
  });

  describe("a line longer than the byte cap", () => {
    const NOTE = (size: string) => `[One line here is ${size} long, more than Tokama shows. Its last 2,000 characters follow. Open the file for all of it.]`;
    const CAP = 64 * 1024;
    const tail = async () => (await attemptLog(attempt(), files())).transcript!;

    it("shows a note and the line's last 2,000 characters when it is the last line", async () => {
      save("transcript.txt", `before\n${"a".repeat(CAP * 2)}${"b".repeat(2000)}`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      expect(shown.truncated).toBe(true);
      expect(shown.text).toBe(`${NOTE("130 KB")}\n${"b".repeat(2000)}`);
    });

    it("keeps the lines after it, in order, when it is in the middle", async () => {
      save("transcript.txt", `first\n${"a".repeat(CAP * 2)}z\nafter 1\nafter 2\n`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      expect(shown.text.split("\n")).toEqual([NOTE("128 KB"), `${"a".repeat(1999)}z`, "after 1", "after 2"]);
    });

    it("shows only the last of two long lines; the earlier one is out of the window", async () => {
      save("transcript.txt", `${"x".repeat(CAP + 10)}\n${"y".repeat(CAP + 20)}`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      expect(shown.text.split("\n")).toEqual([NOTE("64 KB"), "y".repeat(2000)]);
    });

    it("cuts the end on a character boundary when the characters are several bytes long", async () => {
      save("transcript.txt", `${"é".repeat(CAP)}\nend`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      const [, quote, last] = shown.text.split("\n");
      expect(quote).toBe("é".repeat(2000));
      expect(last).toBe("end");
    });

    it("counts 0 for a line that the byte cap cuts but that is shorter than the cap", async () => {
      save("transcript.txt", `${"a\n".repeat(CAP)}`);
      const shown = await tail();
      expect(shown.cutLines).toBe(0);
      expect(shown.truncated).toBe(true);
    });

    it("drops the note when more lines follow it than the line cap holds", async () => {
      save("transcript.txt", `${"a".repeat(CAP * 2)}\n${"l\n".repeat(401)}`);
      const shown = await tail();
      expect(shown.cutLines).toBe(0);
      expect(shown.text).not.toContain("One line here");
    });

    it("makes room for the note and the end by dropping the oldest lines after it, within both caps", async () => {
      save("transcript.txt", `${"a".repeat(CAP * 2)}\n${`${"m".repeat(203)}\n`.repeat(316)}`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      const lines = shown.text.split("\n");
      expect(lines.length).toBeLessThanOrEqual(400);
      expect(Buffer.byteLength(shown.text)).toBeLessThanOrEqual(CAP);
      expect(lines[0]).toBe(NOTE("128 KB"));
      expect(lines.at(-1)).toBe("m".repeat(203));
    });

    it("shows the end of a long line and the lines after it when the file has CRLF line breaks", async () => {
      save("transcript.txt", `first\r\n${"a".repeat(CAP * 2)}z\r\nafter 1\r\nafter 2\r\n`);
      const shown = await tail();
      expect(shown.cutLines).toBe(1);
      // The line's last 2,000 characters end with the carriage return, which is not shown.
      expect(shown.text.split("\n")).toEqual([NOTE("128 KB"), `${"a".repeat(1998)}z`, "after 1", "after 2"]);
    });

    it("keeps the last line of a CRLF file", async () => {
      save("transcript.txt", "one\r\ntwo\r\n");
      expect((await tail()).text).toBe("one\ntwo");
    });

    it("does the same for a check's output", async () => {
      save("check-1.log", `${"q".repeat(40_000)}\nlast`);
      const ended = attempt({ endedAt: 9, result: "failed", checks: [{ command: "pnpm test", exitCode: 1, passed: false, outputFile: "attempts/build-1/check-1.log", at: 5 }] });
      const output = (await attemptChecks(ended, files(), ["pnpm test"])).checks[0]!.output!;
      expect(output.cutLines).toBe(1);
      expect(output.text.split("\n")).toEqual([NOTE("39 KB"), "q".repeat(2000), "last"]);
    });
  });

  it("says a transcript that was not saved is missing, without failing", async () => {
    expect(await attemptLog(attempt({ endedAt: 9, result: "failed" }), files())).toEqual({ attempt: 1, transcript: null, final: null });
  });
});

describe("toolLine", () => {
  const call = (name: string, input: Record<string, string | number>) => ({ type: "tool_call" as const, id: "1", name, kind: "other" as const, input });

  it("names the tool and what it works on, relative to the worktree", () => {
    expect(toolLine(call("Read", { file_path: "/home/me/orders-api/.tokama/wt/x/src/list.ts" }), "/home/me/orders-api/.tokama/wt/x")).toBe("→ Read src/list.ts");
    expect(toolLine(call("Bash", { command: "pnpm test" }), "/wt")).toBe("→ Bash pnpm test");
    expect(toolLine(call("Glob", { limit: 3 }), "/wt")).toBe("→ Glob");
    // A known field wins over the order the model sent the fields in.
    expect(toolLine(call("Bash", { description: "Run the tests", command: "pnpm test" }), "/wt")).toBe("→ Bash pnpm test");
  });

  it("keeps it to one cleaned line of at most 300 characters", () => {
    expect(toolLine(call("Bash", { command: "echo a\nb\u001b[31m" }), "/wt")).toBe("→ Bash echo a b");
    const long = toolLine(call("Bash", { command: "x".repeat(500) }), "/wt");
    expect(long).toHaveLength(300);
    expect(long.endsWith("…")).toBe(true);
  });
});
