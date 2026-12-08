import { READ_ONLY, type AgentCallRequest } from "../../../kernel/ports/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";

const READ_TOOLS = ["Read", "Glob", "Grep"];
const EDIT_TOOLS = ["Edit", "Write"];
/** The tools that change files, by name: a rule in the person's own settings could give them back to a step that may not edit. */
const FILE_WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
/** The commands that end an item's work: Tokama commits, pushes and opens the pull request itself. */
const GIT_DENIED = ["Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)"];
/** Moves the session to another worktree and branch, out of the item's folder. */
const WORKTREE_TOOL = "EnterWorktree";
/** Tokama's own data (settings, item logs, the database). Claude's file tools and plain commands (`cat`, `cp`) are refused there; a script that opens a file itself is not stopped. */
export const DEFAULT_TOKAMA_HOME = "~/.tokama";
/** The settings the CLI loads when the person's own setup is off: the repo's only. */
const REPO_SETTING_SOURCES = "--setting-sources=project,local";

export interface ClaudeArgsOptions {
  /** Tokama's folder, `~/.tokama` or an absolute path; the file tools may not touch it. */
  readonly tokamaHome?: string;
  /** Other absolute folders closed to the file tools, e.g. the engine's socket and token folder. */
  readonly closedDirs?: readonly string[];
  /** False: the call loads the repo's own setup only, not the person's settings, instruction file, hooks, skills, plugins or MCP servers. Default: true. */
  readonly ownSetup?: boolean;
  /**
   * The MCP servers the call may use: the config file Tokama wrote for it and the servers in it, by name.
   * Absent: the call uses none. A step with a shell never loads the CLI's own MCP files, whatever `ownSetup` says.
   * `servers` are allowed whole (the person's own); each of `connections` (by name) only by the tools listed, one by one.
   */
  readonly mcp?: {
    readonly configFile: string;
    readonly servers: readonly string[];
    readonly connections?: Readonly<Record<string, readonly string[]>>;
    /** Tools of a connection's stored listing that the call may not use, by the same name as `connections`: each gets a deny rule. */
    readonly deniedTools?: Readonly<Record<string, readonly string[]>>;
  };
}

/** The CLI's own tools that read any MCP server's resources, with no allow rule of their own: a call with connections may not use them, or it could read what the ticked tools do not give. */
const MCP_RESOURCE_TOOLS = ["ListMcpResourcesTool", "ReadMcpResourceTool"];

/**
 * The argv after the `claude` command for one headless call. The prompt goes to stdin as a
 * stream-json user message, so nothing positional follows the flags.
 *
 * An agent step runs the CLI as the person would, with the person's own setup:
 * - `--permission-mode dontAsk`: anything not allowed below is denied; nobody is asked. A bypass
 *   or skip-all-permissions flag is never passed.
 * - `--allowedTools`: the shell, edits in the working directory and the web, as the step's limits say.
 * - `--disallowedTools`: a commit, push or pull request from the shell (Tokama does those), Tokama's
 *   own folders, `EnterWorktree`, and by name every tool the step may not use.
 * - `--setting-sources`: only when the person's own setup is off.
 * - `--strict-mcp-config`, with `--mcp-config` when the agent's MCP switch is on: the call's MCP servers
 *   are the ones in Tokama's own file. The person's own are allowed by server (`mcp__<server>`); a
 *   connection only tool by tool (`mcp__<id>__<tool>`), never as a whole server.
 *
 * A call that must answer from its prompt alone (`plain`, a helper) gets none of that: it starts
 * restricted, with three read tools, no MCP servers and none of the person's customizations. So does
 * a step with no shell while the person's own setup is off.
 *
 * Known limit: no flag drops only the person's CLAUDE.md and skills and keeps the repo's. With own setup
 * off, a step with a shell keeps both CLAUDE.md files (`--setting-sources` only skips settings files),
 * and a step with no shell takes `--safe-mode`, which skips the repo's CLAUDE.md too.
 *
 * Single-value flags use `--flag=value`, so a value that starts with `-` is never read as a flag.
 */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildArgs(request: AgentCallRequest, options: ClaudeArgsOptions = {}): Result<string[], string> {
  const groups = argGroups(request, options);
  if (!groups.ok) return groups;
  const { headless, resume, model, permission, instructions } = groups.value;
  return ok([...headless, ...resume, ...model, ...permission, ...instructions]);
}

/** The argv of `buildArgs`, by what each flag is for. Flattened in this order, it is the argv. */
export interface ArgGroups {
  /** No terminal, and events Tokama can read. */
  readonly headless: string[];
  /** Continues the session of an earlier call; empty for a call that starts one. */
  readonly resume: string[];
  readonly model: string[];
  /** What the session may do: permission mode, tool rules, settings. */
  readonly permission: string[];
  /** The agent's role. The step's prompt is not an argument: it goes to stdin. */
  readonly instructions: string[];
}

export function argGroups(request: AgentCallRequest, options: ClaudeArgsOptions = {}): Result<ArgGroups, string> {
  const limits = request.limits ?? READ_ONLY;
  if (request.model === "" || request.model.startsWith("-")) return err(`not a model name: "${request.model}"`);
  if (request.plain === true && limits.shell) return err("a plain call cannot be allowed to run commands");
  const home = permissionPath(options.tokamaHome ?? DEFAULT_TOKAMA_HOME);
  // No shell: the restricted launch (work-folder files only, no shell, no MCP servers). A plain call also skips the person's own setup.
  const permission = limits.shell ? agentPermission(limits, home, options) : restrictedPermission(limits, home, options, request.plain === true);
  // A session id is a word of its own after `=`, so it is never read as a flag.
  // The CLI also takes a session's name, so only an id the CLI wrote itself (a UUID) continues a session.
  if (request.resume !== undefined && !SESSION_ID.test(request.resume.sessionId)) return err(`not a session id: ${JSON.stringify(request.resume.sessionId.slice(0, 80))}`);
  return ok({
    headless: ["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose"],
    resume: request.resume === undefined ? [] : [`--resume=${request.resume.sessionId}`],
    model: [`--model=${request.model}`],
    permission,
    instructions: request.role !== undefined && request.role !== "" ? [`--append-system-prompt=${request.role}`] : [],
  });
}

function agentPermission(limits: NonNullable<AgentCallRequest["limits"]>, home: string, options: ClaudeArgsOptions): string[] {
  const allow = [...(limits.shell ? ["Bash"] : []), ...(limits.edit ? ["Edit(./**)"] : []), ...(limits.web ? WEB_TOOLS : []), ...(options.mcp?.servers ?? []).map((name) => `mcp__${name}`), ...Object.entries(options.mcp?.connections ?? {}).flatMap(([id, tools]) => tools.map((tool) => `mcp__${id}__${tool}`))];
  const closed = [home, ...(options.closedDirs ?? []).map(permissionPath)];
  const hasConnections = Object.keys(options.mcp?.connections ?? {}).length > 0;
  const deny = [
    ...(limits.shell ? GIT_DENIED : ["Bash"]),
    // Deny wins over every allow rule, the person's own settings included. The server's name is new for each call, so only the tools that are unticked need naming at all; the rest stay unnamed.
    ...(hasConnections ? MCP_RESOURCE_TOOLS : []),
    ...Object.entries(options.mcp?.deniedTools ?? {}).flatMap(([id, tools]) => tools.map((tool) => `mcp__${id}__${tool}`)),
    ...closed.flatMap((dir) => [`Read(${dir}/**)`, `Edit(${dir}/**)`]),
    WORKTREE_TOOL,
    ...(limits.edit ? [] : FILE_WRITE_TOOLS),
    ...(limits.web ? [] : WEB_TOOLS),
  ];
  // Strict always: the servers a step gets are the ones Tokama passes in its own file, never what the CLI finds by itself.
  const permission = ["--permission-mode=dontAsk", ...(options.ownSetup === false ? [REPO_SETTING_SOURCES] : []), "--strict-mcp-config", ...(options.mcp === undefined ? [] : [`--mcp-config=${options.mcp.configFile}`])];
  // The list flags take every following word up to the next flag.
  if (allow.length > 0) permission.push("--allowedTools", ...allow);
  permission.push("--disallowedTools", ...deny);
  return permission;
}

/**
 * The launch of a step with no shell: `--restricted` (settings files ignored, file tools confined to the
 * working directory), no MCP servers, and a `--tools` list without Bash. With `safe`, a call that must answer
 * from its prompt alone, also none of the person's customizations: `--restricted` skips the settings files
 * but not CLAUDE.md, skills or plugin hooks, and safe mode skips them all and keeps the login.
 */
function restrictedPermission(limits: NonNullable<AgentCallRequest["limits"]>, home: string, options: ClaudeArgsOptions, safe: boolean): string[] {
  const tools = [...READ_TOOLS, ...(limits.edit ? EDIT_TOOLS : []), ...(limits.web ? WEB_TOOLS : [])];
  const allow = [...(limits.edit ? ["Edit(./**)"] : []), ...(limits.web ? WEB_TOOLS : [])];
  const closed = [home, ...(options.closedDirs ?? []).map(permissionPath)];
  const deny = [...closed.flatMap((dir) => [`Read(${dir}/**)`, `Edit(${dir}/**)`]), ...(limits.web ? [] : WEB_TOOLS)];
  const permission = ["--restricted", "--permission-mode=dontAsk", "--strict-mcp-config", `--tools=${tools.join(",")}`];
  if (allow.length > 0) permission.push("--allowedTools", ...allow);
  permission.push("--disallowedTools", ...deny);
  // The person's CLAUDE.md, skills and plugins load unless safe mode is on; they stay out for a helper and when the person's own setup is off.
  if (safe || options.ownSetup === false) permission.push("--safe-mode");
  return permission;
}

/** A path as a Read/Edit permission rule writes it: `~/x` stays, an absolute path takes the `//` prefix (a single `/` means project-relative). */
export const permissionPath = (path: string): string => (path.startsWith("/") ? `/${path}` : path);

/** The prompt as the one stream-json user message on stdin. */
export function userMessage(prompt: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } })}\n`;
}
