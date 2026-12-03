// Ports: the interfaces adapters implement. Agent runtime and
// model host are separate ports, so a local model can run under any runtime.
//
// Rules every adapter follows, checked by the contract suites in `testing/`:
// - Expected failures (host down, CLI failed, aborted) are values, never thrown.
// - Every call takes an AbortSignal and returns promptly once it fires.
// - Everything returned is plain JSON data.
import type { Result } from "../result/index.js";
import type { AgentCallEvent, RepoServerReason } from "../schemas/index.js";

export * from "./ai-cli.js";

export interface PortError {
  /** `aborted`: the signal fired. `unavailable`: the backend cannot be reached. `failed`: anything else. */
  readonly code: "aborted" | "unavailable" | "failed";
  readonly message: string;
}

/**
 * What an agent may do in one call. Each runtime maps this onto its CLI's own permission flags.
 * Reading files in the working directory is always allowed.
 */
export interface ToolLimits {
  /** Edit files, only inside the call's working directory. */
  readonly edit: boolean;
  /**
   * Run shell commands with the person's own access, as the CLI itself does. Git commits, pushes
   * and pull requests stay with Tokama where the CLI can refuse them. A step that may not edit
   * still has a shell: what it writes is discarded.
   */
  readonly shell: boolean;
  /** Web search and fetch. */
  readonly web: boolean;
  /**
   * The person's chosen MCP servers (their AI CLI's own and the repo's). This is the saved choice:
   * it only counts for a call with a shell (`mcpOn`). Absent: no servers, so a plain call or a limit
   * written without it never reaches one.
   */
  readonly mcp?: boolean;
}

/** Read only: no edits, no shell, no web. */
export const READ_ONLY: ToolLimits = { edit: false, shell: false, web: false };

/** Whether a call with these limits may call MCP servers: the switch is on and the call has a shell. */
export const mcpOn = (limits: ToolLimits): boolean => limits.shell && limits.mcp === true;

/**
 * What the person chose for the MCP servers a repo's own files define (the repo's `.mcp.json`, its
 * `.codex/config.toml`). `approved` maps a server's name to the fingerprint of the definition it had when the
 * person started the repo's servers: a server that is new or changed since then is not in it and does not start.
 */
export interface RepoMcpChoice {
  readonly start: boolean;
  readonly approved: Readonly<Record<string, string>>;
}

/**
 * Why a repo's own server does not start, or undefined when it does: the repo's servers are on and the server has the
 * definition the person approved. `fingerprint` is undefined for a definition that cannot be fingerprinted: that comes
 * first, as no switch can start it.
 */
export function repoServerLeftOut(choice: RepoMcpChoice | undefined, name: string, fingerprint: string | undefined): RepoServerReason | undefined {
  if (fingerprint === undefined) return "unchecked";
  if (choice?.start !== true) return "off";
  if (!Object.hasOwn(choice.approved, name)) return "not_approved";
  return choice.approved[name] === fingerprint ? undefined : "changed";
}

export interface AgentCallRequest {
  readonly model: string;
  readonly prompt: string;
  /** Working directory of the call: the task's worktree, or a scratch folder for investigations. */
  readonly cwd: string;
  /** The agent's role instructions, added to the CLI's own system prompt. */
  readonly role?: string;
  /** Default: READ_ONLY. */
  readonly limits?: ToolLimits;
  /**
   * The repo's main checkout, absolute: the folder under which the person's own per-project CLI
   * settings are kept (the worktree has another path). Used to find the MCP servers the person set
   * up for this repo; absent: only the ones for every repo and the repo's own file.
   */
  readonly repoPath?: string;
  /** The person's choice for the MCP servers the repo's own files define. Absent: none of them starts. */
  readonly repoMcp?: RepoMcpChoice;
  /** The call is stopped and fails once it runs this long. */
  readonly timeoutMs?: number;
  /**
   * The call loads none of the person's own customizations (instruction files such as CLAUDE.md,
   * hooks, skills, plugins), so its answer depends on the prompt alone. For calls that must
   * answer in one fixed shape.
   */
  readonly plain?: boolean;
  /** Continue the session of an earlier call (its `sessionId`) instead of starting one; the prompt is then the next message of that session. Only a runtime with `resumes` takes it. */
  readonly resume?: { readonly sessionId: string };
}

/** Drives one AI CLI (Claude Code, Codex CLI, ...) headless. */
export interface AgentRuntime {
  /** The CLI can continue an earlier session by its id (`AgentCallRequest.resume`). Absent: it cannot. */
  readonly resumes?: boolean;
  /** The CLI cannot take the shell away: a step with the shell off still runs commands. Absent: it can. */
  readonly shellAlwaysOn?: boolean;
  /**
   * Starts one agent call. The stream never throws and always ends with exactly one `end` event:
   * `completed`, `failed` (with `error`), or `aborted` once `signal` fires.
   */
  launch(request: AgentCallRequest, signal: AbortSignal): AsyncIterable<AgentCallEvent>;
}

export interface ModelInfo {
  /** The name the runtime passes as its model argument, e.g. `qwen3-coder:30b`. */
  readonly name: string;
}

/** Serves local models (Ollama, ...). */
export interface ModelHost {
  /** The models the host can serve now. */
  listModels(signal: AbortSignal): Promise<Result<readonly ModelInfo[], PortError>>;
}

export interface ToolInfo {
  readonly name: string;
  readonly description: string;
}

/** Gives agents tools on an outside system (an MCP server, built-in Postgres, ...). */
export interface Connector {
  listTools(signal: AbortSignal): Promise<Result<readonly ToolInfo[], PortError>>;
  /** `ok` when the system is reachable with the configured credentials and scope. */
  health(signal: AbortSignal): Promise<Result<void, PortError>>;
}

/** One reading of machine load. A sampler fills the metrics its platform can measure. */
export interface MachineSample {
  /** Milliseconds since the Unix epoch, from the kernel clock. */
  readonly at: number;
  readonly cpuPercent?: number;
  readonly gpuPercent?: number;
  readonly memoryUsedBytes?: number;
  readonly powerWatts?: number;
  readonly temperatureC?: number;
}

/** Measures machine load (macmon on macOS, a fallback elsewhere). */
export interface Sampler {
  sample(signal: AbortSignal): Promise<Result<MachineSample, PortError>>;
}
