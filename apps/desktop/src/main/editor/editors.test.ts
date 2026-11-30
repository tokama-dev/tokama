import { describe, expect, it } from "vitest";
import { appName, commandName, knownEditor, KNOWN_EDITORS, needsTerminal, parseEnvCommand } from "./editors.js";

describe("parseEnvCommand", () => {
  it("splits a value on spaces: the first word is the program", () => {
    expect(parseEnvCommand("zed")).toEqual({ program: "zed", args: [] });
    expect(parseEnvCommand("  code   --wait ")).toEqual({ program: "code", args: ["--wait"] });
    expect(parseEnvCommand("/opt/ed/bin/ed -w")).toEqual({ program: "/opt/ed/bin/ed", args: ["-w"] });
  });

  it.each(["", "   ", undefined, 'code "--new window"', "code $HOME", "code; rm x", "code | cat", "`id`", "code ~/x", "a\\ b", "x".repeat(2000)])("gives no command for %j, which a shell would have to read", (value) => {
    expect(parseEnvCommand(value)).toBeUndefined();
  });
});

describe("needsTerminal", () => {
  it.each(["vim", "vi", "nvim", "nano", "micro", "hx", "/usr/bin/vim"])("is true for %s", (program) => {
    expect(needsTerminal({ program, args: [] })).toBe(true);
  });

  it("is true for emacs only when a flag puts it in the terminal", () => {
    expect(needsTerminal({ program: "emacs", args: ["-nw"] })).toBe(true);
    expect(needsTerminal({ program: "emacsclient", args: ["-t"] })).toBe(true);
    expect(needsTerminal({ program: "emacs", args: [] })).toBe(false);
    expect(needsTerminal({ program: "emacsclient", args: ["-c"] })).toBe(false);
  });

  it.each(["zed", "code", "subl", "gedit"])("is false for %s", (program) => {
    expect(needsTerminal({ program, args: ["--wait"] })).toBe(false);
  });
});

describe("names", () => {
  it("shows a known editor by its name and an unknown one by its program", () => {
    expect(commandName({ program: "zed", args: ["--wait"] })).toBe("Zed");
    expect(commandName({ program: "/usr/local/bin/code", args: [] })).toBe("Visual Studio Code");
    expect(commandName({ program: "/opt/tools/myedit", args: [] })).toBe("myedit");
    expect(appName("/Applications/Sublime Text.app")).toBe("Sublime Text");
    expect(appName("/usr/bin/gedit")).toBe("gedit");
  });

  it("lists each editor once, with an id the desktop file can hold", () => {
    expect(new Set(KNOWN_EDITORS.map((editor) => editor.id)).size).toBe(KNOWN_EDITORS.length);
    for (const editor of KNOWN_EDITORS) expect(editor.id).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    expect(knownEditor("zed")?.name).toBe("Zed");
    expect(knownEditor("nope")).toBeUndefined();
  });
});
