// Folders written for people and for records that may leave the machine: the home folder as `~`,
// and known folders as short names. Plain text matching, no file system access.
import { homedir, tmpdir } from "node:os";
import { sep } from "node:path";

/** `path` with the home folder written as `~`: `~/code/orders-api`. A home of `/` or empty is left alone. */
export function displayPath(path: string, options: { readonly home?: string } = {}): string {
  const home = options.home ?? homedir();
  if (home.length <= 1) return path;
  if (path === home) return "~";
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

// Where a person keeps their own data: the home folder (`~/`) and the folders other users, mounted
// disks, shared drives and servers use. System, tool and temp folders are not in the list.
const USER_DATA_ROOTS = ["/Users", "/home", "/Volumes", "/mnt", "/media", "/srv", "/root"];

/**
 * Whether a path points at the person's own data (the home folder or other mounted data), not at a
 * system, tool or temp folder, a bare `~` (the `=~` of a query is no path) or a file the AI CLI wrote
 * for itself (Claude Code's `tool-results`). A path in a command has the home folder written as `~`;
 * a path of a file tool is absolute.
 */
export function isUserDataPath(path: string, options: { readonly home?: string } = {}): boolean {
  const home = options.home ?? homedir();
  // The home folder is user data wherever it is (`/var/home/<user>` on some Linux desktops).
  const underHome = home.length > 1 && path.startsWith(`${home}/`);
  const underRoot = USER_DATA_ROOTS.some((root) => path.startsWith(`${root}/`));
  if (!path.startsWith("~/") && !underRoot && !underHome) return false;
  if (path.startsWith("/home/linuxbrew/")) return false;
  return !isCliOwnPath(path, home);
}

/** A file the AI CLI wrote for itself: Claude Code's `tool-results` below its folder in the home folder. */
function isCliOwnPath(path: string, home: string): boolean {
  const own = path.startsWith("~/.claude/") || (home.length > 1 && path.startsWith(`${home}/.claude/`));
  return own && path.includes("/tool-results/");
}

// Where the system and its tools live, and the temp folders.
const SYSTEM_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/etc", "/private/etc", "/dev", "/proc", "/sys", "/System", "/Library", "/Applications", "/nix", "/home/linuxbrew", "/tmp", "/var/tmp", "/private/tmp", "/private/var", "/var/folders"];

/**
 * Whether an absolute path is positively not the person's data: a system or tool folder, a temp
 * folder (the OS temp dir too) or a file the AI CLI wrote for itself. A path that is none of these
 * is not decided here, so a caller that counts user data counts it.
 */
export function isNotUserDataPath(path: string, options: { readonly home?: string; readonly temp?: string } = {}): boolean {
  const home = options.home ?? homedir();
  if (isCliOwnPath(path, home)) return true;
  if (home.length > 1 && path.startsWith(`${home}/`)) return false;
  const roots = [...SYSTEM_ROOTS, options.temp ?? tmpdir()];
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

/**
 * `text` with every occurrence of each root folder replaced by its name. The longest root goes
 * first, so a worktree inside the home folder becomes its own name, not `~/...`. A root of one
 * character or less (`/`, empty) is skipped, since it would match everywhere.
 */
export function scrubPaths(text: string, options: { readonly roots: Iterable<readonly [path: string, name: string]> }): string {
  return [...options.roots]
    .filter(([path]) => path.length > 1)
    .sort((a, b) => b[0].length - a[0].length)
    .reduce((out, [path, name]) => out.split(path).join(name), text);
}
