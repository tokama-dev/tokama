import { describe, expect, it } from "vitest";
import { editorPlatformFor, type EditorPlatformDeps } from "./platform.js";

function deps(files: readonly string[], programs: Readonly<Record<string, string>> = {}, text?: string): EditorPlatformDeps {
  return {
    home: "/Users/sam",
    isFolder: (path) => files.includes(path),
    isProgram: (path) => files.includes(path),
    findProgram: (name, path) => (path === undefined ? undefined : programs[name]),
    textHandler: async () => text,
  };
}

describe("editorPlatformFor", () => {
  it("has none on Windows: only the system's own app is offered there", () => {
    expect(editorPlatformFor("win32", deps([]))).toBeUndefined();
  });

  describe("macOS", () => {
    const mac = editorPlatformFor("darwin", deps(["/Applications/Zed.app", "/Users/sam/Applications/Sublime Text.app", "/Applications/Notes.app"]))!;

    it("finds the known app bundles in /Applications and ~/Applications", () => {
      expect(mac.installed("/usr/bin")).toEqual([
        { id: "zed", name: "Zed", target: "/Applications/Zed.app" },
        { id: "sublime", name: "Sublime Text", target: "/Users/sam/Applications/Sublime Text.app" },
      ]);
    });

    it("starts an app with open -a and the file as its own argument", () => {
      expect(mac.start("/Applications/Zed.app", "/work/a b/$(x).js")).toEqual({ command: "/usr/bin/open", args: ["-a", "/Applications/Zed.app", "/work/a b/$(x).js"] });
    });

    it("opens the system's text editor with open -t", async () => {
      expect(await mac.systemText("/work/-x.md", "/usr/bin")).toEqual({ command: "/usr/bin/open", args: ["-t", "/work/-x.md"] });
    });

    it("accepts a picked .app folder and nothing else", () => {
      expect(mac.acceptsApp("/Applications/Zed.app")).toBe(true);
      expect(mac.acceptsApp("/Applications/Zed")).toBe(false);
      expect(mac.acceptsApp("/Applications/Missing.app")).toBe(false);
    });
  });

  describe("Linux", () => {
    const linux = editorPlatformFor("linux", deps(["/opt/tools/mine"], { code: "/usr/bin/code", zeditor: "/usr/bin/zeditor", gedit: "/usr/bin/gedit" }))!;

    it("finds the known programs on the PATH it is given, the first name of an editor that is there", () => {
      expect(linux.installed("/usr/bin")).toEqual([
        { id: "vscode", name: "Visual Studio Code", target: "/usr/bin/code" },
        { id: "zed", name: "Zed", target: "/usr/bin/zeditor" },
        { id: "gedit", name: "gedit", target: "/usr/bin/gedit" },
      ]);
      expect(linux.installed(undefined)).toEqual([]);
    });

    it("runs the program with the file as its one argument", () => {
      expect(linux.start("/usr/bin/code", "/work/-x.js")).toEqual({ command: "/usr/bin/code", args: ["/work/-x.js"] });
    });

    it("starts the desktop entry of text/plain with gtk-launch; none when there is no entry or no gtk-launch", async () => {
      const withEntry = editorPlatformFor("linux", deps([], { "gtk-launch": "/usr/bin/gtk-launch" }, "gedit.desktop"))!;
      expect(await withEntry.systemText("/work/a.md", "/usr/bin")).toEqual({ command: "/usr/bin/gtk-launch", args: ["gedit.desktop", "/work/a.md"] });
      expect(await editorPlatformFor("linux", deps([], { "gtk-launch": "/usr/bin/gtk-launch" }))!.systemText("/work/a.md", "/usr/bin")).toBeUndefined();
      expect(await editorPlatformFor("linux", deps([], {}, "gedit.desktop"))!.systemText("/work/a.md", "/usr/bin")).toBeUndefined();
    });

    it("accepts a picked program that can run", () => {
      expect(linux.acceptsApp("/opt/tools/mine")).toBe(true);
      expect(linux.acceptsApp("/opt/tools/other")).toBe(false);
    });
  });
});
