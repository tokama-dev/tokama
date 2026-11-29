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
// `pnpm dev` dies at start. The run also prints an AppArmor profile that lets this checkout's own
// Electron binary use user namespaces, the commands that install it, and whether the profile that
// is installed names this checkout's binary. The sandbox stays on. With --apparmor the helper runs
// those commands with sudo; without the flag it never runs sudo.
//   pnpm --filter @tokama/desktop linux:dev-entry --apparmor   install the profile too
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { LINUX_DEV_DESKTOP_NAME } from "../src/main/icon.ts";

const appDir = join(import.meta.dirname, "..");

export const PROFILE_NAME = "tokama-dev-electron";
export const PROFILE_FILE = `/etc/apparmor.d/${PROFILE_NAME}`;

/** The binary `pnpm dev` starts, as the kernel sees it: the real file, past the links of node_modules. */
export function electronBinary(fromDir: string): string {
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
  if (!isAbsolute(binary) || /[\s"'\\*?[\]{}^,]/.test(binary) || [...binary].some((char) => char < " " || char === "\u007f")) throw new Error(`The Electron path cannot go into an AppArmor profile: ${JSON.stringify(binary)}`);
  // The shape of Ubuntu's own userns profiles (chrome, code): the 4.0 ABI is what makes the parser accept `userns`.
  return ["abi <abi/4.0>,", "include <tunables/global>", "", `profile ${PROFILE_NAME} ${binary} flags=(unconfined) {`, "  userns,", "}", ""].join("\n");
}

/** Where --apparmor copies an existing, different profile to before it replaces it. */
export function backupFile(date: Date, home: string): string {
  return join(home, ".local", "state", "tokama", "apparmor", `${PROFILE_NAME}.bak-${date.toISOString().slice(0, 10)}`);
}

/** The binary path that the installed profile text is attached to, or undefined when it has no such line. */
export function installedBinary(text: string): string | undefined {
  const match = /^\s*profile\s+tokama-dev-electron\s+(?:"([^"]+)"|(\S+))/m.exec(text);
  return match?.[1] ?? match?.[2];
}

export type ProfileStatus =
  | { kind: "missing" }
  | { kind: "current" }
  | { kind: "stale"; installed: string | undefined };

/** How the installed profile text (undefined when the file is missing) relates to the binary in use. */
export function profileStatus(installedText: string | undefined, binary: string): ProfileStatus {
  if (installedText === undefined) return { kind: "missing" };
  const installed = installedBinary(installedText);
  return installed === binary ? { kind: "current" } : { kind: "stale", installed };
}

/** The shell commands that install `profile`; they are what --apparmor runs, apart from the shell. */
export function installCommands(profile: string, backup?: string): string[] {
  const lines = profile.trimEnd().split("\n").map((line) => `'${line}'`).join(" ");
  return [
    ...(backup === undefined ? [] : [`mkdir -p '${dirname(backup)}' && cp ${PROFILE_FILE} '${backup}'`]),
    `printf '%s\\n' ${lines} | sudo tee ${PROFILE_FILE} > /dev/null`,
    `sudo apparmor_parser -r ${PROFILE_FILE}`,
  ];
}

/** The lines the helper prints about the profile; `installedText` is the profile file, undefined when it is missing. */
export function apparmorReport(binary: string, installedText: string | undefined, apply = false, backupPath = backupFile(new Date(), homedir())): string[] {
  const profile = apparmorProfile(binary);
  const backup = installedText === undefined ? undefined : backupPath;
  const status = profileStatus(installedText, binary);
  const lines = ["", `Electron binary of this checkout: ${binary}`];
  if (installedText === profile) {
    lines.push(`${PROFILE_FILE} is up to date; nothing to install.`);
    return lines;
  }
  if (status.kind === "stale") {
    lines.push(
      status.installed === undefined
        ? `${PROFILE_FILE} has no "profile ${PROFILE_NAME} <path>" line, so it does not name this binary.`
        : `${PROFILE_FILE} is for ${status.installed}, not this binary (Electron was upgraded or the checkout moved).`,
    );
  } else if (status.kind === "current") {
    lines.push(`${PROFILE_FILE} names this binary but its text differs from the profile below.`);
  } else {
    lines.push(`${PROFILE_FILE} is not installed.`);
  }
  lines.push(
    "On Ubuntu 24.04 and later, pnpm dev needs this AppArmor profile (the Chromium sandbox stays on):",
    "",
    profile.trimEnd(),
    "",
    ...(backup === undefined ? [] : [`The profile that is installed now is copied to ${backup} before it is replaced.`, ""]),
    apply ? "Running these commands (sudo asks for your password):" : "Install it with --apparmor, or by hand:",
    ...installCommands(profile, backup).map((command) => `  ${command}`),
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
  const binary = electronBinary(appDir);
  const installedText = readInstalledProfile();
  const backup = backupFile(new Date(), homedir());
  console.log(apparmorReport(binary, installedText, apply, backup).join("\n"));
  if (apply && installedText !== apparmorProfile(binary)) {
    // The profile file is world-readable, so the copy in the user's own folder needs no sudo.
    if (installedText !== undefined) {
      mkdirSync(dirname(backup), { recursive: true });
      writeFileSync(backup, installedText);
      console.log(`Saved the old profile to ${backup}.`);
    }
    installProfile(apparmorProfile(binary));
  }
}

function readInstalledProfile(): string | undefined {
  try {
    return readFileSync(PROFILE_FILE, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${PROFILE_FILE} (${code ?? "unknown error"}). Check its permissions or move it away, then run the helper again.`, { cause: error });
  }
}

/** Why a finished sudo command failed, in words. */
export function failure(command: string, result: Pick<SpawnSyncReturns<unknown>, "status" | "signal"> & { error?: Error }): string {
  if (result.error !== undefined) return `${command} failed (${result.error.message}).`;
  if (result.status === null) return `${command} stopped (${result.signal ?? "no exit code"}).`;
  return `${command} failed (exit ${String(result.status)}).`;
}

/** Writes and loads the profile with sudo; the one place the helper runs sudo. */
function installProfile(profile: string): void {
  if (!existsSync(dirname(PROFILE_FILE))) throw new Error(`There is no ${dirname(PROFILE_FILE)}; this system does not use AppArmor, so there is nothing to install.`);
  const write = spawnSync("sudo", ["tee", PROFILE_FILE], { input: profile, stdio: ["pipe", "ignore", "inherit"] });
  if (write.status !== 0) throw new Error(failure(`sudo tee ${PROFILE_FILE}`, write));
  const load = spawnSync("sudo", ["apparmor_parser", "-r", PROFILE_FILE], { stdio: "inherit" });
  if (load.status !== 0) throw new Error(failure(`sudo apparmor_parser -r ${PROFILE_FILE}`, load));
  console.log("Profile loaded. Start pnpm dev again.");
}

if (import.meta.main) main();
