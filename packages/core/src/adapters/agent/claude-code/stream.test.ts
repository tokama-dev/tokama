import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentCallEventSchema, type AgentCallEvent } from "../../../kernel/schemas/index.js";
import { classifyFailure, createStreamParser, type StreamState } from "./stream.js";

// Stream parsing cases ported from ai-pipeline tests/test_claude_call.py (metrics from the result,
// fallback to `usage`, garbage lines), on the stream-json fixtures the fake CLI replays.

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "testing", "fixtures", `${name}.jsonl`), "utf8").split("\n");

function parse(lines: readonly string[], cwd = "/tmp/fixture/repo") {
  const parser = createStreamParser(cwd);
  const events: AgentCallEvent[] = lines.flatMap((line) => parser.line(line));
  for (const event of events) expect(AgentCallEventSchema.safeParse(event).success).toBe(true);
  return { events, state: parser.state() };
}

const line = (value: unknown) => JSON.stringify(value);

describe("Claude Code stream parser", () => {
  it("turns a recorded run into turns, text, tool calls and rate-limit events", () => {
    const { events } = parse(fixture("success"));
    expect(events.map((event) => event.type)).toEqual(["rate_limit", "turn", "text", "tool_call", "tool_result", "turn", "text", "tool_call", "tool_result", "turn", "text"]);
    expect(events).toContainEqual({ type: "tool_result", id: "call_cv9c3hv0" });
    expect(events).toContainEqual({ type: "tool_call", id: "call_cv9c3hv0", name: "Write", kind: "edit", input: { file_path: "hello.py", change: expect.stringMatching(/^[0-9a-f]{16}$/) } });
    expect(events).toContainEqual({ type: "tool_call", id: "call_va0yxsz1", name: "Bash", kind: "command", input: { command: "python3 hello.py" } });
  });

  it("hands over exit code 0 and the error text of a piped command whose first part failed, which the log's failure rule reads", () => {
    const { events } = parse([
      line({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "call_pipe", name: "Bash", input: { command: "cat missing.txt | head -5" } }] } }),
      line({ type: "user", message: { role: "user", content: [{ tool_use_id: "call_pipe", type: "tool_result", content: "cat: missing.txt: No such file or directory", is_error: false }] } }),
    ]);
    expect(events.at(-1)).toEqual({ type: "tool_result", id: "call_pipe", isError: false, exitCode: 0, output: "cat: missing.txt: No such file or directory" });
  });

  it("keeps the session id and sums tokens by type from modelUsage", () => {
    const { state } = parse(fixture("success"));
    expect(state.sessionId).toBe("d4bc8b9c-641c-40df-bc38-952463fb9366");
    expect(state.result?.isError).toBe(false);
    expect(state.usage).toEqual({ input: 5440, output: 213, cacheRead: 10831, cacheWrite: 0 });
    expect(state.modelUsage).toEqual({ "qwen3-coder:30b": { input: 5440, output: 213, cacheRead: 10831, cacheWrite: 0 } });
  });

  it("sums modelUsage over every model the call used", () => {
    const { state } = parse([
      line({
        type: "result",
        is_error: false,
        modelUsage: {
          "claude-opus-5-5": { inputTokens: 4, outputTokens: 191, cacheReadInputTokens: 7385, cacheCreationInputTokens: 7479 },
          "claude-haiku-5-5": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        },
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);
    expect(state.usage).toEqual({ input: 14, output: 196, cacheRead: 7385, cacheWrite: 7479 });
  });

  it("keeps the CLI's own cost estimate from a recorded result", () => {
    expect(parse(fixture("success")).state.costUsd).toBeCloseTo(0.0281862, 6);
    expect(parse(fixture("logged-out")).state.costUsd).toBe(0);
  });

  it("keeps an earlier cost when a later result reports zeroed totals, and has none without a result", () => {
    const { state } = parse([
      line({ type: "result", is_error: false, total_cost_usd: 0.42, modelUsage: {} }),
      line({ type: "result", is_error: true, total_cost_usd: 0, modelUsage: {} }),
    ]);
    expect(state.costUsd).toBe(0.42);
    expect(parse([line({ type: "assistant", message: { id: "m1", content: [] } })]).state.costUsd).toBeUndefined();
    expect(parse([line({ type: "result", is_error: false, total_cost_usd: "free" })]).state.costUsd).toBeUndefined();
  });

  it("falls back to the result's usage when modelUsage is empty", () => {
    const { state } = parse([line({ type: "result", is_error: false, modelUsage: {}, usage: { input_tokens: 5, output_tokens: 7 } })]);
    expect(state.usage).toEqual({ input: 5, output: 7, cacheRead: 0, cacheWrite: 0 });
    expect(state.modelUsage).toBeUndefined();
  });

  it("without a result, counts each message's usage once, not once per content block", () => {
    const message = (id: string, input: number) =>
      line({ type: "assistant", message: { id, content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: 1 } } });
    const { state } = parse([message("m1", 100), message("m1", 100), message("m2", 50)]);
    expect(state.usage).toEqual({ input: 150, output: 2, cacheRead: 0, cacheWrite: 0 });
  });

  it("converts rate-limit utilization to percent and reset times to epoch ms", () => {
    const { events } = parse(fixture("success"));
    expect(events[0]).toEqual({
      type: "rate_limit",
      status: "allowed",
      windows: [
        { window: "five_hour", usedPercent: 42, resetsAt: 1_795_000_000_000 },
        { window: "seven_day", usedPercent: 12.34, resetsAt: 1_795_500_000_000 },
      ],
    });
    const single = parse([line({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.9 } })]);
    expect(single.events).toEqual([{ type: "rate_limit", status: "allowed_warning", windows: [{ window: "seven_day", usedPercent: 90 }] }]);
  });

  const toolUse = (id: string, name: string, input: Record<string, unknown>, messageId = id) =>
    line({ type: "assistant", message: { id: messageId, content: [{ type: "tool_use", id, name, input }] } });
  const calls = (events: AgentCallEvent[]) => events.filter((event) => event.type === "tool_call");

  it("records no absolute path: a path outside the working directory becomes a distinct hash", () => {
    const { events } = parse(
      [
        line({ type: "system", subtype: "init", cwd: "/private/tmp/repo" }),
        toolUse("t1", "Read", { file_path: "/private/tmp/repo/src/a.ts", offset: 10, limit: 20 }),
        toolUse("t2", "Read", { file_path: "/tmp/repo/src/b.ts" }),
        toolUse("t3", "Read", { file_path: "/Users/someone/.ssh/config" }),
        toolUse("t4", "Grep", { pattern: "x", path: "/private/tmp/repo-other" }),
        toolUse("t5", "Glob", { pattern: "*.ts", path: "/tmp/repo" }),
        toolUse("t6", "Read", { file_path: "/Users/someone/.ssh/id_rsa" }),
        toolUse("t7", "Read", { file_path: "src/../../escape.txt" }),
        toolUse("t8", "Read", { file_path: "src/../ok.txt" }),
      ],
      "/tmp/repo",
    );
    expect(calls(events).map((event) => event.type === "tool_call" && event.input)).toEqual([
      { file_path: "src/a.ts", offset: 10, limit: 20 },
      { file_path: "src/b.ts" },
      { file_path: expect.stringMatching(/^outside:[0-9a-f]{16}$/) },
      { pattern: "x", path: expect.stringMatching(/^outside:[0-9a-f]{16}$/) },
      { pattern: "*.ts", path: "." },
      { file_path: expect.stringMatching(/^outside:[0-9a-f]{16}$/) },
      { file_path: expect.stringMatching(/^outside:/) },
      { file_path: "ok.txt" },
    ]);
    const inputs = calls(events).map((event) => (event.type === "tool_call" ? event.input : {}));
    expect(inputs[2]?.["file_path"]).not.toBe(inputs[5]?.["file_path"]);
    expect(JSON.stringify(events)).not.toContain("someone");
  });

  it("keeps only identity fields: no descriptions, and an edit's change as a short hash", () => {
    const { events } = parse([
      toolUse("t1", "Bash", { command: "npm test", description: "Run the tests", timeout: 60000 }),
      toolUse("t2", "Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }),
      toolUse("t3", "Edit", { file_path: "src/a.ts", old_string: "a", new_string: "c" }),
      toolUse("t4", "Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }),
      toolUse("t5", "WebFetch", { url: "https://tokama.dev", prompt: "summarize", nested: { x: 1 } }),
    ]);
    const inputs = calls(events).map((event) => (event.type === "tool_call" ? event.input : {}));
    expect(inputs[0]).toEqual({ command: "npm test", timeout: 60000 });
    expect(inputs[1]?.["change"]).not.toBe(inputs[2]?.["change"]);
    expect(inputs[1]).toEqual(inputs[3]);
    expect(inputs[1]).toEqual({ file_path: "src/a.ts", change: expect.any(String) });
    expect(inputs[4]).toEqual({ url: "https://tokama.dev", prompt: "summarize", nested: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(calls(events).map((event) => event.type === "tool_call" && event.kind)).toEqual(["command", "edit", "edit", "edit", "other"]);
  });

  it("keeps objects and arrays as a hash, so two different todo lists are not a repeat", () => {
    const { events } = parse([
      toolUse("t1", "TodoWrite", { todos: [{ content: "a", status: "pending" }] }),
      toolUse("t2", "TodoWrite", { todos: [{ content: "a", status: "completed" }] }),
    ]);
    const inputs = calls(events).map((event) => (event.type === "tool_call" ? event.input : {}));
    expect(inputs[0]?.["todos"]).toMatch(/^[0-9a-f]{16}$/);
    expect(inputs[0]).not.toEqual(inputs[1]);
  });

  it("writes the working directory as . and the home directory as ~ in other strings", () => {
    const parser = createStreamParser("/home/dev/work/repo", "/home/dev");
    const events = [
      line({ type: "system", subtype: "init", cwd: "/private/home/dev/work/repo" }),
      toolUse("t1", "Bash", { command: "cd /home/dev/work/repo && cat /home/dev/.npmrc /private/home/dev/work/repo/a" }),
    ].flatMap((text) => parser.line(text));
    expect(calls(events)[0]).toMatchObject({ input: { command: "cd . && cat ~/.npmrc ./a" } });
    expect(parser.scrub("ENOENT: /home/dev/work/repo/x and /home/dev/y")).toBe("ENOENT: ./x and ~/y");
  });

  it("does not count a subagent's messages as the parent's turns or tool calls, only as a sign of life", () => {
    const sub = line({ type: "assistant", parent_tool_use_id: "toolu_task", message: { id: "s1", content: [{ type: "tool_use", id: "st1", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 7 } } });
    const subResult = line({ type: "user", parent_tool_use_id: "toolu_task", message: { content: [{ type: "tool_result", tool_use_id: "st1" }] } });
    const { events, state } = parse([sub, subResult, toolUse("t1", "Bash", { command: "ls" })]);
    expect(events.map((event) => event.type)).toEqual(["subagent", "subagent", "turn", "tool_call"]);
    expect(state.usage.input).toBe(7);
  });

  it("keeps the result's subtype", () => {
    expect(parse(fixture("execution-error")).state.result).toMatchObject({ isError: true, subtype: "error_during_execution" });
  });

  it("emits one turn per message and one tool call per tool-use id", () => {
    const text = (id: string) => line({ type: "assistant", message: { id, content: [{ type: "text", text: "x" }] } });
    const { events } = parse([text("m1"), toolUse("t1", "Bash", { command: "ls" }, "m1"), toolUse("t1", "Bash", { command: "ls" }, "m1"), text("m2")]);
    expect(events.map((event) => event.type)).toEqual(["turn", "text", "tool_call", "turn", "text"]);
  });

  it("ends a tool call once per result, and leaves a subagent's results and a prompt out", () => {
    const result = (id: string, parent: string | null = null) => line({ type: "user", parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
    const { events } = parse([
      toolUse("t1", "Bash", { command: "pnpm test" }, "m1"),
      result("t1"),
      result("t1"),
      result("s1", "t9"),
      line({ type: "user", message: { role: "user", content: "the prompt" } }),
      line({ type: "user", message: { content: [{ type: "tool_result" }, { type: "text", text: "x" }] } }),
    ]);
    expect(events.filter((event) => event.type === "tool_result")).toEqual([{ type: "tool_result", id: "t1", exitCode: 0, output: "ok" }]);
  });

  describe("how a tool call ended", () => {
    const toolResult = (id: string, content: unknown, isError?: boolean) =>
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError !== undefined && { is_error: isError }) }] } });
    const ended = (lines: readonly string[]) => parse(lines).events.filter((event) => event.type === "tool_result");

    it("gives a command's exit code and the first lines of its output, from the recorded stream", () => {
      const { events } = parse(fixture("success"));
      const results = events.filter((event) => event.type === "tool_result");
      // The Write result is no command: nothing but its id. The Bash result has the command's output.
      expect(results).toEqual([
        { type: "tool_result", id: "call_cv9c3hv0" },
        { type: "tool_result", id: "call_va0yxsz1", isError: false, exitCode: 0, output: "hello" },
      ]);
    });

    it("reads the exit code of a failed command from the words Claude Code puts first, and keeps the rest as output", () => {
      expect(ended([toolUse("t1", "Bash", { command: "pnpm lint" }, "m1"), toolResult("t1", "Exit code 2\nsrc/a.ts:4  'rows' is never reassigned", true)])).toEqual([
        { type: "tool_result", id: "t1", isError: true, exitCode: 2, output: "src/a.ts:4  'rows' is never reassigned" },
      ]);
    });

    it("gives no exit code for a failed command that reported none, because it never ran", () => {
      expect(ended([toolUse("t1", "Bash", { command: "rm -rf build" }, "m1"), toolResult("t1", "The user doesn't want to proceed with this tool use.", true)])).toEqual([
        { type: "tool_result", id: "t1", isError: true, output: "The user doesn't want to proceed with this tool use." },
      ]);
    });

    it("joins a list of text blocks, cuts a long output to its first lines and counts the rest", () => {
      const out = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
      const [result] = ended([toolUse("t1", "Bash", { command: "pnpm test" }, "m1"), toolResult("t1", [{ type: "text", text: out }])]);
      expect(result).toMatchObject({ exitCode: 0, more: 30 });
      expect(result?.type === "tool_result" && result.output?.split("\n")).toHaveLength(20);
    });

    it("hands over the end of a long output too, with its symbols kept and its control sequences and secrets removed, because a test summary is at the end", () => {
      const recorded = readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "node-test-output", "node-spec-tail25.txt"), "utf8");
      const raw = `${recorded}\u001b[31m✖ failing tests:\u001b[0m token=ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
      const [result] = ended([toolUse("t1", "Bash", { command: "node --test 2>&1 | tail -25" }, "m1"), toolResult("t1", raw)]);
      const tail = result?.type === "tool_result" ? (result.tail ?? "") : "";
      expect(result).toMatchObject({ exitCode: 0, more: 6 });
      expect(tail).toContain("ℹ duration_ms 138.433542\n\n✖ failing tests:\n");
      expect(tail).not.toContain("\u001b");
      expect(tail).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    });

    it("hands over no end when the first lines hold the whole output", () => {
      expect(ended([toolUse("t1", "Bash", { command: "ls | cat" }, "m1"), toolResult("t1", "a\nb")])[0]).not.toHaveProperty("tail");
    });

    it("removes terminal control sequences and hides the working directory and secrets", () => {
      const raw = "\u001b[31mred\u001b[0m \u001b]0;title\u0007ok /tmp/fixture/repo/src/a.ts token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\u0000";
      const [result] = ended([toolUse("t1", "Bash", { command: "echo" }, "m1"), toolResult("t1", raw)]);
      const output = result?.type === "tool_result" ? (result.output ?? "") : "";
      expect(output).toContain("red ok ./src/a.ts");
      for (const forbidden of ["\u001b", "\u0000", "ghp_"]) expect(output).not.toContain(forbidden);
    });

    it("says that a failed tool that is no command failed, and shows no output of a tool that did not fail", () => {
      expect(ended([toolUse("t1", "Read", { file_path: "a.ts" }, "m1"), toolResult("t1", "file content")])).toEqual([{ type: "tool_result", id: "t1" }]);
      expect(ended([toolUse("t2", "Read", { file_path: "b.ts" }, "m2"), toolResult("t2", "File does not exist.", true)])).toEqual([{ type: "tool_result", id: "t2", isError: true, output: "File does not exist." }]);
    });
  });

  it("skips lines that are not JSON, not objects, or not in the expected shape", () => {
    const { events, state } = parse([
      "",
      "warning: something",
      "{not json",
      "[1,2]",
      line({ type: "user", message: { content: [] } }),
      line({ type: "assistant", message: "not an object" }),
      line({ type: "rate_limit_event" }),
      line({ type: "something_new", x: 1 }),
    ]);
    expect(events).toEqual([]);
    expect(state).toEqual({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, limitRejected: false });
  });

  it("keeps the events, usage and session id of a run with text lines between its JSON lines", () => {
    // What `socat -V` and `bwrap --version` print on Linux.
    const banner = [
      "socat by Gerhard Rieger and contributors - see www.dest-unreach.org",
      "socat version 1.8.0.0 on 08 Apr 2024 00:00:00",
      "   running on Linux version #1 SMP, release 6.8.0, machine x86_64",
      "bubblewrap 0.9.0",
    ];
    const clean = parse(fixture("success"));
    const mixed = parse(fixture("success").flatMap((text) => [...banner, text]));
    expect(mixed.events).toEqual(clean.events);
    expect(mixed.state).toEqual(clean.state);
    expect(mixed.state.sessionId).toBe("d4bc8b9c-641c-40df-bc38-952463fb9366");
    expect(mixed.state.usage).toEqual({ input: 5440, output: 213, cacheRead: 10831, cacheWrite: 0 });
    expect(JSON.stringify(mixed.events)).not.toMatch(/socat|bubblewrap/);
  });

  it("keeps a line whose counts are odd, counting them as absent", () => {
    const { state } = parse([line({ type: "result", is_error: false, usage: { input_tokens: -3, output_tokens: 2.5, cache_read_input_tokens: 4 } })]);
    expect(state.usage).toEqual({ input: 0, output: 0, cacheRead: 4, cacheWrite: 0 });
  });
});

describe("Claude Code failure classification", () => {
  const classified = (name: string, stderr = "") => classifyFailure(parse(fixture(name)).state, stderr);
  const state = (patch: Partial<StreamState>): StreamState => ({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, limitRejected: false, ...patch });

  it("classifies the recorded and constructed samples", () => {
    expect(classified("logged-out")).toBe("auth");
    expect(classified("quota")).toBe("quota");
    expect(classified("rate-limited")).toBe("rate_limit");
    expect(classified("execution-error")).toBe("crash");
  });

  it("uses the assistant message's error value first", () => {
    for (const code of ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "cloud_credential_error"]) {
      expect(classifyFailure(state({ assistantError: { code, text: "" } }), "")).toBe("auth");
    }
    expect(classifyFailure(state({ assistantError: { code: "billing_error", text: "" } }), "")).toBe("quota");
    expect(classifyFailure(state({ assistantError: { code: "rate_limit", text: "" } }), "")).toBe("rate_limit");
    expect(classifyFailure(state({ assistantError: { code: "rate_limit", text: "" }, limitRejected: true }), "")).toBe("quota");
    expect(classifyFailure(state({ assistantError: { code: "server_error", text: "" } }), "")).toBe("crash");
  });

  it("falls back to the API status, then to the words of the result and stderr", () => {
    expect(classifyFailure(state({ result: { isError: true, text: "", apiErrorStatus: 401 } }), "")).toBe("auth");
    expect(classifyFailure(state({ result: { isError: true, text: "", apiErrorStatus: 429 } }), "")).toBe("rate_limit");
    expect(classifyFailure(state({ result: { isError: true, text: "Claude AI usage limit reached|1795000000" } }), "")).toBe("quota");
    expect(classifyFailure(state({}), "Invalid API key · Please run /login")).toBe("auth");
    expect(classifyFailure(state({}), "API Error: 429 rate_limit_error")).toBe("rate_limit");
    expect(classifyFailure(state({ result: { isError: true, text: "Context limit reached" } }), "")).toBe("crash");
    expect(classifyFailure(state({}), "Error: something broke")).toBe("crash");
  });
});

describe("Claude Code stream parser: stored hash format", () => {
  // Known vector: the first 16 hex characters of SHA-256 over the path's UTF-8 bytes. Stored inputs
  // are compared across versions, so the format must not change.
  it("writes an outside path as outside:<16 hex characters of its SHA-256>", () => {
    const parser = createStreamParser("/tmp/repo", "/home/nobody");
    const events = parser.line(line({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/Users/someone/.ssh/config" } }] } }));
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_call", input: { file_path: "outside:52ac51c7fcad9fbe" } }));
    expect(events.find((event) => event.type === "tool_call")).not.toHaveProperty("notUserData");
  });

  it("marks a call whose outside paths are all system, temp or the CLI's own files, and no other", () => {
    const parser = createStreamParser("/work/repo", "/Users/sam");
    const call = (id: string, input: Record<string, unknown>) => parser.line(line({ type: "assistant", message: { id: `m${id}`, content: [{ type: "tool_use", id, name: "Read", input }] } })).find((event) => event.type === "tool_call");
    expect(call("a", { file_path: "/tmp/x" })).toHaveProperty("notUserData", true);
    expect(call("b", { file_path: "/etc/hosts" })).toHaveProperty("notUserData", true);
    expect(call("c", { file_path: "/Users/sam/.claude/projects/-work-repo/s1/tool-results/out.txt" })).toHaveProperty("notUserData", true);
    expect(call("d", { file_path: "/Users/sam/notes/today.md" })).not.toHaveProperty("notUserData");
    expect(call("e", { file_path: "/work/repo/src/a.ts" })).not.toHaveProperty("notUserData");
    // A relative path that leaves the worktree is the folder of another worktree or of the person's notes: it counts.
    expect(call("f", { file_path: "../item2/secret.md" })).not.toHaveProperty("notUserData");
    expect(call("g", { pattern: "x", path: "../../notes" })).not.toHaveProperty("notUserData");
    // A path nothing classifies counts too; one that resolves into a system folder does not.
    expect(call("h", { file_path: "/data/shared/a.md" })).not.toHaveProperty("notUserData");
    expect(call("i", { file_path: "../../tmp/x" })).toHaveProperty("notUserData", true);
  });
});
