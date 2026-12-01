// The words the AI CLIs page uses: a CLI's state as a symbol and a word, an argument list as one
// line a person could type, and the permission rows, read from the argument list itself so the
// rows and the call cannot drift apart.
import type { AiCli, AiCliId, AiCliState } from "@tokama/core";
import { formatTokens } from "../insights/usage-model.js";
import { type Mark, markOf } from "../ui/status.js";

/** A different shape per kind, so the colour is never the only signal. */
export type StateWords = Mark;

const STATES: Readonly<Record<AiCliState, StateWords>> = {
  ready: markOf("ready", "Logged in"),
  needs_fix: markOf("warning", "Needs a fix"),
  not_logged_in: markOf("logged_out", "Not logged in"),
  not_installed: markOf("failed", "Not found"),
  no_answer: markOf("no_answer", "Did not answer"),
  not_checked: markOf("unknown", "Not checked"),
};

export const stateWords = (cli: AiCli): StateWords => (cli.supported ? STATES[cli.state] : markOf("unknown", "Not supported yet"));

/** The state line under the permissions: installed and logged in are two facts, each said. */
export function stateLine(state: AiCliState): string {
  switch (state) {
    case "ready":
      return "Installed · Logged in";
    case "needs_fix":
      return "Installed · Needs a fix";
    case "not_logged_in":
      return "Installed · Not logged in";
    case "not_installed":
      return "Not found";
    case "no_answer":
      return "Did not answer";
    case "not_checked":
      return "Not checked";
  }
}

const PLAIN = /^[\w@%+=:,./~*{}-]+$/;

/** The arguments as one line; a word with a space, a quote or a shell character is quoted. */
export const argLine = (words: readonly string[]): string => words.map((word) => (PLAIN.test(word) ? word : JSON.stringify(word))).join(" ");

export type PermissionKey = "sandbox" | "shell" | "edit" | "web" | "denied" | "closed" | "setup";

export interface PermissionRow {
  readonly key: PermissionKey;
  readonly label: string;
  /** Paths and commands, shown in the code font before the words. */
  readonly mono?: string;
  readonly text: string;
}

const SOCKET = "the engine's socket folder";

/** The words after a list flag, up to the next flag. */
function listAfter(args: readonly string[], flag: string): string[] {
  const at = args.indexOf(flag);
  if (at < 0) return [];
  const words: string[] = [];
  for (const word of args.slice(at + 1)) {
    if (word.startsWith("--")) break;
    words.push(word);
  }
  return words;
}

/** A rule's path as a person reads it: `//abs` is `/abs`, `~/x` stays. */
const readablePath = (path: string): string => (path.startsWith("//") ? path.slice(1) : path);

function claudeRows(args: readonly string[]): PermissionRow[] {
  const allowed = listAfter(args, "--allowedTools");
  const denied = listAfter(args, "--disallowedTools");
  const commands = denied.flatMap((rule) => /^Bash\((.+):\*\)$/.exec(rule)?.[1] ?? []);
  const worktree = denied.includes("EnterWorktree");
  const closed = denied.flatMap((rule) => /^Read\((.+)\/\*\*\)$/.exec(rule)?.[1] ?? []).map(readablePath);
  const web = allowed.includes("WebFetch") || allowed.includes("WebSearch");
  const deniedText = worktree ? `${commands.length > 0 ? "and " : ""}moving to another worktree. A deny rule stops the plain command; a script can get around it.` : "A deny rule stops the plain command; a script can get around it.";
  return [
    { key: "shell", label: "Shell", text: allowed.includes("Bash") ? "Any command" : "Off: no commands" },
    { key: "edit", label: "Edit", text: allowed.includes("Edit(./**)") ? "Files in the worktree" : "Off: reads only" },
    { key: "web", label: "Web", text: web ? "On: fetch and search" : "Off" },
    commands.length === 0 && !worktree ? { key: "denied", label: "Denied", text: "None" } : { key: "denied", label: "Denied", ...(commands.length > 0 && { mono: commands.join(", ") }), text: deniedText },
    { key: "closed", label: "Closed", ...(closed.length > 0 && { mono: closed.join(", ") }), text: `and ${SOCKET}: no reading or editing` },
  ];
}

/** The `-c key=value` pairs of a Codex argument list. */
function codexSettings(args: readonly string[]): Map<string, string> {
  const settings = new Map<string, string>();
  args.forEach((word, index) => {
    if (args[index - 1] !== "-c") return;
    const at = word.indexOf("=");
    if (at > 0) settings.set(word.slice(0, at), word.slice(at + 1));
  });
  return settings;
}

function codexRows(args: readonly string[]): PermissionRow[] {
  const settings = codexSettings(args);
  const profile = [...settings.keys()].find((key) => /^permissions\.[^.]+\.extends$/.test(key))?.replace(/\.extends$/, "");
  const extendsValue = profile === undefined ? undefined : settings.get(`${profile}.extends`);
  const workspace = extendsValue === '":workspace"';
  const network = profile !== undefined && settings.get(`${profile}.network.enabled`) === "true";
  const search = settings.get("web_search") === '"live"';
  const closed = [...(profile === undefined ? "" : (settings.get(`${profile}.filesystem`) ?? "")).matchAll(/"([^"]+)"\s*=\s*"none"/g)].map((match) => match[1]!);
  const rows: PermissionRow[] = [];
  if (workspace) rows.push({ key: "sandbox", label: "Sandbox", text: "Codex CLI's workspace sandbox: commands write in the worktree and the temp folder, nowhere else" });
  else if (extendsValue === '":read-only"') rows.push({ key: "sandbox", label: "Sandbox", text: "Codex CLI's read-only sandbox: commands write nowhere" });
  rows.push(
    { key: "shell", label: "Shell", text: workspace ? "Any command, inside the sandbox" : "Off" },
    { key: "edit", label: "Edit", text: workspace ? "Files in the worktree" : "Off: reads only" },
    { key: "web", label: "Web", text: network && search ? "On: network and live web search" : network ? "On: network" : search ? "On: live web search" : "Off" },
    { key: "denied", label: "Denied", text: "None. Codex CLI has no deny rules; Tokama itself does not push or open a pull request without you." },
    { key: "closed", label: "Closed", ...(closed.length > 0 && { mono: closed.join(", ") }), text: `and ${SOCKET}` },
  );
  return rows;
}

/** What the person's own setup is called for each CLI, for the "Your setup" row. */
const OWN_SETUP_WORDS: Readonly<Partial<Record<AiCliId, string>>> = {
  "claude-code": "settings, CLAUDE.md, hooks, skills and MCP servers",
  "codex-cli": "settings, AGENTS.md, hooks, skills and MCP servers",
};

/**
 * The permission rows of a CLI, read from the argument list of a step that edits, runs commands and
 * uses the web. The "Your setup" row is last; the page puts the switch in it.
 */
export function permissionRows(cli: { readonly cliId: AiCliId; readonly name: string; readonly permissionArgs: readonly string[]; readonly ownSetupPaths: readonly string[] }): PermissionRow[] {
  const rows = cli.cliId === "codex-cli" ? codexRows(cli.permissionArgs) : claudeRows(cli.permissionArgs);
  const mono = cli.ownSetupPaths.join(", ");
  return [...rows, { key: "setup", label: "Your setup", ...(mono !== "" && { mono }), text: `Uses your own ${cli.name} ${OWN_SETUP_WORDS[cli.cliId] ?? "settings"}` }];
}

/** The sentence under the rows: what a read-only step and a step without a shell do. */
export const PERMISSION_VARIANTS: Readonly<Partial<Record<AiCliId, string>>> = {
  "claude-code": "A read-only step also denies the Edit, Write and NotebookEdit tools, and Tokama discards what its commands write after the step. Shell off: Claude Code runs restricted, with files in the work folder only and no shell.",
  "codex-cli": "A read-only step keeps the workspace sandbox, and Tokama discards what it writes after the step. Codex CLI cannot turn the shell off yet.",
};

/** The text of the switch in "Your setup", for each state. */
export const OWN_SETUP_OFF = "Off: Tokama's agents skip your own settings, hooks and MCP servers, and use the repo's own setup. A login or provider you set only in your own settings (an API key helper, a base URL, a custom provider) is skipped too: turn the switch on if you sign in that way.";

/** What the own setup puts into every turn of an agent call, for the cost line when nothing was measured. */
const OWN_SETUP_ADDS: Readonly<Partial<Record<AiCliId, string>>> = {
  "claude-code": "CLAUDE.md, skills and MCP servers",
  "codex-cli": "AGENTS.md, skills and MCP servers",
};

/**
 * Next to the switch: what the own setup costs. Measured, it is a whole call (all its turns) of the
 * same agent, with it less without it; the note says what one turn carries.
 */
export function ownSetupCost(cliId: AiCliId, measured: number | undefined): string {
  if (measured !== undefined) return `Adds about ${formatTokens(measured)} tokens to an agent call on average, roughly: your recent calls of the same agents with it, less without it.`;
  return `Adds your ${OWN_SETUP_ADDS[cliId] ?? "settings"} to every turn of an agent call; usually about 10k tokens a turn.`;
}

/** The "Your own setup" block: what the repo adds, what applies, and what is different for this CLI. */
export const OWN_SETUP_BLOCK: Readonly<Partial<Record<AiCliId, { readonly repo: readonly string[]; readonly notes: readonly string[] }>>> = {
  "claude-code": {
    repo: [".claude/", "CLAUDE.md"],
    notes: ["Your permission rules and hooks apply. An MCP tool runs only if your own settings allow it. If you turned on Claude Code's sandbox, it is on here too."],
  },
  "codex-cli": {
    repo: ["AGENTS.md"],
    notes: [
      "Tokama sets the workspace sandbox with the network on and “never ask”, and closes only its own folder and the engine's socket folder. Everything else is yours.",
      "Your Codex config decides which server gets the prompt.",
      "Codex CLI cannot install packages into your home caches (for example ~/.npm); Tokama's setup step does the installs.",
    ],
  },
};
