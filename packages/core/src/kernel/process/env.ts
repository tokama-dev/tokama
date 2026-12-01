import { delimiter, isAbsolute } from "node:path";

// The only parent variables a child process gets. Everything else (session and messaging
// variables of an outer agent CLI, SSH_AUTH_SOCK, *_API_KEY, cloud credentials, ...) is dropped.
// Callers add what a call needs explicitly, e.g. a local-model base URL.
export const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TERM",
];

/** The most extra variables one AI CLI may be given, and the longest typed value. */
export const MAX_EXTRA_ENV = 30;
export const MAX_EXTRA_ENV_VALUE = 2000;

/** What a variable name may be: a shell-style word, so it cannot carry `=` or a line break. */
export const EXTRA_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

// Tokama's own and the engine's variables never go to an agent. SSH_AUTH_SOCK is one: the engine
// keeps it for git, and agents do not get the person's SSH agent.
const ENGINE_NAMES: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK", ...ENV_ALLOWLIST]);

/** Why a name may not be passed to an agent, in plain words; undefined when it may. */
export function refusedEnvName(name: string): string | undefined {
  if (!EXTRA_ENV_NAME.test(name)) return `${name.slice(0, 40)} is not a variable name: use letters, digits and _, not starting with a digit.`;
  if (/^TOKAMA_/i.test(name)) return `${name} is one of Tokama's own variables (TOKAMA_*), which never reach an agent.`;
  if (ENGINE_NAMES.has(name)) return `${name} is the engine's own variable: agents get it as the engine's default or not at all.`;
  return undefined;
}

/** One extra variable: its name, and a typed value. Without a value, Tokama's own environment gives it at each launch. */
export interface ExtraEnvEntry {
  readonly name: string;
  readonly value?: string | undefined;
}

/** A leading `~` is the home folder: there is no shell to expand it. */
const withHome = (value: string, home: string): string => (value === "~" ? home : value.startsWith("~/") ? `${home}${value.slice(1)}` : value);

/**
 * The extra variables an agent gets at this launch. A refused name (the file can be edited by hand)
 * and a name without a typed value that `parent` does not hold are left out.
 */
export function resolveExtraEnv(
  entries: readonly ExtraEnvEntry[],
  parent: Readonly<Record<string, string | undefined>>,
  home: string,
): { readonly env: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    if (refusedEnvName(entry.name) !== undefined) continue;
    const value = entry.value !== undefined ? withHome(entry.value, home) : parent[entry.name];
    if (value !== undefined) env[entry.name] = value;
  }
  return { env };
}

// A PATH entry that is a package-manager tool folder, with or without a trailing separator.
const TOOL_DIR = /(?:^|[\\/])(?:node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/;

/**
 * Builds a child environment: the allowlisted variables of `parent`, then `extra` on top.
 * `extra` may override an allowlisted variable (e.g. PATH). PATH keeps only absolute entries:
 * an empty entry or `.` means the child's cwd (an agent-written repo), and an unexpanded `~/...`
 * is relative too. Package-manager tool folders (`node_modules/.bin`, pnpm's `node-gyp-bin`) are
 * dropped too: when Tokama itself runs from a package script, they would put Tokama's own dev
 * tools first on the child's PATH. PATH is left out if nothing remains, never set to "" (which
 * also means cwd).
 */
export function buildEnv(
  parent: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, extra);
  if (env["PATH"] !== undefined) {
    const path = env["PATH"]
      .split(delimiter)
      .filter((entry) => isAbsolute(entry) && !TOOL_DIR.test(entry))
      .join(delimiter);
    if (path === "") delete env["PATH"];
    else env["PATH"] = path;
  }
  return env;
}
