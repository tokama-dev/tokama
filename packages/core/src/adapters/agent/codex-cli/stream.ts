// Parses the JSON lines of `codex exec --json` into agent call events, and keeps what the end
// event needs: the usage, how the turn ended, and the signals that make a call fail.
// The stream is outside input: every line is validated, and a line that does not fit is skipped.
//
// The stream is not a full audit of what ran: a command that only hits a sandbox denial can leave
// no item, and the commands of a sub-agent show as nothing but `collab_tool_call` items of their
// parent. The sandbox, not this stream, is what holds the limits.
import { homedir } from "node:os";
import { isAbsolute, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { sha256Hex } from "../../../kernel/hash/index.js";
import { parseJsonLine } from "../../../kernel/json-line/index.js";
import { type AgentCallErrorKind, type AgentCallEvent, MAX_SERVER_NAME, outputHead, outputTail,type TokenUsage } from "../../../kernel/schemas/index.js";
import { scrubPaths, scrubTokens, scrubValues } from "../../../kernel/text/index.js";

// A count the CLI reports. A missing or odd value counts as absent rather than dropping the line.
const count = z.int().nonnegative().optional().catch(undefined);
const text = z.string().optional().catch(undefined);

const Usage = z.looseObject({
  input_tokens: count,
  cached_input_tokens: count,
  cache_write_input_tokens: count,
  output_tokens: count,
});

const Item = z.looseObject({
  id: z.string().min(1),
  type: z.string(),
  text,
  command: text,
  message: text,
  tool: text,
  /** A command's exit code, when it ended; null while it runs. */
  exit_code: z.int().nullable().optional().catch(undefined),
  /** What a command wrote to stdout and stderr, whole when it ended. */
  aggregated_output: text,
  server: text,
  query: text,
  /** What a sub-agent call asks of the sub-agent. */
  prompt: z.string().nullable().optional().catch(undefined),
  /** The sub-agents a call is about; only a close is told apart by them. */
  receiver_thread_ids: z.array(z.string()).optional().catch(undefined),
  changes: z.array(z.looseObject({ path: z.string(), kind: text })).optional().catch(undefined),
});

const Line = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("thread.started") }),
  z.looseObject({ type: z.literal("turn.started") }),
  z.looseObject({ type: z.literal("turn.completed"), usage: Usage.optional().catch(undefined) }),
  z.looseObject({ type: z.literal("turn.failed"), error: z.looseObject({ message: text }).optional().catch(undefined) }),
  z.looseObject({ type: z.literal("error"), message: text }),
  z.looseObject({ type: z.literal("item.started"), item: Item }),
  z.looseObject({ type: z.literal("item.updated"), item: Item }),
  z.looseObject({ type: z.literal("item.completed"), item: Item }),
]);

type ItemLine = z.output<typeof Item>;
type ToolInput = Record<string, string | number | boolean>;
const hash = (value: string) => sha256Hex(value, 16);
/** The whole message of the item Codex emits when it moves a call to another model, with the reason it may add in parentheses; group 2 is the model it moved to. */
const REROUTE = /^\s*model rerouted: (\S+) -> (\S+)(?: \([^()]*\))?\s*$/i;
const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export interface StreamOptions {
  /** The call's working directory: paths in tool calls are recorded relative to it. */
  readonly cwd: string;
  /** Whether the step may search the web. A search in a step that may not is a violation. */
  readonly web: boolean;
  readonly home?: string;
  /** The MCP servers the call was given: a tool call names only those. Default: none. */
  readonly servers?: ReadonlySet<string>;
  /** Values (each form, as `withJsonForms` gives them) that no text of the parser may hold: the call's MCP server definitions. */
  readonly secrets?: ReadonlySet<string>;
}

/** What the stream said about the call so far. */
export interface StreamState {
  /** `turn.started` came. */
  readonly turnStarted: boolean;
  /** `turn.completed` came. */
  readonly completed: boolean;
  /** `turn.failed` came, with the CLI's words. */
  readonly failure?: string;
  /** An error, as event or item, before the turn started: the call may not have run as configured. */
  readonly fatal?: string;
  /** The last error the CLI reported while the turn ran; it is often retried, so it fails nothing alone. */
  readonly lastError?: string;
  /** What the call did that its step does not allow. The call must stop. */
  readonly violation?: string;
  /** The model Codex moved the call to, from the last `model rerouted: X -> Y` item; the call's tokens are Y's. */
  readonly reroutedTo?: string;
  readonly usage: TokenUsage;
}

export interface StreamParser {
  /** The events in one stdout line. Never throws. */
  line(line: string): AgentCallEvent[];
  state(): StreamState;
  /** `text` with the working directory written as `.` and the home directory as `~`. */
  scrub(text: string): string;
}

export function createStreamParser(options: StreamOptions): StreamParser {
  const { cwd } = options;
  const home = options.home ?? homedir();
  let turnStarted = false;
  let completed = false;
  let failure: string | undefined;
  let fatal: string | undefined;
  let lastError: string | undefined;
  let violation: string | undefined;
  let reroutedTo: string | undefined;
  let usage = NO_TOKENS;
  // The model starts a new turn at its first output, and again at its first output after a tool result.
  let needTurn = true;
  const started = new Set<string>();
  const ended = new Set<string>();
  let waits = 0;

  const inside = (rel: string) => rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const relativePath = (path: string): string | undefined => {
    if (!isAbsolute(path)) {
      const rel = normalize(path);
      return inside(rel) ? rel : undefined;
    }
    const rel = relative(cwd, path);
    return rel === "" ? "." : inside(rel) ? rel : undefined;
  };
  // Longest first, so the cwd is replaced before the home folder that may hold it.
  // The call's secret values (each form) go from every text this parser gives back, before any later cut.
  const scrub = (value: string): string => scrubValues(scrubPaths(value, { roots: [[cwd, "."], [home, "~"]] }), options.secrets ?? []);

  const turn = (): AgentCallEvent[] => {
    if (!needTurn) return [];
    needTurn = false;
    return [{ type: "turn" }];
  };

  /** The name, kind and identity of the tool call an item stands for; undefined for an item that is no tool call. */
  const toolCall = (item: ItemLine): { name: string; kind: "edit" | "command" | "other"; input: ToolInput; server?: string } | undefined => {
    switch (item.type) {
      case "command_execution":
        return { name: "command", kind: "command", input: { command: scrub(item.command ?? "") } };
      case "file_change": {
        const changes = (item.changes ?? []).map((change) => `${change.kind ?? "change"}:${relativePath(change.path) ?? `outside:${hash(change.path)}`}`);
        return { name: "apply_patch", kind: "edit", input: { changes: changes.join(",") } };
      }
      case "mcp_tool_call":
        return { name: `mcp:${item.server ?? ""}.${item.tool ?? ""}`, kind: "other", input: {}, ...(item.server !== undefined && item.server.length <= MAX_SERVER_NAME && options.servers?.has(item.server) === true && { server: item.server }) };
      case "web_search":
        return { name: "web_search", kind: "other", input: { query: scrub(item.query ?? "") } };
      // A sub-agent call. Codex cannot turn sub-agents off, so the loop guards count these calls.
      case "collab_tool_call": {
        // The task is part of what makes two calls the same: sub-agents with different tasks are not a loop.
        // A wait is time that passes, so no wait repeats another: itemEvents numbers them, and the turn
        // cap and the timeout stop a wait loop. A resume arrives as a wait too, and a wait of the newer
        // multi-agent version names no sub-agent. A close is told apart by the sub-agent it closes.
        const input: ToolInput = {};
        if (typeof item.prompt === "string" && item.prompt !== "") input.task = hash(item.prompt);
        if (item.tool === "close_agent" && item.receiver_thread_ids?.length) input.agent = hash([...item.receiver_thread_ids].sort().join(","));
        return { name: `collab:${item.tool ?? ""}`, kind: "other", input };
      }
      default:
        return undefined;
    }
  };

  /** How a command ended: its exit code and the first lines of its output. Other items carry neither. */
  const resultDetail = (item: ItemLine): Omit<Extract<AgentCallEvent, { type: "tool_result" }>, "type" | "id"> => {
    if (item.type !== "command_execution") return {};
    const raw = item.aggregated_output ?? "";
    const clean = (value: string) => scrubTokens(scrub(value));
    const { output, more } = outputHead(raw, clean);
    return {
      ...(more > 0 && { tail: outputTail(raw, clean) }),
      ...(item.exit_code !== undefined && { exitCode: item.exit_code, isError: item.exit_code !== 0 }),
      ...(output !== "" && { output }),
      ...(more > 0 && { more }),
    };
  };

  const itemEvents = (item: ItemLine, done: boolean): AgentCallEvent[] => {
    if (item.type === "agent_message") return done && item.text ? [...turn(), { type: "text", text: item.text }] : [];
    if (item.type === "error") {
      // A reroute is news, not a failure: it must neither fail the call nor stand as its last error.
      const target = REROUTE.exec(item.message ?? "")?.[2];
      if (target !== undefined) {
        reroutedTo = target;
        return [];
      }
      // An error item before the turn started is as fatal as an `error` event, though Codex goes on with
      // the turn after it: a setting it did not apply (a path it does not know) would otherwise drop a
      // guard without a word. The warning Codex prints on Linux for a `**` pattern is why the profile
      // sets `glob_scan_max_depth`. After the turn started, an item is only the last error.
      const said = item.message ?? "Codex CLI reported an error";
      if (!turnStarted) fatal ??= said;
      else lastError = said;
      return [];
    }
    const call = toolCall(item);
    if (call === undefined) return [];
    if (item.type === "web_search" && !options.web) violation ??= "Codex CLI searched the web in a step that has web search turned off.";
    const events: AgentCallEvent[] = [];
    if (!started.has(item.id)) {
      started.add(item.id);
      const input = item.type === "collab_tool_call" && item.tool === "wait" ? { ...call.input, wait: ++waits } : call.input;
      events.push(...turn(), { type: "tool_call", id: item.id, name: call.name, kind: call.kind, input, ...(call.server !== undefined && { server: call.server }) });
    }
    if (done && !ended.has(item.id)) {
      ended.add(item.id);
      needTurn = true;
      events.push({ type: "tool_result", id: item.id, ...resultDetail(item) });
    }
    return events;
  };

  const parseLine = (value: string): AgentCallEvent[] => {
    if (!value.startsWith("{")) return [];
    const json = parseJsonLine(value);
    if (!json.ok) return [];
    const parsed = Line.safeParse(json.value);
    if (!parsed.success) return [];
    const line = parsed.data;
    switch (line.type) {
      case "turn.started":
        turnStarted = true;
        return [];
      case "turn.completed":
        completed = true;
        if (line.usage !== undefined) usage = fromUsage(line.usage);
        return [];
      case "turn.failed":
        failure = line.error?.message ?? "Codex CLI reported that the turn failed";
        return [];
      case "error": {
        const said = line.message ?? "Codex CLI reported an error";
        if (!turnStarted) fatal ??= said;
        else lastError = said;
        return [];
      }
      case "item.started":
        return itemEvents(line.item, false);
      case "item.updated":
        return [];
      case "item.completed":
        return itemEvents(line.item, true);
      case "thread.started":
        return [];
    }
  };

  return {
    line(value) {
      try {
        return parseLine(value.trim());
      } catch {
        return [];
      }
    },
    scrub,
    state: () => ({
      turnStarted,
      completed,
      ...(failure !== undefined && { failure }),
      ...(fatal !== undefined && { fatal }),
      ...(lastError !== undefined && { lastError }),
      ...(violation !== undefined && { violation }),
      ...(reroutedTo !== undefined && { reroutedTo }),
      usage,
    }),
  };
}

/**
 * The call's totals: `turn.completed` reports the whole call, sub-agents included. Cached input
 * is part of `input_tokens`, so it comes out of the plain input.
 */
function fromUsage(usage: z.output<typeof Usage>): TokenUsage {
  const cached = usage.cached_input_tokens ?? 0;
  return {
    input: Math.max(0, (usage.input_tokens ?? 0) - cached),
    output: usage.output_tokens ?? 0,
    cacheRead: cached,
    cacheWrite: usage.cache_write_input_tokens ?? 0,
  };
}

/** Why a call failed when it did not time out: the CLI's words, read for the usual causes. */
export function classifyFailure(message: string): AgentCallErrorKind {
  if (/\b40[13]\b|unauthorized|not logged in|log in again|sign in again|invalid (?:api key|token)|authentication/i.test(message)) return "auth";
  if (/usage limit|hit your .*limit|insufficient_quota|exceeded your current quota|out of credits|billing/i.test(message)) return "quota";
  if (/\b429\b|\b503\b|\b529\b|rate[ _-]?limit|too many requests|overloaded|at capacity/i.test(message)) return "rate_limit";
  return "crash";
}
