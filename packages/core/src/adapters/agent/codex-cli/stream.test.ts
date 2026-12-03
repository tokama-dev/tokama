import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentCallEventSchema, type AgentCallEvent } from "../../../kernel/schemas/index.js";
import { classifyFailure, createStreamParser, type StreamOptions } from "./stream.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "testing", "fixtures", `${name}.jsonl`), "utf8").split("\n").filter((line) => line !== "");

function parse(lines: readonly string[], options: Partial<StreamOptions> = {}) {
  const parser = createStreamParser({ cwd: "/work/repo", web: false, home: "/home/user", ...options });
  const events = lines.flatMap((line) => parser.line(line));
  return { events, state: parser.state(), parser };
}
const types = (events: readonly AgentCallEvent[]) => events.map((event) => event.type);

describe("createStreamParser: a read-only call", () => {
  const { events, state } = parse(fixture("read-only"));

  it("turns the items into turns, text, and tool calls with their results", () => {
    // The model answers again after each tool result: a new turn.
    expect(types(events)).toEqual(["turn", "text", "tool_call", "tool_result", "turn", "tool_call", "tool_result", "turn", "text"]);
    expect(events[2]).toEqual({ type: "tool_call", id: "item_1", name: "command", kind: "command", input: { command: "/bin/zsh -c 'cat a.txt'" } });
    expect(events[3]).toEqual({ type: "tool_result", id: "item_1", isError: false, exitCode: 0, output: "hello" });
    for (const event of events) expect(AgentCallEventSchema.safeParse(event).success).toBe(true);
  });

  it("reports the call's totals: cached input is not plain input", () => {
    expect(state.completed).toBe(true);
    expect(state.usage).toEqual({ input: 31935 - 15744, output: 238, cacheRead: 15744, cacheWrite: 0 });
    expect(state.violation).toBeUndefined();
  });
});

describe("createStreamParser: a piped command whose first part failed", () => {
  it("hands over exit code 0 and the error text of stderr in the output, which the log's failure rule reads", () => {
    const item = { id: "item_7", type: "command_execution", command: "/bin/zsh -c 'cat missing.txt | head -5'" };
    const { events } = parse([
      JSON.stringify({ type: "item.started", item: { ...item, aggregated_output: "", exit_code: null, status: "in_progress" } }),
      JSON.stringify({ type: "item.completed", item: { ...item, aggregated_output: "cat: missing.txt: No such file or directory\n", exit_code: 0, status: "completed" } }),
    ]);
    expect(events.at(-1)).toEqual({ type: "tool_result", id: "item_7", isError: false, exitCode: 0, output: "cat: missing.txt: No such file or directory" });
  });
});

describe("createStreamParser: an editing call", () => {
  const { events } = parse(fixture("edit"));

  it("records a file change as an edit with its path relative to the working directory", () => {
    const edit = events.find((event) => event.type === "tool_call" && event.kind === "edit");
    expect(edit).toEqual({ type: "tool_call", id: "item_1", name: "apply_patch", kind: "edit", input: { changes: "add:final-ww.txt" } });
  });

  it("scrubs the working directory and the home folder from a command", () => {
    const parser = createStreamParser({ cwd: "/work/repo", web: false, home: "/home/user" });
    const [, call] = parser.line(JSON.stringify({ type: "item.started", item: { id: "c", type: "command_execution", command: "cat /work/repo/a.txt /home/user/.npmrc" } }));
    expect(call).toMatchObject({ type: "tool_call", input: { command: "cat ./a.txt ~/.npmrc" } });
  });

  it("records a path outside the working directory as a hash, never as the path", () => {
    const parser = createStreamParser({ cwd: "/work/repo", web: false });
    const [, call] = parser.line(JSON.stringify({ type: "item.started", item: { id: "f", type: "file_change", changes: [{ path: "/etc/passwd", kind: "update" }, { path: "../x", kind: "add" }] } }));
    expect(call).toMatchObject({ kind: "edit", input: { changes: expect.stringMatching(/^update:outside:[0-9a-f]{16},add:outside:[0-9a-f]{16}$/) } });
    expect(JSON.stringify(call)).not.toContain("/etc/passwd");
  });
});

describe("createStreamParser: how a command ended", () => {
  const results = (lines: readonly string[]) => parse(lines).events.filter((event) => event.type === "tool_result");
  const completed = (item: Record<string, unknown>) => JSON.stringify({ type: "item.completed", item: { id: "item_9", type: "command_execution", command: "pnpm test", status: "completed", ...item } });

  it("gives the exit code and the first lines of the output of a recorded command", () => {
    expect(results(fixture("edit"))).toContainEqual({ type: "tool_result", id: "item_2", isError: false, exitCode: 0, output: expect.stringContaining("cwd rc=0\ntokama-tmp rc=0") });
  });

  it("hands over the end of a long output too, with its symbols kept and its control sequences and secrets removed, because a test summary is at the end", () => {
    const recorded = readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "node-test-output", "node-spec-tail25.txt"), "utf8");
    const raw = `${recorded}\u001b[31m✖ failing tests:\u001b[0m token=ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
    const [result] = results([completed({ command: "/bin/zsh -lc 'node --test 2>&1 | tail -25'", aggregated_output: raw, exit_code: 0 })]);
    const tail = result?.type === "tool_result" ? (result.tail ?? "") : "";
    expect(result).toMatchObject({ exitCode: 0, more: 6 });
    expect(tail).toContain("ℹ duration_ms 138.433542\n\n✖ failing tests:\n");
    expect(tail).not.toContain("\u001b");
    expect(tail).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(results([completed({ aggregated_output: "a\nb", exit_code: 0 })])[0]).not.toHaveProperty("tail");
  });

  it("marks a command with an exit code that is not 0 as failed", () => {
    expect(results([completed({ aggregated_output: "curl: (6) Could not resolve host: example.com\n", exit_code: 6, status: "failed" })])).toEqual([
      { type: "tool_result", id: "item_9", isError: true, exitCode: 6, output: "curl: (6) Could not resolve host: example.com" },
    ]);
  });

  it("cuts a long output to its first lines, counts the rest, and removes control sequences and secrets", () => {
    const out = `\u001b[32mok\u001b[0m\n${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\ntoken=ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
    const [result] = results([completed({ aggregated_output: out, exit_code: 0 })]);
    expect(result).toMatchObject({ exitCode: 0, more: 22 });
    const shown = result?.type === "tool_result" ? (result.output ?? "") : "";
    expect(shown.split("\n")).toHaveLength(20);
    expect(shown.startsWith("ok\nline 1")).toBe(true);
    expect(shown).not.toContain("\u001b");
  });

  it("gives nothing for an item that is no command", () => {
    expect(results(fixture("edit")).filter((event) => event.id === "item_1")).toEqual([{ type: "tool_result", id: "item_1" }]);
  });
});

describe("createStreamParser: sub-agents", () => {
  it("counts each sub-agent call as a tool call, so the loop guards see it", () => {
    const { events, state } = parse(fixture("subagent"));
    const calls = events.filter((event) => event.type === "tool_call");
    expect(calls).toEqual([
      { type: "tool_call", id: "item_1", name: "collab:wait", kind: "other", input: { wait: 1 } },
      { type: "tool_call", id: "item_2", name: "collab:wait", kind: "other", input: { wait: 2 } },
    ]);
    // A sub-agent's tokens are in the parent's totals.
    expect(state.usage.input + state.usage.cacheRead).toBe(115045);
  });
});

describe("createStreamParser: sub-agent tasks", () => {
  const spawn = (id: string, prompt: string | null) => JSON.stringify({ type: "item.started", item: { id, type: "collab_tool_call", tool: "spawn_agent", prompt, status: "in_progress" } });
  const inputOf = (line: string) => {
    const call = createStreamParser({ cwd: "/w", web: false }).line(line).find((event) => event.type === "tool_call");
    return call?.type === "tool_call" ? call.input : undefined;
  };

  it("tells sub-agents with different tasks apart, and the same task as one call, without keeping the task text", () => {
    const a = inputOf(spawn("1", "Review the parser"));
    expect(a).toEqual({ task: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(inputOf(spawn("2", "Review the parser"))).toEqual(a);
    expect(inputOf(spawn("3", "Write the docs"))).not.toEqual(a);
    expect(JSON.stringify(a)).not.toContain("parser");
  });

  it("has no task for a call that carries none (a spawn without a prompt)", () => {
    expect(inputOf(spawn("4", null))).toEqual({});
  });

  // The inputs of the tool calls that a sequence of lines gives, from one parser.
  const inputsOf = (lines: readonly string[]) => {
    const parser = createStreamParser({ cwd: "/w", web: false });
    return lines.flatMap((line) => parser.line(line)).flatMap((event) => (event.type === "tool_call" ? [event.input] : []));
  };
  const collab = (type: "item.started" | "item.completed", id: string, tool: string, threads: string[]) =>
    JSON.stringify({ type, item: { id, type: "collab_tool_call", tool, receiver_thread_ids: threads, prompt: null, status: type === "item.started" ? "in_progress" : "completed" } });

  it("gives each wait its own input, with or without sub-agents named", () => {
    const eight = inputsOf(Array.from({ length: 8 }, (_, i) => collab("item.started", `w${i}`, "wait", [])));
    expect(eight).toEqual(Array.from({ length: 8 }, (_, i) => ({ wait: i + 1 })));
    const same = inputsOf([collab("item.started", "a", "wait", ["thread-a"]), collab("item.started", "b", "wait", ["thread-a"])]);
    expect(same).toEqual([{ wait: 1 }, { wait: 2 }]);
    expect(JSON.stringify(same)).not.toContain("thread-");
  });

  it("counts the started line and the completed line of one wait once", () => {
    const inputs = inputsOf([collab("item.started", "a", "wait", []), collab("item.completed", "a", "wait", []), collab("item.started", "b", "wait", []), collab("item.completed", "b", "wait", [])]);
    expect(inputs).toEqual([{ wait: 1 }, { wait: 2 }]);
  });

  it("tells a close apart by the sub-agent it closes, whatever the order, without keeping its id", () => {
    const [a, again, other] = inputsOf([collab("item.started", "c1", "close_agent", ["thread-a", "thread-b"]), collab("item.started", "c2", "close_agent", ["thread-b", "thread-a"]), collab("item.started", "c3", "close_agent", ["thread-c"])]);
    expect(a).toEqual({ agent: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(again).toEqual(a);
    expect(other).not.toEqual(a);
    expect(JSON.stringify(a)).not.toContain("thread-");
  });

  it("gives six closes of six sub-agents six different inputs", () => {
    const inputs = inputsOf(Array.from({ length: 6 }, (_, i) => collab("item.started", `c${i}`, "close_agent", [`thread-${i}`])));
    expect(new Set(inputs.map((input) => JSON.stringify(input))).size).toBe(6);
  });
});

describe("createStreamParser: failures", () => {
  it("keeps retried errors apart from the failure that ends the turn", () => {
    const { events, state } = parse(fixture("auth-failed"));
    expect(events).toEqual([]);
    expect(state.completed).toBe(false);
    expect(state.fatal).toBeUndefined();
    expect(state.failure).toContain("401 Unauthorized");
    expect(state.lastError).toContain("401");
  });

  it("treats an error before the turn started as fatal, whether event or item", () => {
    expect(parse(fixture("error-before-turn")).state.fatal).toContain("unknown configuration field");
    expect(parse([JSON.stringify({ type: "thread.started", thread_id: "t" }), JSON.stringify({ type: "error", message: "bad setting" })]).state.fatal).toBe("bad setting");
    // The warning Codex prints on Linux for a `**` pattern is an item before the turn, and the turn goes on after it:
    // the call is still failed, which is why the profile caps the scan depth (a check on Linux proves no such warning comes).
    const warned = parse(fixture("warning-before-turn"));
    expect(warned.state.fatal).toContain("unbounded `**`");
    expect(warned.state.completed).toBe(true);
    // The same error after the turn started is only the last error.
    const after = parse([JSON.stringify({ type: "turn.started" }), JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }), JSON.stringify({ type: "item.completed", item: { id: "w", type: "error", message: "Falling back to HTTPS" } })]);
    expect(after.state.fatal).toBeUndefined();
    expect(after.state.lastError).toBe("Falling back to HTTPS");
  });

  it("records the model a call was rerouted to, and is not failed or told apart as an error by it", () => {
    const { state } = parse(fixture("reroute"));
    expect(state.reroutedTo).toBe("gpt-5-mini");
    expect(state.completed).toBe(true);
    expect(state.fatal).toBeUndefined();
    expect(state.lastError).toBeUndefined();
    // The reason in parentheses is optional, a reroute can come before the turn started, and the last one wins.
    const again = parse([
      JSON.stringify({ type: "item.completed", item: { id: "a", type: "error", message: "model rerouted: a -> b" } }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "b", type: "error", message: "model rerouted: b -> c" } }),
    ]).state;
    expect(again.reroutedTo).toBe("c");
    expect(again.fatal).toBeUndefined();
  });

  it("does not take an item that only mentions a model for a reroute", () => {
    const lines = [
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "a", type: "error", message: "The model gpt-5.5 is busy, retrying" } }),
      JSON.stringify({ type: "item.completed", item: { id: "b", type: "error", message: "model rerouted: only-one-name" } }),
      JSON.stringify({ type: "item.completed", item: { id: "c", type: "agent_message", text: "model rerouted: a -> b" } }),
      JSON.stringify({ type: "item.completed", item: { id: "d", type: "error", message: "see: model rerouted: a -> b for details" } }),
    ];
    const { state } = parse(lines);
    expect(state.reroutedTo).toBeUndefined();
    expect(state.lastError).toBe("see: model rerouted: a -> b for details");
  });

  it("flags a web search in a step that has web search off, and allows it in one that has it on", () => {
    expect(parse(fixture("web-search")).state.violation).toMatch(/web search turned off/);
    const allowed = parse(fixture("web-search"), { web: true });
    expect(allowed.state.violation).toBeUndefined();
    expect(allowed.events).toContainEqual({ type: "tool_call", id: "item_0", name: "web_search", kind: "other", input: { query: "latest release notes" } });
  });
});

describe("createStreamParser: robustness", () => {
  it("skips lines that are not events, and events of a type it does not know", () => {
    const { events, state } = parse(["", "warning: not json", "[1,2]", "{", JSON.stringify({ type: "something.new", x: 1 }), JSON.stringify({ type: "item.completed", item: { id: "i", type: "future_item" } }), JSON.stringify({ type: "item.completed", item: { type: "agent_message" } })]);
    expect(events).toEqual([]);
    expect(state.turnStarted).toBe(false);
  });

  it("reads a tool call that only has its completed line, once", () => {
    const line = JSON.stringify({ type: "item.completed", item: { id: "c", type: "command_execution", command: "ls" } });
    const parser = createStreamParser({ cwd: "/w", web: false });
    expect(types([...parser.line(line), ...parser.line(line)])).toEqual(["turn", "tool_call", "tool_result"]);
  });

  it("scrubs paths from the text it is asked to scrub", () => {
    expect(parse([]).parser.scrub("failed in /work/repo/src for /home/user/x")).toBe("failed in ./src for ~/x");
  });

  it("counts a missing or odd usage as zero", () => {
    const { state } = parse([JSON.stringify({ type: "turn.completed", usage: { input_tokens: "many", cached_input_tokens: 9, output_tokens: -1 } })]);
    expect(state.usage).toEqual({ input: 0, output: 0, cacheRead: 9, cacheWrite: 0 });
  });
});

describe("classifyFailure", () => {
  it("reads the usual causes from the CLI's words", () => {
    expect(classifyFailure("unexpected status 401 Unauthorized: Missing bearer")).toBe("auth");
    expect(classifyFailure("Your access token could not be refreshed. Please log in again.")).toBe("auth");
    expect(classifyFailure("You've hit your usage limit. Try again in 3 hours.")).toBe("quota");
    expect(classifyFailure("unexpected status 429 Too Many Requests")).toBe("rate_limit");
    expect(classifyFailure("model is at capacity")).toBe("rate_limit");
    expect(classifyFailure("something broke")).toBe("crash");
  });
});
