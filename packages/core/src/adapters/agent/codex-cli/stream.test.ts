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
    expect(events[3]).toEqual({ type: "tool_result", id: "item_1" });
    for (const event of events) expect(AgentCallEventSchema.safeParse(event).success).toBe(true);
  });

  it("reports the call's totals: cached input is not plain input", () => {
    expect(state.completed).toBe(true);
    expect(state.usage).toEqual({ input: 31935 - 15744, output: 238, cacheRead: 15744, cacheWrite: 0 });
    expect(state.violation).toBeUndefined();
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

describe("createStreamParser: sub-agents", () => {
  it("counts each sub-agent call as a tool call, so the loop guards see it", () => {
    const { events, state } = parse(fixture("subagent"));
    const calls = events.filter((event) => event.type === "tool_call");
    expect(calls).toEqual([
      { type: "tool_call", id: "item_1", name: "collab:wait", kind: "other", input: {} },
      { type: "tool_call", id: "item_2", name: "collab:wait", kind: "other", input: {} },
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

  it("has no task for a call that carries none (a wait)", () => {
    expect(inputOf(spawn("4", null))).toEqual({});
  });

  const wait = (id: string, threads: string[]) => JSON.stringify({ type: "item.started", item: { id, type: "collab_tool_call", tool: "wait", receiver_thread_ids: threads, prompt: null, status: "in_progress" } });

  it("tells waits for different sub-agents apart, whatever the order, without keeping the thread ids", () => {
    const a = inputOf(wait("w1", ["thread-a", "thread-b"]));
    expect(a).toEqual({ threads: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(inputOf(wait("w2", ["thread-b", "thread-a"]))).toEqual(a);
    expect(inputOf(wait("w3", ["thread-c"]))).not.toEqual(a);
    expect(JSON.stringify(a)).not.toContain("thread-");
  });

  it("gives six waits for six different sub-agents six different repeat keys", () => {
    const keys = Array.from({ length: 6 }, (_, i) => JSON.stringify(inputOf(wait(`w${i}`, [`thread-${i}`]))));
    expect(new Set(keys).size).toBe(6);
  });

  it("keeps a wait with no sub-agents as one key", () => {
    expect(inputOf(wait("w8", []))).toEqual({});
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
