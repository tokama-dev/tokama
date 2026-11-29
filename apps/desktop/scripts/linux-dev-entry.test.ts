import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apparmorProfile, apparmorReport, applicationsDir, backupFile, devEntry, electronBinary, failure, installCommands, installedBinary, isSymlink, profileStatus } from "./linux-dev-entry.js";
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

describe("apparmorProfile", () => {
  it("attaches a user-namespace profile to the binary and leaves it unconfined otherwise", () => {
    expect(apparmorProfile(BINARY)).toBe(`abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile tokama-dev-electron ${BINARY} flags=(unconfined) {\n  userns,\n}\n`);
  });

  it.each([
    ["a relative path", "node_modules/electron/dist/electron"],
    ["a space", "/work/my tokama/electron"],
    ["a quote", "/work/it's/electron"],
    ["a glob", "/work/*/electron"],
    ["a brace", "/work/{a,b}/electron"],
    ["a newline", "/work/a\n}\nprofile x /bin/sh {"],
  ])("refuses a path with %s", (_name, path) => {
    expect(() => apparmorProfile(path)).toThrow(/cannot go into an AppArmor profile/);
  });
});

describe("installedBinary", () => {
  it("reads the path from a one-line profile, a multi-line one and a quoted path", () => {
    expect(installedBinary(apparmorProfile(BINARY))).toBe(BINARY);
    expect(installedBinary(`abi <abi/4.0>,\ninclude <tunables/global>\n\n# made by hand\nprofile tokama-dev-electron ${BINARY} flags=(unconfined) {\n  userns,\n}\n`)).toBe(BINARY);
    expect(installedBinary(`profile tokama-dev-electron "/work/a b/electron" {\n}\n`)).toBe("/work/a b/electron");
  });

  it("ignores a commented profile line and other profiles", () => {
    expect(installedBinary(`# profile tokama-dev-electron ${BINARY} {\nprofile other ${OLD_BINARY} {\n}\n`)).toBeUndefined();
  });
});

describe("profileStatus", () => {
  it("is missing without a file, current for this binary, stale for another one or for no path", () => {
    expect(profileStatus(undefined, BINARY)).toEqual({ kind: "missing" });
    expect(profileStatus(apparmorProfile(BINARY), BINARY)).toEqual({ kind: "current" });
    expect(profileStatus(apparmorProfile(OLD_BINARY), BINARY)).toEqual({ kind: "stale", installed: OLD_BINARY });
    expect(profileStatus("# empty\n", BINARY)).toEqual({ kind: "stale", installed: undefined });
  });
});

describe("apparmorReport", () => {
  const text = (lines: string[]): string => lines.join("\n");

  it("prints the profile and the install commands when none is installed", () => {
    const report = text(apparmorReport(BINARY, undefined));
    expect(report).toContain("is not installed");
    expect(report).toContain(apparmorProfile(BINARY).trimEnd());
    expect(report).toContain("sudo apparmor_parser -r /etc/apparmor.d/tokama-dev-electron");
    expect(report).toContain("--apparmor");
  });

  it("says the installed profile is for the old binary after an Electron upgrade", () => {
    const report = text(apparmorReport(BINARY, apparmorProfile(OLD_BINARY)));
    expect(report).toContain(`is for ${OLD_BINARY}, not this binary`);
    expect(report).toContain(apparmorProfile(BINARY).trimEnd());
  });

  it("offers a rewrite when a hand-made profile names this binary with other text", () => {
    expect(text(apparmorReport(BINARY, `profile tokama-dev-electron ${BINARY} flags=(unconfined) {\n  userns,\n}\n`))).toContain("its text differs");
  });

  it("has nothing to install when the file is the profile", () => {
    const report = text(apparmorReport(BINARY, apparmorProfile(BINARY)));
    expect(report).toContain("up to date");
    expect(report).not.toContain("sudo");
  });

  it("names the commands it runs, not the flag, when applying", () => {
    expect(text(apparmorReport(BINARY, undefined, true))).not.toContain("Install it with --apparmor");
  });
});

describe("installCommands", () => {
  const write = `printf '%s\\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' 'profile tokama-dev-electron ${BINARY} flags=(unconfined) {' '  userns,' '}' | sudo tee /etc/apparmor.d/tokama-dev-electron > /dev/null`;

  it("writes the profile and loads it, as two sudo commands", () => {
    expect(installCommands(apparmorProfile(BINARY))).toEqual([write, "sudo apparmor_parser -r /etc/apparmor.d/tokama-dev-electron"]);
  });

  it("copies an existing profile away first", () => {
    const commands = installCommands(apparmorProfile(BINARY), "/home/u/.local/state/tokama/apparmor/tokama-dev-electron.bak-2026-11-29");
    expect(commands[0]).toBe("mkdir -p '/home/u/.local/state/tokama/apparmor' && cp /etc/apparmor.d/tokama-dev-electron '/home/u/.local/state/tokama/apparmor/tokama-dev-electron.bak-2026-11-29'");
    expect(commands).toHaveLength(3);
  });
});

describe("backups and failures", () => {
  const now = new Date("2026-11-29T23:30:00Z");

  const backup = "/home/u/.local/state/tokama/apparmor/tokama-dev-electron.bak-2026-11-29";

  it("keeps the backup in the user's own state folder, never in /etc/apparmor.d, named after the date", () => {
    expect(backupFile(now, "/home/u")).toBe(backup);
  });

  it("says where an existing different profile goes, and nothing when none exists", () => {
    expect(apparmorReport(BINARY, "profile x /y {}\n", true, backup).join("\n")).toContain(`is copied to ${backup} before it is replaced`);
    const fresh = apparmorReport(BINARY, undefined, true, backup).join("\n");
    expect(fresh).not.toContain("copied");
    expect(fresh).not.toContain("cp /etc");
  });

  it("tells a stop by a signal from an exit code and a spawn error", () => {
    expect(failure("sudo tee x", { status: null, signal: "SIGINT" })).toBe("sudo tee x stopped (SIGINT).");
    expect(failure("sudo tee x", { status: 1, signal: null })).toBe("sudo tee x failed (exit 1).");
    expect(failure("sudo tee x", { status: null, signal: null, error: new Error("spawn sudo ENOENT") })).toBe("sudo tee x failed (spawn sudo ENOENT).");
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
