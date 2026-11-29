// Opt-in helper for running Tokama from a checkout on Linux (`pnpm dev`): writes a launcher entry
// for the dev window, or removes it with --remove. GNOME on Wayland takes a window's icon only from
// the desktop entry that matches its app_id, so without this entry a dev window shows the generic
// gear. The entry is named after the dev window's desktop name, never starts the app (it is hidden
// from the app grid and runs `true`), and points its icon at the PNG in this checkout.
//   pnpm --filter @tokama/desktop linux:dev-entry            install
//   pnpm --filter @tokama/desktop linux:dev-entry --remove   remove
// The entry goes to $XDG_DATA_HOME/applications, ~/.local/share/applications by default. Start
// `pnpm dev` after the entry is there; a running window does not pick it up.
//
// Ubuntu 24.04 and later stop an unconfined program from using a user namespace
// (kernel.apparmor_restrict_unprivileged_userns=1), and Electron's Chromium sandbox needs one, so
// `pnpm dev` dies at start. On such a system the run also prints an AppArmor profile that lets this
// checkout's own Electron binary use user namespaces, the commands that install it, and whether
// that profile is installed. The sandbox stays on. The profile is named after the binary's path, so
// checkouts do not replace each other's profile. With --apparmor the helper writes the launcher
// entry and runs those commands with sudo; without the flag it never runs sudo. Another profile in
// the profile folder for the same binary (an older hand-made one) makes AppArmor attach neither, so
// the helper reports it and, with --apparmor and a yes at the prompt, saves, unloads and removes it.
//   pnpm --filter @tokama/desktop linux:dev-entry --apparmor   install the profile too
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isatty } from "node:tty";
import { LINUX_DEV_DESKTOP_NAME } from "../src/main/icon.ts";

const appDir = join(import.meta.dirname, "..");

const PROFILE_PREFIX = "tokama-dev-electron";
const PROFILE_DIR = "/etc/apparmor.d";
const RESTRICT_USERNS_FILE = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** The profile name for the binary at `binary`: one per path, so checkouts keep their own profiles. */
export function profileName(binary: string): string {
  return `${PROFILE_PREFIX}-${createHash("sha256").update(binary).digest("hex").slice(0, 8)}`;
}

/** The file of the profile for `binary`. */
export function profileFile(binary: string): string {
  return join(PROFILE_DIR, profileName(binary));
}

/** The binary `pnpm dev` starts, as the kernel sees it: the real file, past the links of node_modules. */
export function electronBinary(fromDir: string): string {
  // electron-vite starts the same file when the repo has one electron package in node_modules.
  const packageFile = createRequire(join(fromDir, "package.json")).resolve("electron/package.json");
  const binary = join(dirname(packageFile), "dist", "electron");
  try {
    return realpathSync(binary);
  } catch {
    throw new Error(`There is no Electron binary at ${binary}. Run pnpm install first.`);
  }
}

/** The AppArmor profile that lets the Electron binary at `binary` (absolute) use user namespaces. */
export function apparmorProfile(binary: string): string {
  // These characters are special to AppArmor or to the shell commands printed below; no real checkout path has one.
  if (!isAbsolute(binary) || /[\s"'\\*?[\]{}^,#]/.test(binary) || [...binary].some((char) => char < " " || (char >= "\u007f" && char <= "\u009f"))) throw new Error(`The Electron path cannot go into an AppArmor profile: ${JSON.stringify(binary)}`);
  const name = profileName(binary);
  // The shape of Ubuntu's own userns profiles (chrome, code): the 4.0 ABI is what makes the parser accept `userns`.
  return ["abi <abi/4.0>,", "include <tunables/global>", "", `profile ${name} ${binary} flags=(unconfined) {`, "  userns,", "", "  # Local rules that survive a new run of this helper.", `  include if exists <local/${name}>`, "}", ""].join("\n");
}

/** The binary path that a tokama-dev-electron profile text is attached to, or undefined when it has no such line. */
export function installedBinary(text: string): string | undefined {
  const match = /^\s*profile\s+tokama-dev-electron\S*\s+(?:"([^"]+)"|(\S+))/m.exec(text);
  return match?.[1] ?? match?.[2];
}

/** Whether the helper wrote `text` itself, so replacing it loses nothing of the user's. */
export function isHelperMade(text: string): boolean {
  const binary = installedBinary(text);
  if (binary === undefined) return false;
  try {
    return apparmorProfile(binary) === text;
  } catch {
    return false;
  }
}

/** Where --apparmor copies an existing profile of the user's own to before it replaces it; `date` goes into the name to the millisecond. */
export function backupFile(date: Date, home: string, name: string): string {
  return join(home, ".local", "state", "tokama", "apparmor", `${name}.bak-${date.toISOString().replace(/[:.]/g, "-")}`);
}

/** Whether the file text needs a backup before it is replaced. */
export function needsBackup(installedText: string | undefined): boolean {
  return installedText !== undefined && !isHelperMade(installedText);
}

/** Whether the kernel stops unconfined programs from creating user namespaces; `value` is the sysctl text, undefined when it does not exist. */
export function usernsRestricted(value: string | undefined): boolean {
  return value?.trim() === "1";
}

/** A profile file of the helper whose binary is gone (an Electron upgrade, a removed checkout). */
export interface StaleProfile {
  file: string;
  binary: string;
}

/** A top-level file of the profile folder and its text. */
export interface ProfileFile {
  file: string;
  text: string;
}

/** The profiles of the helper among `profiles` that name a binary that does not exist any more. */
export function staleProfiles(profiles: ProfileFile[], exists: (path: string) => boolean): StaleProfile[] {
  const stale: StaleProfile[] = [];
  for (const { file, text } of profiles) {
    const binary = installedBinary(text);
    if (binary !== undefined && /(^|\/)tokama-dev-electron(-[0-9a-f]{8})?$/.test(file) && !exists(binary)) stale.push({ file, binary });
  }
  return stale;
}

/** The profile statements in `text` (`profile name ... {` and `/path {`), each as its text before the brace. */
export function profileStatements(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*((?:profile\s+[^#{]*?|"[^"]+"|\/\S*)\s*(?:flags\s*=\s*\([^)]*\)\s*)?)\{\s*(?:#.*)?$/.exec(line);
    if (match?.[1] !== undefined) found.push(match[1].trim());
  }
  return found;
}

/** A warning when removing `conflict` removes more than the one profile for the binary, since the whole file goes. */
export function conflictWarning(conflict: ProfileFile): string | undefined {
  const statements = profileStatements(conflict.text);
  return statements.length > 1 ? `${conflict.file} (it holds ${String(statements.length)} profiles and all of them go: ${statements.join(" | ")})` : undefined;
}

/** The profile attachment paths in `text`: `profile name /path {` and `/path {` statements, comments left out. */
function attachments(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(?:profile\s+(?:"[^"]+"|\S+)\s+)?(?:"([^"]+)"|(\/\S*))\s*(?:flags\s*=\s*\([^)]*\)\s*)?\{/.exec(line);
    const path = match?.[1] ?? match?.[2];
    if (path !== undefined) paths.push(path);
  }
  return paths;
}

/**
 * The files among `profiles` that attach a profile to exactly `binary`. Two profiles for one
 * binary cancel each other: AppArmor attaches neither, so the program runs unconfined.
 */
export function conflictingProfiles(profiles: ProfileFile[], binary: string): ProfileFile[] {
  return profiles.filter(({ text }) => attachments(text).includes(binary));
}

/** Whether a typed answer is a yes. */
export function isYes(answer: string): boolean {
  return /^y(es)?$/i.test(answer.trim());
}

/** Single-quotes `text` for a POSIX shell. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** The shell commands that install the profile for `binary`; they are what --apparmor does, apart from the shell. */
export function installCommands(binary: string, backup?: string): string[] {
  const file = profileFile(binary);
  const lines = apparmorProfile(binary).trimEnd().split("\n").map(shellQuote).join(" ");
  return [
    ...(backup === undefined ? [] : [`mkdir -p ${shellQuote(dirname(backup))} && cp ${file} ${shellQuote(backup)}`]),
    `printf '%s\\n' ${lines} | sudo tee ${file} > /dev/null`,
    `sudo apparmor_parser -r ${file}`,
  ];
}

/** How to undo an install whose file stays in the profile folder: back to the saved copy, or away. */
export function restoreHint(file: string, backup: string | undefined): string {
  const undo = backup === undefined ? `sudo rm ${file}` : `sudo cp ${shellQuote(backup)} ${file} && sudo apparmor_parser -r ${file}`;
  return `${file} stays and is loaded at boot. To undo: ${undo}`;
}

/** The commands that save (when it is the user's own) and then unload and remove another profile for the same binary. */
export function removeCommands({ file, text }: ProfileFile, backup: string): string[] {
  return [
    ...(needsBackup(text) ? [`mkdir -p ${shellQuote(dirname(backup))} && cp ${shellQuote(file)} ${shellQuote(backup)}`] : []),
    `sudo apparmor_parser -R ${shellQuote(file)}`,
    `sudo rm ${shellQuote(file)}`,
  ];
}

/**
 * The lines the helper prints about the profile of `binary`. `installedText` is its file, undefined
 * when the file is missing; `backupFor` gives where a profile of the user's own, by its name, would go.
 */
export function apparmorReport(binary: string, installedText: string | undefined, others: { stale: StaleProfile[]; conflicts: ProfileFile[] }, apply: boolean, backupFor: (name: string) => string): string[] {
  const profile = apparmorProfile(binary);
  const file = profileFile(binary);
  const lines = ["", `Electron binary of this checkout: ${binary}`];
  for (const { file: staleFile, binary: staleBinary } of others.stale) {
    lines.push(`${staleFile} is for ${staleBinary}, which is gone (Electron was upgraded or a checkout was removed). Remove it: sudo apparmor_parser -R ${staleFile} && sudo rm ${staleFile}`);
  }
  for (const conflict of others.conflicts) {
    lines.push(
      "",
      `${conflict.file} is another profile for this same binary. Two profiles for one binary cancel each other: AppArmor attaches neither, and the Chromium sandbox falls back to the SUID helper and fails.`,
      ...(conflictWarning(conflict) === undefined ? [] : [`Careful, the commands below remove the whole file: ${conflictWarning(conflict) ?? ""}.`]),
      apply ? "Removing it (you are asked first):" : "Remove it, with --apparmor or by hand:",
      ...removeCommands(conflict, backupFor(basename(conflict.file))).map((command) => `  ${command}`),
    );
  }
  if (installedText === profile) {
    lines.push(`${file} is up to date; nothing to install.`);
    return lines;
  }
  lines.push(installedText === undefined ? `There is no AppArmor profile for this binary: ${file} is missing.` : `${file} exists but its text differs from the profile below.`);
  const saved = needsBackup(installedText) ? backupFor(profileName(binary)) : undefined;
  lines.push(
    "",
    "On Ubuntu 24.04 and later, pnpm dev needs this AppArmor profile (the Chromium sandbox stays on):",
    "",
    profile.trimEnd(),
    "",
    ...(saved === undefined ? [] : [`The profile that is installed now is copied to ${saved} before it is replaced.`, ""]),
    apply ? "Running these commands (sudo asks for your password):" : "Install it with --apparmor, or by hand:",
    ...installCommands(binary, saved).map((command) => `  ${command}`),
  );
  return lines;
}

/** The text of the dev launcher entry; `iconPath` is absolute. */
export function devEntry(iconPath: string): string {
  // A backslash or a control character (a newline would add a key) would need escaping in a Desktop Entry value; no real checkout path has one.
  if ([...iconPath].some((char) => char === "\\" || char < " " || char === "\u007f")) throw new Error(`The checkout path has a backslash or a control character: ${JSON.stringify(iconPath)}`);
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Tokama (dev)",
    "Exec=true",
    `Icon=${iconPath}`,
    "NoDisplay=true",
    "Terminal=false",
    // The Wayland app_id and the X11 WM_CLASS of the dev window: its desktop name without ".desktop".
    `StartupWMClass=${LINUX_DEV_DESKTOP_NAME.replace(/\.desktop$/, "")}`,
    "",
  ].join("\n");
}

/** The folder of the user's own launcher entries. */
export function applicationsDir(env: NodeJS.ProcessEnv, home: string): string {
  const data = env.XDG_DATA_HOME;
  return join(data !== undefined && data.startsWith("/") ? data : join(home, ".local", "share"), "applications");
}

/** Whether `file` is a symbolic link (a missing file is not one). */
export function isSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function main(): void {
  if (process.platform !== "linux") throw new Error("This helper is for Linux only.");
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some((arg) => arg !== "--remove" && arg !== "--apparmor")) throw new Error("Usage: linux:dev-entry [--remove | --apparmor]");
  const dir = applicationsDir(process.env, homedir());
  const file = join(dir, LINUX_DEV_DESKTOP_NAME);
  if (isSymlink(file)) throw new Error(`${file} is a symbolic link; remove it yourself first.`);
  if (args[0] === "--remove") {
    rmSync(file, { force: true });
    console.log(`Removed ${file}`);
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, devEntry(join(appDir, "build", "icons", "512x512.png")));
  console.log(`Wrote ${file}. Start pnpm dev again to see the icon.`);
  const apply = args[0] === "--apparmor";
  if (!apply && !usernsRestricted(readIfThere(RESTRICT_USERNS_FILE))) return;
  let binary: string;
  try {
    binary = electronBinary(appDir);
  } catch (error) {
    if (apply) throw error;
    console.log(`Note: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const installedText = readProfile(profileFile(binary));
  const now = new Date();
  const backupFor = (name: string): string => backupFile(now, homedir(), name);
  const others = profileFolder(profileFile(binary));
  const conflicts = conflictingProfiles(others, binary);
  console.log(apparmorReport(binary, installedText, { stale: staleProfiles(others, existsSync), conflicts }, apply, backupFor).join("\n"));
  if (!apply) return;
  if (conflicts.length > 0) {
    // Nothing is changed before the answer: a no, or no terminal to ask on, stops the run.
    if (!canAsk(isatty)) throw new Error("Another profile is attached to this binary and removing it needs a yes. Run the helper from a terminal, or run the commands above yourself.");
    const names = conflicts.map((conflict) => conflictWarning(conflict) ?? conflict.file).join("; ");
    if (!askYesNo(`Unload and remove ${names}?`, 0, (text) => process.stderr.write(text))) throw new Error("Left the other profile in place. pnpm dev fails while two profiles are attached to one binary.");
    for (const conflict of conflicts) removeProfile(conflict, backupFor(basename(conflict.file)));
  }
  if (installedText === apparmorProfile(binary)) return;
  const saved = needsBackup(installedText) ? backupFor(profileName(binary)) : undefined;
  if (saved !== undefined && installedText !== undefined) saveCopy(installedText, saved);
  installProfile(binary, saved);
}

/** Copies profile text into the user's own folder; the profile folder is readable, so no sudo. "wx" never overwrites an older copy. */
function saveCopy(text: string, backup: string): void {
  mkdirSync(dirname(backup), { recursive: true });
  writeFileSync(backup, text, { flag: "wx" });
  console.log(`Saved the old profile to ${backup}.`);
}

/**
 * Asks a yes/no question and reads one line from the blocking file descriptor `fd`. Anything but a
 * yes, a read error and the end of input included, is a no. The caller must not have touched
 * process.stdin: reading its isTTY makes fd 0 non-blocking, and the read then fails with EAGAIN.
 */
export function askYesNo(question: string, fd: number, write: (text: string) => void): boolean {
  write(`${question} [y/N] `);
  const buffer = Buffer.alloc(256);
  try {
    return isYes(buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, null)));
  } catch {
    return false;
  }
}

/** Whether the prompt can be answered: only stdin has to be a terminal, since the question goes to stderr and a piped stdout is fine. */
export function canAsk(tty: (fd: number) => boolean): boolean {
  return tty(0);
}

/** Whether `apparmor_parser -R` failed only because the profile is not loaded ("Profile doesn't exist", exit 254): the file is a leftover, so there is nothing to unload. */
export function notLoaded(result: { status: number | null }): boolean {
  return result.status === 254;
}

/** Saves the user's own profile, unloads it and deletes the file. */
function removeProfile(profile: ProfileFile, backup: string): void {
  if (needsBackup(profile.text)) saveCopy(profile.text, backup);
  const unload = spawnSync("sudo", ["apparmor_parser", "-R", profile.file], { stdio: "inherit" });
  if (notLoaded(unload)) console.log(`${profile.file} was not loaded; removing the file.`);
  else if (unload.status !== 0) throw new Error(failure(`sudo apparmor_parser -R ${shellQuote(profile.file)}`, unload));
  const remove = spawnSync("sudo", ["rm", profile.file], { stdio: "inherit" });
  if (remove.status !== 0) throw new Error(failure(`sudo rm ${shellQuote(profile.file)}`, remove));
  console.log(`Removed ${profile.file}.`);
}

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readProfile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path} (${code ?? "unknown error"}). Check its permissions or move it away, then run the helper again.`, { cause: error });
  }
}

/** The regular files at the top of the profile folder (it is readable without sudo), `except` one. */
function profileFolder(except: string): ProfileFile[] {
  const profiles: ProfileFile[] = [];
  try {
    for (const entry of readdirSync(PROFILE_DIR, { withFileTypes: true })) {
      const file = join(PROFILE_DIR, entry.name);
      // A file with a link in disable/ is not loaded, so it cannot conflict with anything.
      const text = entry.isFile() && file !== except && !isSymlink(join(PROFILE_DIR, "disable", entry.name)) ? readIfThere(file) : undefined;
      if (text !== undefined) profiles.push({ file, text });
    }
  } catch {
    // No profile folder: nothing is installed.
  }
  return profiles;
}

/** Why a finished sudo command failed, in words. */
export function failure(command: string, result: Pick<SpawnSyncReturns<unknown>, "status" | "signal"> & { error?: Error }): string {
  if (result.error !== undefined) return `${command} failed (${result.error.message}).`;
  if (result.status === null) return `${command} stopped (${result.signal ?? "no exit code"}).`;
  return `${command} failed (exit ${String(result.status)}).`;
}

/** Writes and loads the profile with sudo; the one place the helper runs sudo. */
function installProfile(binary: string, backup: string | undefined): void {
  const file = profileFile(binary);
  if (!existsSync(PROFILE_DIR)) throw new Error(`There is no ${PROFILE_DIR}; this system does not use AppArmor, so there is nothing to install.`);
  const write = spawnSync("sudo", ["tee", file], { input: apparmorProfile(binary), stdio: ["pipe", "ignore", "inherit"] });
  if (write.status !== 0) throw new Error(failure(`sudo tee ${file}`, write));
  const load = spawnSync("sudo", ["apparmor_parser", "-r", file], { stdio: "inherit" });
  if (load.status !== 0) throw new Error(`${failure(`sudo apparmor_parser -r ${file}`, load)} ${restoreHint(file, backup)}`);
  console.log("Profile loaded. Start pnpm dev again.");
}

if (import.meta.main) main();
