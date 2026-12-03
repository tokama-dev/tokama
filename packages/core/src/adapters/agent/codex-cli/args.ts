import { isAbsolute } from "node:path";
import { READ_ONLY, type AgentCallRequest } from "../../../kernel/ports/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";
import { NO_DAEMON, NO_DAEMON_FEATURE } from "./command.js";
import { nameMap, override, type TomlValue } from "./toml.js";

/** Tokama's own data (settings, item logs, the database). Agents never read it. */
export const DEFAULT_TOKAMA_HOME = "~/.tokama";

const GLOB_CHARS = /[*?[\]{}]/;
// A filesystem entry that gives access to the whole disk or the whole home folder: `":root"="write"`, `"/"="read"`, `"~"="write"`.
const OPEN_ROOT = /"(?::root|\/|~|~\/)"\s*=\s*"(?:read|write)"/;

/** Said where an agent has `shell: false` and runs on Codex CLI, which cannot take the shell away from the model. */
export const SHELL_OFF_WARNING = "Codex CLI can't turn its shell off. This agent will run with shell on.";

/** The name of the permission profile Tokama defines for every call. */
const PROFILE = "tokama";

/**
 * Flags that take the sandbox, the approvals or the trust of a folder away. No call carries one:
 * `buildArgs` refuses an argv that does, so the rule holds whatever the groups below grow into.
 */
const FORBIDDEN_FLAGS = ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--approve-for-me", "--trust", "--add-dir", "--yolo", "-s", "--sandbox", "--full-auto", "-a", "--ask-for-approval", "--profile", "-p"];
// A short flag of that list with its value attached: `-sdanger-full-access`, `-pwork`.
const SHORT_FLAG_WITH_VALUE = /^-[sap][^-]/;
// A setting with the same effect as one of those flags: another sandbox, a config profile, or a trusted folder.
const FORBIDDEN_SETTINGS = /^(?:sandbox_mode|sandbox_workspace_write|projects|trust_level|profile)\b/;

export interface CodexArgsOptions {
  /** Tokama's folder, `~/.tokama` or absolute: closed to the agent's commands. */
  readonly tokamaHome?: string;
  /** Other absolute folders closed to the agent's commands, e.g. the engine's socket and token folder. */
  readonly closedDirs?: readonly string[];
  /** False: the call does not load the person's own config; the repo's `AGENTS.md` and `.codex/` still load. Default: true. */
  readonly ownSetup?: boolean;
  /**
   * True: the commands the agent runs keep variables whose names contain KEY, SECRET or TOKEN, which Codex drops by default.
   * The call's environment is only the allowlist plus the person's extras, so this passes the extras and nothing else.
   */
  readonly keepSecretNames?: boolean;
  /**
   * The MCP servers of the call. Each override is merged into the server's table in the person's config, so
   * what the person set for a server (its tool limits) stays:
   * - `approve`: servers Codex already has (the person's config is loaded); only their tools are allowed.
   * - `servers`: definitions to pass on, each with its tools allowed, for a call whose config is not loaded.
   * - `disable`: servers the person's config would load that this call must not.
   * - `hide`: names of variables that hold a value of a definition; the agent's commands never get them.
   * Allowing the tools is needed because the call's approval policy is `never`, and a tool that is not
   * allowed is refused. Absent: the call changes nothing about the servers.
   */
  readonly mcp?: {
    readonly servers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
    readonly approve: readonly string[];
    readonly disable: readonly string[];
    readonly hide: readonly string[];
  };
}

/** The setting that answers yes to the question Codex asks before a tool of an MCP server runs. */
const ALLOW_TOOLS = { default_tools_approval_mode: "approve" } as const;

/** The `mcp_servers` table of a call. */
function mcpTable(mcp: NonNullable<CodexArgsOptions["mcp"]>): Record<string, TomlValue> {
  // Server names come from a repo's config: a plain object would lose the name `__proto__`, and with it the switch-off.
  const table = nameMap<TomlValue>();
  for (const name of mcp.disable) table[name] = { enabled: false };
  for (const name of mcp.approve) table[name] = { ...ALLOW_TOOLS };
  for (const [name, definition] of Object.entries(mcp.servers)) table[name] = { ...definition, ...ALLOW_TOOLS };
  return table;
}

/** The argv of `buildArgs`, by what each part is for. Flattened in this order, it is the argv. */
export interface ArgGroups {
  /** No terminal, no daemon, and events Tokama can read. */
  readonly headless: string[];
  readonly model: string[];
  /** What the commands may do: the permission profile, approvals and the web. */
  readonly permission: string[];
  /** The agent's role. The step's prompt is not an argument: it goes to stdin. */
  readonly instructions: string[];
}

/**
 * The argv after the `codex` command for one headless call. The prompt goes to stdin (`-`).
 *
 * - `--no-daemon`, `--disable daemon_auto_start`: the call is a plain child of Tokama, not a client
 *   of Codex's background daemon, so Stop reaches everything it started.
 * - `--strict-config`: a setting this Codex does not know fails the call, where it would otherwise
 *   be ignored, and a missing guard with it. The person's own config is loaded, so one of its keys
 *   can fail the call too.
 * - `--ignore-user-config`: only when the person's own setup is off. Auth still comes from `CODEX_HOME`.
 * - `approval_policy="never"`: a command the sandbox refuses is refused, never offered for approval.
 * - One permission profile (`default_permissions`) and never `-s`: with a profile set, the legacy
 *   sandbox settings are silently ignored. The profile is Codex's own workspace sandbox with the
 *   network on, and only Tokama's own folders closed. A step without a shell gets the read-only
 *   profile with the network off.
 * - Single-value flags use `--flag=value`, so a value that starts with `-` is never read as a flag.
 * - A plain call (a helper) answers from its prompt alone: the read-only profile with the network off
 *   and no web search, and little of the person's setup. It loads no config (`--ignore-user-config`,
 *   whatever `ownSetup` says), no execution-policy rules, hooks, plugins or apps, and no project
 *   instruction files, and it gets no extra variables. The personal `$CODEX_HOME/AGENTS.md` can still
 *   be read: no flag of Codex CLI 0.172.0 turns it off. Codex still hands the model a shell, but inside that sandbox
 *   it can neither write nor reach the network.
 */
export function buildArgs(request: AgentCallRequest, options: CodexArgsOptions = {}): Result<string[], string> {
  // Codex CLI cannot take its shell away, so a step with the shell off runs with it on (the engine warns). A plain call is never given the workspace profile.
  const limits = request.plain === true ? { edit: false, shell: false, web: false } : { ...(request.limits ?? READ_ONLY), shell: true };
  const groups = argGroups({ ...request, limits }, options);
  if (!groups.ok) return groups;
  const { headless, model, permission, instructions } = groups.value;
  const argv = [...headless, ...model, ...permission, ...instructions, "-"];
  const forbidden = forbiddenIn(argv);
  return forbidden === undefined ? ok(argv) : err(`Codex CLI would be called with "${forbidden}", which Tokama never passes`);
}

export function argGroups(request: AgentCallRequest, options: CodexArgsOptions = {}): Result<ArgGroups, string> {
  const limits = request.limits ?? READ_ONLY;
  if (request.model === "" || request.model.startsWith("-")) return err(`not a model name: "${request.model}"`);
  const plain = request.plain === true;
  const closed = closedPaths(options);
  if (!closed.ok) return closed;

  const permission = overrides([
    ["approval_policy", "never"],
    ["approvals_reviewer", "user"],
    ["default_permissions", PROFILE],
    // Every step with a shell may write caches and build output in the worktree; Tokama discards what a read-only step leaves.
    [`permissions.${PROFILE}.extends`, limits.shell ? ":workspace" : ":read-only"],
    // A path listed twice would be a duplicate key, and Codex would refuse the whole config.
    // `:workspace` lets a command write `/tmp`, which is where the engine's own temp files are on Linux; only the call's own `TMPDIR` is writable.
    [`permissions.${PROFILE}.filesystem`, { ...Object.fromEntries(closed.value.map((path) => [path, "none"])), ...(limits.shell && { ":slash_tmp": "read" }) }],
    [`permissions.${PROFILE}.network.enabled`, limits.shell],
    ["web_search", limits.web ? "live" : "disabled"],
    ...(options.keepSecretNames === true && !plain ? ([["shell_environment_policy.ignore_default_excludes", true]] as const) : []),
    // No project instruction file (`AGENTS.md` from the folder or above it) is read into a plain call. The limit does not reach `$CODEX_HOME/AGENTS.md`.
    ...(plain ? ([["project_doc_max_bytes", 0]] as const) : []),
    ...(options.mcp !== undefined && Object.keys(mcpTable(options.mcp)).length > 0 ? ([["mcp_servers", mcpTable(options.mcp)]] as const) : []),
    ...(options.mcp !== undefined && options.mcp.hide.length > 0 ? ([["shell_environment_policy.exclude", [...options.mcp.hide]]] as const) : []),
  ]);
  if (!permission.ok) return permission;
  const role = request.role !== undefined && request.role !== "" ? overrides([["developer_instructions", request.role]]) : ok<string[]>([]);
  if (!role.ok) return role;

  return ok({
    headless: [
      ...NO_DAEMON,
      "exec",
      ...NO_DAEMON_FEATURE,
      // The sub-agent tools stay anyway (the model brings them); the call's loop guards count them.
      "--disable",
      "multi_agent",
      "--disable",
      "network_proxy",
      ...(options.ownSetup === false || plain ? ["--ignore-user-config"] : []),
      ...(plain ? ["--ignore-rules", "--disable", "hooks", "--disable", "plugins", "--disable", "apps"] : []),
      "--ephemeral",
      "--skip-git-repo-check",
      "--strict-config",
      "--json",
      `--cd=${request.cwd}`,
    ],
    model: [`--model=${request.model}`],
    permission: permission.value,
    instructions: role.value,
  });
}

/** The `-c key=value` pairs of the permission profile alone: what `codex sandbox` takes to run a command under the same rules. */
export function profileOverrides(limits: { readonly shell: boolean }, options: CodexArgsOptions = {}): Result<string[], string> {
  const groups = argGroups({ model: "x", prompt: "", cwd: "", limits: { edit: false, shell: limits.shell, web: false } }, options);
  return groups.ok ? ok(groups.value.permission) : groups;
}

/** `-c` pairs, each `-c` and its value as two argv elements. */
function overrides(settings: ReadonlyArray<readonly [string, TomlValue]>): Result<string[], string> {
  const argv: string[] = [];
  for (const [key, value] of settings) {
    const text = override(key, value);
    if (!text.ok) return text;
    argv.push("-c", text.value);
  }
  return ok(argv);
}

/** Every path closed to commands, each once: `~/`-relative or absolute. */
function closedPaths(options: CodexArgsOptions): Result<string[], string> {
  const paths = [options.tokamaHome ?? DEFAULT_TOKAMA_HOME, ...(options.closedDirs ?? [])];
  const bad = paths.find((path) => !(isAbsolute(path) || path.startsWith("~/")));
  if (bad !== undefined) return err(`"${bad}" is not an absolute path`);
  // Codex reads a closed path as a glob: a path with glob characters would close something else, not itself.
  const globbed = paths.find((path) => GLOB_CHARS.test(path));
  if (globbed !== undefined) return err(`"${globbed}" has a glob character (* ? [ ] { }), which Codex CLI cannot close as a plain path`);
  return ok([...new Set(paths)]);
}

/** The text of a `-c` override that starts at `argv[i]`, in each form Codex reads: `-c x=1`, `-cx=1`, `--config x=1`, `--config=x=1`. */
function overrideAt(argv: readonly string[], i: number): string | undefined {
  const word = argv[i] ?? "";
  if (word === "-c" || word === "--config") return argv[i + 1] ?? "";
  if (word.startsWith("--config=")) return word.slice("--config=".length);
  return /^-c[^-]/.test(word) ? word.slice(2) : undefined;
}

/** The first flag or setting of `argv` that Tokama never passes, or undefined. */
export function forbiddenIn(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] ?? "";
    const flag = word.split("=")[0] ?? "";
    if (FORBIDDEN_FLAGS.includes(flag) || word.startsWith("--dangerously") || SHORT_FLAG_WITH_VALUE.test(word)) return flag;
    const setting = overrideAt(argv, i);
    if (setting === undefined) continue;
    // Codex trims the key.
    const [rawKey = "", ...rest] = setting.split("=");
    const key = rawKey.trim();
    if (FORBIDDEN_SETTINGS.test(key)) return key;
    // The one profile is Tokama's own: another one could be weaker.
    const value = rest.join("=").trim();
    if (key === "default_permissions" && value !== `"${PROFILE}"`) return key;
    // A profile that extends the full-access one.
    if (/^permissions\.[^.]+\.extends$/.test(key) && value !== '":read-only"' && value !== '":workspace"') return key;
    // A filesystem entry that opens the root or the home folder.
    if (/^permissions\.[^.]+\.filesystem$/.test(key) && OPEN_ROOT.test(value)) return key;
  }
  return undefined;
}
