import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apparmorProfile,
  apparmorReport,
  applicationsDir,
  askYesNo,
  canAsk,
  conflictWarning,
  profileStatements,
  backupFile,
  devEntry,
  electronBinary,
  failure,
  installCommands,
  installedBinary,
  isHelperMade,
  isSymlink,
  isYes,
  needsBackup,
  notLoaded,
  removeCommands,
  conflictingProfiles,
  profileFile,
  profileName,
  restoreHint,
  shellQuote,
  staleProfiles,
  usernsRestricted,
} from "./linux-dev-entry.js";
import { parseDesktopEntry } from "./verify-package-linux.js";

describe("devEntry", () => {
  const entry = parseDesktopEntry(devEntry("/work/tokama/apps/desktop/build/icons/512x512.png"));

  it("matches the dev window: its app_id is the desktop name without .desktop", () => {
    expect(entry.get("StartupWMClass")).toBe("tokama-dev");
  });

  it("shows the checkout's PNG, starts nothing and stays out of the app grid", () => {
    expect(entry.get("Icon")).toBe("/work/tokama/apps/desktop/build/icons/512x512.png");
    expect(entry.get("Exec")).toBe("true");
    expect(entry.get("NoDisplay")).toBe("true");
    expect(entry.get("Type")).toBe("Application");
  });
});

describe("devEntry paths", () => {
  it.each([["a backslash", "/work/a\\b.png"], ["a newline", "/work/a\nExec=evil.png"]])("refuses an icon path with %s", (_name, path) => {
    expect(() => devEntry(path)).toThrow(/backslash or a control character/);
  });
});

describe("isSymlink", () => {
  it("is true for a symbolic link, false for a file and for a missing path", () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-dev-entry-"));
    try {
      writeFileSync(join(dir, "real"), "");
      symlinkSync(join(dir, "real"), join(dir, "link"));
      expect(isSymlink(join(dir, "link"))).toBe(true);
      expect(isSymlink(join(dir, "real"))).toBe(false);
      expect(isSymlink(join(dir, "none"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("applicationsDir", () => {
  it("uses XDG_DATA_HOME when it is absolute, else ~/.local/share", () => {
    expect(applicationsDir({ XDG_DATA_HOME: "/data" }, "/home/u")).toBe("/data/applications");
    expect(applicationsDir({ XDG_DATA_HOME: "relative" }, "/home/u")).toBe("/home/u/.local/share/applications");
    expect(applicationsDir({}, "/home/u")).toBe("/home/u/.local/share/applications");
  });
});

const BINARY = "/work/tokama/node_modules/.pnpm/electron@45.4.1/node_modules/electron/dist/electron";
const OLD_BINARY = "/work/tokama/node_modules/.pnpm/electron@45.3.0/node_modules/electron/dist/electron";
const NAME = profileName(BINARY);
const FILE = `/etc/apparmor.d/${NAME}`;
const backupFor = (name: string): string => `/home/u/.local/state/tokama/apparmor/${name}.bak-2026-11-29T23-30-00-000Z`;
const BACKUP = backupFor(NAME);
const NONE = { stale: [], conflicts: [] };
const text = (lines: string[]): string => lines.join("\n");

describe("profileName", () => {
  it("is tokama-dev-electron plus 8 hex digits of the path, so each checkout has its own profile", () => {
    expect(NAME).toMatch(/^tokama-dev-electron-[0-9a-f]{8}$/);
    expect(profileName(BINARY)).toBe(NAME);
    expect(profileName(OLD_BINARY)).not.toBe(NAME);
    expect(profileFile(BINARY)).toBe(FILE);
  });
});

describe("apparmorProfile", () => {
  it("attaches a user-namespace profile to the binary, in the shape of Ubuntu's own, with a local include", () => {
    expect(apparmorProfile(BINARY)).toBe(
      `abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ${NAME} ${BINARY} flags=(unconfined) {\n  userns,\n\n  # Local rules that survive a new run of this helper.\n  include if exists <local/${NAME}>\n}\n`,
    );
  });

  it.each([
    ["a relative path", "node_modules/electron/dist/electron"],
    ["a space", "/work/my tokama/electron"],
    ["a quote", "/work/it's/electron"],
    ["a glob", "/work/*/electron"],
    ["a brace", "/work/{a,b}/electron"],
    ["a hash", "/work/#1/electron"],
    ["a C1 control", "/work/a\u0085b/electron"],
    ["a newline", "/work/a\n}\nprofile x /bin/sh {"],
  ])("refuses a path with %s", (_name, path) => {
    expect(() => apparmorProfile(path)).toThrow(/cannot go into an AppArmor profile/);
  });
});

describe("installedBinary", () => {
  it("reads the path from a profile, a hand-made multi-line one and a quoted path", () => {
    expect(installedBinary(apparmorProfile(BINARY))).toBe(BINARY);
    expect(installedBinary(`abi <abi/4.0>,\ninclude <tunables/global>\n\n# made by hand\nprofile tokama-dev-electron ${BINARY} flags=(unconfined) {\n  userns,\n}\n`)).toBe(BINARY);
    expect(installedBinary(`profile tokama-dev-electron "/work/a b/electron" {\n}\n`)).toBe("/work/a b/electron");
  });

  it("ignores a commented profile line and other profiles", () => {
    expect(installedBinary(`# profile tokama-dev-electron ${BINARY} {\nprofile other ${OLD_BINARY} {\n}\n`)).toBeUndefined();
  });
});

describe("isHelperMade and needsBackup", () => {
  it("knows the helper's own text and keeps a hand-made profile safe", () => {
    expect(isHelperMade(apparmorProfile(BINARY))).toBe(true);
    expect(isHelperMade(apparmorProfile(BINARY).replace("userns,", "userns,\n  network,"))).toBe(false);
    expect(isHelperMade("# empty\n")).toBe(false);
    expect(needsBackup(undefined)).toBe(false);
    expect(needsBackup(apparmorProfile(OLD_BINARY))).toBe(false);
    expect(needsBackup(`profile tokama-dev-electron ${BINARY} flags=(unconfined) { userns, }\n`)).toBe(true);
  });
});

describe("usernsRestricted", () => {
  it("is true only when the sysctl says 1", () => {
    expect(usernsRestricted("1\n")).toBe(true);
    expect(usernsRestricted("0\n")).toBe(false);
    expect(usernsRestricted(undefined)).toBe(false);
  });
});

describe("staleProfiles", () => {
  it("lists a profile whose binary is gone, after an Electron upgrade, and keeps one that still has its binary", () => {
    const profiles = [
      { file: "/etc/apparmor.d/tokama-dev-electron-aaaaaaaa", text: apparmorProfile(OLD_BINARY) },
      { file: "/etc/apparmor.d/tokama-dev-electron", text: apparmorProfile(BINARY) },
      { file: "/etc/apparmor.d/tokama-dev-electron-bbbbbbbb", text: "# nothing\n" },
    ];
    expect(staleProfiles(profiles, (path) => path === BINARY)).toEqual([{ file: "/etc/apparmor.d/tokama-dev-electron-aaaaaaaa", binary: OLD_BINARY }]);
  });
});

describe("conflictingProfiles", () => {
  const oldHandMade = { file: "/etc/apparmor.d/tokama-dev-electron", text: `# by hand\nabi <abi/4.0>,\nprofile tokama-dev-electron ${BINARY} flags=(unconfined) {\n  userns,\n}\n` };

  it("finds another profile attached to exactly this binary, under any name and in any statement form", () => {
    const bare = { file: "/etc/apparmor.d/other", text: `${BINARY} {\n}\n` };
    const quoted = { file: "/etc/apparmor.d/quoted", text: `profile q "${BINARY}" flags=(unconfined) {\n}\n` };
    const perBinary = { file: "/etc/apparmor.d/tokama-dev-electron-aaaaaaaa", text: apparmorProfile(BINARY) };
    expect(conflictingProfiles([oldHandMade, bare, quoted, perBinary], BINARY)).toEqual([oldHandMade, bare, quoted, perBinary]);
  });

  it("leaves profiles for other paths, longer paths, globs and comments alone", () => {
    const others = [
      { file: "/etc/apparmor.d/a", text: apparmorProfile(OLD_BINARY) },
      { file: "/etc/apparmor.d/b", text: `profile b ${BINARY}x {\n}\n` },
      { file: "/etc/apparmor.d/c", text: `profile c /work/**/electron {\n}\n` },
      { file: "/etc/apparmor.d/d", text: `# profile d ${BINARY} {\n` },
      { file: "/etc/apparmor.d/e", text: `  ${BINARY} r,\n` },
    ];
    expect(conflictingProfiles(others, BINARY)).toEqual([]);
  });

  it("reports it with the reason, and the save, unload and remove commands", () => {
    const report = text(apparmorReport(BINARY, apparmorProfile(BINARY), { stale: [], conflicts: [oldHandMade] }, false, backupFor));
    expect(report).toContain("/etc/apparmor.d/tokama-dev-electron is another profile for this same binary");
    expect(report).toContain("cancel each other");
    expect(report).toContain(`cp '/etc/apparmor.d/tokama-dev-electron' '${backupFor("tokama-dev-electron")}'`);
    expect(report).toContain("sudo apparmor_parser -R '/etc/apparmor.d/tokama-dev-electron'");
    expect(report).toContain("sudo rm '/etc/apparmor.d/tokama-dev-electron'");
    expect(report).toContain("up to date");
  });

  it("makes no copy of a profile the helper made", () => {
    const made = { file: "/etc/apparmor.d/tokama-dev-electron-aaaaaaaa", text: apparmorProfile(BINARY) };
    expect(removeCommands(made, "/b")).toEqual(["sudo apparmor_parser -R '/etc/apparmor.d/tokama-dev-electron-aaaaaaaa'", "sudo rm '/etc/apparmor.d/tokama-dev-electron-aaaaaaaa'"]);
    expect(removeCommands(oldHandMade, "/b/x")).toHaveLength(3);
  });

  it("warns, in the report and the prompt text, that a file with more profiles loses all of them", () => {
    const shared = { file: "/etc/apparmor.d/dev-tools", text: `profile a /usr/bin/x {\n}\n\nprofile b ${BINARY} flags=(unconfined) {\n  userns,\n}\n` };
    expect(profileStatements(shared.text)).toEqual(["profile a /usr/bin/x", `profile b ${BINARY} flags=(unconfined)`]);
    expect(conflictWarning(shared)).toBe(`/etc/apparmor.d/dev-tools (it holds 2 profiles and all of them go: profile a /usr/bin/x | profile b ${BINARY} flags=(unconfined))`);
    expect(conflictWarning(oldHandMade)).toBeUndefined();
    expect(text(apparmorReport(BINARY, apparmorProfile(BINARY), { stale: [], conflicts: [shared] }, true, backupFor))).toContain("remove the whole file: /etc/apparmor.d/dev-tools (it holds 2 profiles");
  });

  it("takes y and yes, in any case, and nothing else", () => {
    expect([isYes("y\n"), isYes("YES"), isYes(" Yes "), isYes(""), isYes("n"), isYes("yep")]).toEqual([true, true, true, false, false, false]);
  });
});

describe("notLoaded", () => {
  it("treats exit 254 of apparmor_parser -R (profile doesn't exist) as nothing to unload, and no other status", () => {
    expect(notLoaded({ status: 254 })).toBe(true);
    expect([0, 1, 2, 253, null].some((status) => notLoaded({ status }))).toBe(false);
  });
});

describe("canAsk", () => {
  it("needs a terminal on stdin only, so a piped stdout does not stop the prompt", () => {
    expect(canAsk((fd) => fd === 0)).toBe(true);
    expect(canAsk((fd) => fd === 1)).toBe(false);
  });
});

describe("askYesNo", () => {
  // A file stands in for the terminal: the read is the same blocking readSync on a file descriptor.
  const answer = (input: string, ask = true): { yes: boolean; written: string } => {
    const dir = mkdtempSync(join(tmpdir(), "tk-ask-"));
    const file = join(dir, "in");
    writeFileSync(file, input);
    const fd = openSync(file, "r");
    let written = "";
    try {
      return { yes: askYesNo("Remove x?", ask ? fd : -1, (chunk) => (written += chunk)), written };
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("writes the question and takes a yes typed on the descriptor", () => {
    expect(answer("y\n")).toEqual({ yes: true, written: "Remove x? [y/N] " });
  });

  it("takes a no, an empty answer and the end of input as no", () => {
    expect(answer("n\n").yes).toBe(false);
    expect(answer("\n").yes).toBe(false);
    expect(answer("").yes).toBe(false);
  });

  it("takes a failed read as no instead of throwing", () => {
    expect(answer("y\n", false).yes).toBe(false);
  });
});

describe("apparmorReport", () => {
  it("prints the profile and the install commands when there is no profile for the binary", () => {
    const report = text(apparmorReport(BINARY, undefined, NONE, false, backupFor));
    expect(report).toContain(`${FILE} is missing`);
    expect(report).toContain(apparmorProfile(BINARY).trimEnd());
    expect(report).toContain(`sudo apparmor_parser -r ${FILE}`);
    expect(report).toContain("--apparmor");
    expect(report).not.toContain("copied");
  });

  it("names a profile whose binary is gone and how to remove it", () => {
    const report = text(apparmorReport(BINARY, undefined, { stale: [{ file: "/etc/apparmor.d/tokama-dev-electron-aaaaaaaa", binary: OLD_BINARY }], conflicts: [] }, false, backupFor));
    expect(report).toContain(`is for ${OLD_BINARY}, which is gone`);
    expect(report).toContain("sudo apparmor_parser -R /etc/apparmor.d/tokama-dev-electron-aaaaaaaa && sudo rm /etc/apparmor.d/tokama-dev-electron-aaaaaaaa");
  });

  it("says a hand-made profile goes to the backup first", () => {
    const hand = `profile ${NAME} ${BINARY} flags=(unconfined) {\n  userns,\n}\n`;
    const report = text(apparmorReport(BINARY, hand, NONE, true, backupFor));
    expect(report).toContain("its text differs");
    expect(report).toContain(`is copied to ${BACKUP} before it is replaced`);
    expect(report).toContain(`cp ${FILE} '${BACKUP}'`);
    expect(report).not.toContain("Install it with --apparmor");
  });

  it("makes no backup of a profile the helper made", () => {
    const report = text(apparmorReport(BINARY, apparmorProfile(OLD_BINARY), NONE, true, backupFor));
    expect(report).not.toContain("copied");
    expect(report).not.toContain("mkdir -p");
  });

  it("has nothing to install when the file is the profile", () => {
    const report = text(apparmorReport(BINARY, apparmorProfile(BINARY), NONE, false, backupFor));
    expect(report).toContain("up to date");
    expect(report).not.toContain("sudo");
  });
});

describe("installCommands", () => {
  const write = `printf '%s\\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' 'profile ${NAME} ${BINARY} flags=(unconfined) {' '  userns,' '' '  # Local rules that survive a new run of this helper.' '  include if exists <local/${NAME}>' '}' | sudo tee ${FILE} > /dev/null`;

  it("writes the profile and loads it, as two sudo commands", () => {
    expect(installCommands(BINARY)).toEqual([write, `sudo apparmor_parser -r ${FILE}`]);
  });

  it("copies an existing profile into the user's folder first, without sudo", () => {
    const commands = installCommands(BINARY, BACKUP);
    expect(commands[0]).toBe(`mkdir -p '/home/u/.local/state/tokama/apparmor' && cp ${FILE} '${BACKUP}'`);
    expect(commands).toHaveLength(3);
  });

  it("quotes a quote in the home path", () => {
    expect(installCommands(BINARY, "/home/o'neil/b")[0]).toContain(`'/home/o'\\''neil/b'`);
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});

describe("backups and failures", () => {
  const now = new Date("2026-11-29T23:30:00Z");

  it("keeps the backup in the user's own state folder, never in /etc/apparmor.d, named after the time to the millisecond", () => {
    expect(backupFile(now, "/home/u", NAME)).toBe(BACKUP);
  });

  it("tells a stop by a signal from an exit code and a spawn error", () => {
    expect(failure("sudo tee x", { status: null, signal: "SIGINT" })).toBe("sudo tee x stopped (SIGINT).");
    expect(failure("sudo tee x", { status: 1, signal: null })).toBe("sudo tee x failed (exit 1).");
    expect(failure("sudo tee x", { status: null, signal: null, error: new Error("spawn sudo ENOENT") })).toBe("sudo tee x failed (spawn sudo ENOENT).");
  });

  it("says the file stays after a parser failure and how to undo it", () => {
    expect(restoreHint(FILE, undefined)).toBe(`${FILE} stays and is loaded at boot. To undo: sudo rm ${FILE}`);
    expect(restoreHint(FILE, BACKUP)).toContain(`sudo cp '${BACKUP}' ${FILE} && sudo apparmor_parser -r ${FILE}`);
  });
});

describe("electronBinary", () => {
  it("finds dist/electron of the electron package and resolves the links of a pnpm layout", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tk-electron-")));
    try {
      const store = join(root, "node_modules", ".pnpm", "electron@1.0.0", "node_modules", "electron");
      mkdirSync(join(store, "dist"), { recursive: true });
      writeFileSync(join(store, "package.json"), '{"name":"electron","version":"1.0.0"}');
      writeFileSync(join(store, "dist", "electron"), "");
      const app = join(root, "apps", "desktop");
      mkdirSync(join(app, "node_modules"), { recursive: true });
      writeFileSync(join(app, "package.json"), "{}");
      symlinkSync(store, join(app, "node_modules", "electron"));
      expect(electronBinary(app)).toBe(join(store, "dist", "electron"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says to run pnpm install when the binary is not downloaded", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tk-electron-")));
    try {
      const pkg = join(root, "node_modules", "electron");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), '{"name":"electron"}');
      writeFileSync(join(root, "package.json"), "{}");
      expect(() => electronBinary(root)).toThrow(/Run pnpm install first/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
