// Ports: the interfaces adapters implement. Agent runtime and
// model host are separate ports, so a local model can run under any runtime.
//
// Rules every adapter follows, checked by the contract suites in `testing/`:
// - Expected failures (host down, CLI failed, aborted) are values, never thrown.
// - Every call takes an AbortSignal and returns promptly once it fires.
// - Everything returned is plain JSON data.
import type { ProcessRunner } from "../process/index.js";
import type { Result } from "../result/index.js";
import type { Secret } from "../secrets/index.js";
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

/**
 * One connection handed to one agent call: the server definition with its secret values, and the
 * tools the call may use. The adapter writes it into the call's own config only (a file of mode
 * 0600 that goes when the call ends, or the call's `-c` override and environment), never into a
 * file of the person's own CLI setup.
 */
export interface ConnectionHandOver {
  /** The name the CLI sees as the server's name. */
  readonly id: string;
  readonly server: ConnectorTarget;
  /** The only tools of the server the call may use; never empty (a connection with no allowed tool is not handed over). */
  readonly tools: readonly string[];
  /**
   * Tools of the server's stored listing that the call may not use (the ones not ticked, and the ones the step
   * leaves out). A CLI that merges allow rules from the person's settings gets a deny rule for each, which wins.
   * Tools the listing does not know are not named: they stay unlisted.
   */
  readonly denied?: readonly string[];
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
  /**
   * The connections this call gets, only those and only their allowed tools. A call with connections
   * needs an agent with a shell and the MCP switch on (`mcpOn`); a runtime refuses it otherwise.
   * A server of the person's own with the same name is left out of the call.
   */
  readonly connections?: readonly ConnectionHandOver[];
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

/**
 * The system a connector reaches, with its secrets as `Secret` values. `secrets` is by name: the
 * environment variable (stdio) or the header (http) each value belongs to.
 */
export type ConnectorTarget =
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      /** Plain environment values, added to the allowlisted environment. */
      readonly env: Readonly<Record<string, string>>;
      readonly secrets: Readonly<Record<string, Secret>>;
    }
  | { readonly transport: "http"; readonly url: string; readonly secrets: Readonly<Record<string, Secret>> };

/** One tool of a connected system, as the system lists it. Text from the system: shown as text only. */
export interface ToolInfo {
  readonly name: string;
  /** Plain text cut to 300 characters; empty when the system gave none. */
  readonly description: string;
  /** The system's own annotation says the tool only reads. Its claim, not a fact. */
  readonly readHint?: true;
}

/** Why a connector call failed, for the one plain sentence a person reads. */
export type ConnectorReason =
  | "not_found"
  | "exited"
  | "timed_out"
  | "refused_sign_in"
  | "needs_browser_sign_in"
  | "not_mcp"
  | "too_large"
  | "unreachable"
  | "aborted"
  | "failed";

/** A call that failed. `message` is one plain sentence with no secret value in it; text of the system's own is cut and cleaned. */
export interface ConnectorError extends PortError {
  readonly reason: ConnectorReason;
}

/** What a tool call answered: its text (cut to 1 MiB) and whether the system calls it an error. */
export interface ToolOutput {
  readonly text: string;
  readonly isError: boolean;
}

/**
 * Gives agents tools on an outside system, here an MCP server. One connector is one configured
 * system; each call reaches it and leaves it as it found it (a started server is ended with its
 * whole process group). Expected failures are values.
 */
export interface Connector {
  /** Starts the system, asks for its tools and ends it. */
  listTools(signal: AbortSignal): Promise<Result<readonly ToolInfo[], ConnectorError>>;
  /** Starts the system, calls one tool with `args` and ends it. */
  callTool(name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<Result<ToolOutput, ConnectorError>>;
}

/** An adapter that makes connectors. A build may have none (the adapter was removed); `collectConnectorAdapter` then finds nothing. */
export interface ConnectorAdapter {
  readonly kind: "connector";
  createConnector(target: ConnectorTarget, options: { runner: ProcessRunner; baseEnv?: Readonly<Record<string, string>> }): Connector;
}

const isConnectorAdapter = (value: unknown): value is ConnectorAdapter => typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "connector";

/** The connector adapter among `values` (the exports of `composition.ts`), or undefined. Two of them is a wiring mistake: it throws. */
export function collectConnectorAdapter(values: readonly unknown[]): ConnectorAdapter | undefined {
  const found = values.filter(isConnectorAdapter);
  if (found.length > 1) throw new Error("Two connector adapters are wired.");
  return found[0];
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
