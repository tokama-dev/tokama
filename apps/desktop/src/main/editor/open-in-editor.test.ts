import type { Launch } from "@tokama/core";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DESKTOP_STATE, type DesktopState } from "../../shared/desktop-state.js";
import { editorService, openableTreePath, type EditorServiceDeps } from "./open-in-editor.js";
import { editorPlatformFor, type EditorPlatform } from "./platform.js";

const ITEM = "item_0b9f3c1e-6a2d-4f7b-9c1a-2e3d4f5a6b7c";
let tmp: string;
let root: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "tokama-editor-")));
  root = join(tmp, "worktree");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "format.js"), "x\n");
  writeFileSync(join(tmp, "secret.txt"), "s\n");
  symlinkSync(join(tmp, "secret.txt"), join(root, "src", "escape.js"));
  symlinkSync(join(root, "src", "format.js"), join(root, "src", "same.js"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("openableTreePath", () => {
  it("gives the real path of a regular file inside the folder, and of the folder itself", () => {
    expect(openableTreePath(root, "src/format.js", "worktree")).toEqual({ ok: true, path: join(root, "src", "format.js") });
    expect(openableTreePath(root, undefined, "worktree")).toEqual({ ok: true, path: root });
    // A link that stays inside the folder opens its target.
    expect(openableTreePath(root, "src/same.js", "worktree")).toEqual({ ok: true, path: join(root, "src", "format.js") });
  });

  it.each(["", "/etc/passwd", "../secret.txt", "src/../../secret.txt", "src//format.js", "./src/format.js", "src/format.js\0", "x".repeat(5000)])("refuses the path %j", (path) => {
    expect(openableTreePath(root, path, "worktree")).toMatchObject({ ok: false, message: expect.stringContaining("Tokama does not open") });
  });

  it("refuses a link that leaves the folder, a folder named as a file, and a file that is not there", () => {
    expect(openableTreePath(root, "src/escape.js", "worktree")).toMatchObject({ ok: false, message: expect.stringContaining("outside the repo") });
    expect(openableTreePath(root, "src", "worktree")).toMatchObject({ ok: false, message: expect.stringContaining("not a file") });
    expect(openableTreePath(root, "src/gone.js", "checkout")).toMatchObject({ ok: false, message: "Tokama does not open gone.js: it is not in the checkout." });
  });
});

interface Setup {
  readonly service: ReturnType<typeof editorService>;
  readonly launches: Launch[];
  /** Files `shell.openPath` was given: never one, except where the system has no part. */
  readonly opened: string[];
  readonly revealed: string[];
  readonly state: () => DesktopState;
  readonly queries: unknown[];
}

function setup(options: { env?: Record<string, string>; platform?: NodeJS.Platform; apps?: string[]; saved?: DesktopState["editor"]; launchFails?: string; picked?: string; where?: "worktree" | "checkout"; textHandler?: string } = {}): Setup {
  const launches: Launch[] = [];
  const opened: string[] = [];
  const revealed: string[] = [];
  const queries: unknown[] = [];
  let state: DesktopState = { ...DEFAULT_DESKTOP_STATE, ...(options.saved === undefined ? {} : { editor: options.saved }) };
  const apps = options.apps ?? [];
  const programs = ["/bin/zed", "/bin/vim", "/usr/bin/code", "/usr/bin/gtk-launch", "/usr/bin/open", "/usr/bin/xdg-open", ...apps];
  const platform: EditorPlatform | undefined = editorPlatformFor(options.platform ?? "darwin", {
    home: "/Users/sam",
    isFolder: (path) => apps.includes(path),
    isProgram: (path) => programs.includes(path),
    findProgram: (name) => programs.find((path) => path.endsWith(`/${name}`)),
    textHandler: async () => options.textHandler,
  });
  const deps: EditorServiceDeps = {
    platform,
    store: { get: () => state, update: (change) => void (state = change(state)) },
    env: async () => ({ PATH: "/bin:/usr/bin", ...options.env }),
    resolveProgram: (program) => (program.startsWith("/") ? (programs.includes(program) ? program : undefined) : programs.find((path) => path.endsWith(`/${program}`))),
    query: async (input) => {
      queries.push(input);
      return { ok: true, data: { path: root, where: options.where ?? "worktree" } } as never;
    },
    launch: async (launch) => {
      launches.push(launch);
      return options.launchFails === undefined ? { ok: true, value: null } : { ok: false, error: { message: options.launchFails } };
    },
    openPath: async (path) => {
      opened.push(path);
      return "";
    },
    reveal: (path) => void revealed.push(path),
    chooseApp: async () => options.picked,
  };
  return { service: editorService(deps), launches, opened, revealed, state: () => state, queries };
}

describe("the picker's rows", () => {
  it("lists the editor from $VISUAL first, then the system's, the editors found, and Choose an app", async () => {
    const { service } = setup({ env: { VISUAL: "zed --wait", EDITOR: "vim" }, apps: ["/Applications/Zed.app"] });
    expect(await service.choices()).toEqual({
      options: [
        { id: "env", kind: "env", label: "zed --wait", via: "VISUAL" },
        { id: "system", kind: "system", label: "" },
        { id: "found:zed", kind: "found", label: "Zed" },
        { id: "choose", kind: "choose", label: "" },
      ],
      selected: "env",
      remembered: false,
    });
  });

  it("takes $EDITOR when $VISUAL is a terminal editor, and the system's app when both are", async () => {
    expect((await setup({ env: { VISUAL: "vim", EDITOR: "zed" } }).service.choices()).options[0]).toMatchObject({ id: "env", label: "zed", via: "EDITOR" });
    const none = await setup({ env: { VISUAL: "vim", EDITOR: "nano" } }).service.choices();
    expect(none.options.map((option) => option.id)).toEqual(["system", "choose"]);
    expect(none.selected).toBe("system");
  });

  it("skips a value that names no program on this computer, or that a shell would have to read", async () => {
    expect((await setup({ env: { VISUAL: "missing-editor", EDITOR: "zed" } }).service.choices()).options[0]).toMatchObject({ via: "EDITOR" });
    expect((await setup({ env: { VISUAL: 'zed "a b"' } }).service.choices()).selected).toBe("system");
  });

  it("offers no Choose an app where the system has no part", async () => {
    expect((await setup({ platform: "win32" }).service.choices()).options.map((option) => option.id)).toEqual(["system"]);
  });

  it("marks the remembered row and names the editor for the link; the system's app has no name", async () => {
    const found = await setup({ saved: { kind: "found", id: "zed" }, apps: ["/Applications/Zed.app"] }).service.choices();
    expect(found).toMatchObject({ selected: "found:zed", remembered: true, name: "Zed" });
    expect(await setup({ saved: { kind: "env" }, env: { VISUAL: "code --wait" } }).service.choices()).toMatchObject({ selected: "env", remembered: true, name: "Visual Studio Code" });
    const system = await setup({ saved: { kind: "system" } }).service.choices();
    expect(system).toMatchObject({ selected: "system", remembered: true });
    expect(system.name).toBeUndefined();
  });

  it("forgets a remembered editor that is not there any more, so the picker asks again", async () => {
    expect(await setup({ saved: { kind: "found", id: "zed" } }).service.choices()).toMatchObject({ remembered: false, selected: "system" });
    expect(await setup({ saved: { kind: "env" } }).service.choices()).toMatchObject({ remembered: false });
    expect(await setup({ saved: { kind: "custom", path: "/Applications/Gone.app" } }).service.choices()).toMatchObject({ remembered: false });
  });
});

describe("open", () => {
  const request = { itemId: ITEM, path: "src/format.js" };

  it("starts the chosen editor with the path as one argument, and remembers the choice after it started", async () => {
    const { service, launches, state, queries } = setup({ env: { VISUAL: "zed --wait" } });
    expect(await service.open({ ...request, choice: "env" })).toEqual({ ok: true });
    expect(queries).toEqual([{ type: "item_tree_path", itemId: ITEM }]);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ command: "/bin/zed", args: ["--wait", join(root, "src", "format.js")] });
    expect(launches[0]?.env["PATH"]).toBe("/bin:/usr/bin");
    expect(state().editor).toEqual({ kind: "env" });
  });

  it("opens straight in the remembered editor when no choice comes, and changes nothing", async () => {
    const { service, launches, state } = setup({ saved: { kind: "found", id: "zed" }, apps: ["/Applications/Zed.app"] });
    expect(await service.open(request)).toEqual({ ok: true });
    expect(launches[0]).toMatchObject({ command: "/usr/bin/open", args: ["-a", "/Applications/Zed.app", join(root, "src", "format.js")] });
    expect(state().editor).toEqual({ kind: "found", id: "zed" });
  });

  it("opens the folder when no path is named: the checkout after a merge", async () => {
    const { service, launches } = setup({ saved: { kind: "env" }, env: { EDITOR: "zed" }, where: "checkout" });
    expect(await service.open({ itemId: ITEM })).toEqual({ ok: true });
    expect(launches[0]?.args).toEqual([root]);
  });

  it("opens a worktree's folder never: only the checkout of a merged item, and a name that starts with two dots is a file", async () => {
    const { service, launches } = setup({ saved: { kind: "env" }, env: { EDITOR: "zed" } });
    expect(await service.open({ itemId: ITEM })).toEqual({ ok: false, message: "Tokama opens the folder of a merged item only." });
    expect(launches).toEqual([]);
    writeFileSync(join(root, "..env.sample"), "A=1\n");
    expect(await service.open({ itemId: ITEM, path: "..env.sample" })).toEqual({ ok: true });
    expect(launches[0]?.args).toEqual([join(root, "..env.sample")]);
  });

  it("opens with the system's text editor, not the app of the file's type, and remembers that", async () => {
    const { service, launches, opened, state } = setup();
    expect(await service.open({ ...request, choice: "system" })).toEqual({ ok: true });
    // `open -t` takes the text editor whatever the file's own attributes (the OpenWith xattr) say.
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ command: "/usr/bin/open", args: ["-t", join(root, "src", "format.js")] });
    expect(opened).toEqual([]);
    expect(state().editor).toEqual({ kind: "system" });
  });

  it.skipIf(process.platform !== "darwin")("a file that carries an OpenWith attribute for another app still goes to the text editor", async () => {
    const file = join(root, "notes.md");
    writeFileSync(file, "# notes\n");
    // The attribute LaunchServices reads to open this one file with another app (here, a path the file's author chose).
    execFileSync("/usr/bin/xattr", ["-w", "com.apple.LaunchServices.OpenWith", "bplist00-agent-chosen-app", file]);
    expect(execFileSync("/usr/bin/xattr", [file]).toString()).toContain("com.apple.LaunchServices.OpenWith");
    const { service, launches, opened } = setup();
    expect(await service.open({ itemId: ITEM, path: "notes.md", choice: "system" })).toEqual({ ok: true });
    expect(launches.map((launch) => [launch.command, ...launch.args])).toEqual([["/usr/bin/open", "-t", file]]);
    expect(opened).toEqual([]);
  });

  it("on Linux starts the desktop entry of text/plain with gtk-launch, and shows the file in its folder when there is none", async () => {
    const file = join(root, "src", "format.js");
    const handled = setup({ platform: "linux", textHandler: "gedit.desktop" });
    expect(await handled.service.open({ ...request, choice: "system" })).toEqual({ ok: true });
    expect(handled.launches[0]).toMatchObject({ command: "/usr/bin/gtk-launch", args: ["gedit.desktop", file] });
    expect(handled.opened).toEqual([]);
    const none = setup({ platform: "linux" });
    expect(await none.service.open({ ...request, choice: "system" })).toEqual({ ok: true });
    expect(none.launches).toEqual([]);
    expect(none.revealed).toEqual([file]);
    expect(none.opened).toEqual([]);
  });

  it("uses shell.openPath only where the system has no part (Windows), with the deny-list in front", async () => {
    const { service, opened, launches } = setup({ platform: "win32" });
    expect(await service.open({ ...request, choice: "system" })).toEqual({ ok: true });
    expect(opened).toEqual([join(root, "src", "format.js")]);
    expect(launches).toEqual([]);
  });

  it("applies the deny-list when the editor is itself a system opener: $VISUAL=open, or xdg-open picked", async () => {
    writeFileSync(join(root, "run.command"), "echo hi\n");
    const viaEnv = setup({ env: { VISUAL: "open -W" } });
    expect(await viaEnv.service.open({ itemId: ITEM, path: "run.command", choice: "env" })).toMatchObject({ ok: false, message: expect.stringContaining("not used for run.command") });
    expect(await viaEnv.service.open({ ...request, choice: "env" })).toEqual({ ok: true });
    expect(viaEnv.launches).toHaveLength(1);
    const picked = setup({ platform: "linux", picked: "/usr/bin/xdg-open" });
    expect(await picked.service.open({ itemId: ITEM, path: "run.command", choice: "choose" })).toMatchObject({ ok: false, message: expect.stringContaining("not used for run.command") });
    expect(picked.launches).toEqual([]);
  });

  it("never hands a file the system could run to the system's app: a script or a file with an execute bit", async () => {
    writeFileSync(join(root, "run.command"), "echo hi\n");
    writeFileSync(join(root, "tool"), "#!/bin/sh\n");
    chmodSync(join(root, "tool"), 0o755);
    writeFileSync(join(root, "build.py"), "print(1)\n");
    const { service, launches, state } = setup({ saved: { kind: "system" } });
    expect(await service.open({ itemId: ITEM, path: "build.py", choice: "system" })).toMatchObject({ ok: false, message: expect.stringContaining("not used for build.py") });
    expect(await service.open({ itemId: ITEM, path: "run.command", choice: "system" })).toEqual({ ok: false, message: "The system's app is not used for run.command: the system may run this kind of file instead of showing it." });
    expect(await service.open({ itemId: ITEM, path: "tool", choice: "system" })).toMatchObject({ ok: false, message: expect.stringContaining("not used for tool") });
    expect(launches).toEqual([]);
    expect(state().editor).toEqual({ kind: "system" });
    // A plain file goes to the system's text editor.
    expect(await service.open({ itemId: ITEM, path: "src/format.js", choice: "system" })).toEqual({ ok: true });
    expect(launches.map((launch) => launch.args)).toEqual([["-t", join(root, "src", "format.js")]]);
    // An editor the user picked only shows the file, so the same script goes to it.
    const withEditor = setup({ env: { VISUAL: "zed" } });
    expect(await withEditor.service.open({ itemId: ITEM, path: "run.command", choice: "env" })).toEqual({ ok: true });
    expect(withEditor.launches[0]?.args).toEqual([join(root, "run.command")]);
  });

  it("says why the editor did not start, leaves the remembered choice alone, and starts nothing else", async () => {
    const { service, launches, state } = setup({ env: { VISUAL: "zed" }, saved: { kind: "system" }, launchFails: "command not found" });
    expect(await service.open({ ...request, choice: "env" })).toEqual({ ok: false, message: "Zed did not start: zed: command not found." });
    expect(launches).toHaveLength(1);
    expect(state().editor).toEqual({ kind: "system" });
  });

  it("asks for a choice when none is remembered, and refuses an id that is not a row", async () => {
    const { service, launches } = setup({ env: { VISUAL: "zed" } });
    expect(await service.open(request)).toEqual({ ok: false, message: "No editor is chosen yet." });
    expect(await service.open({ ...request, choice: "found:nope" })).toMatchObject({ ok: false, message: "That editor is not on this computer any more." });
    // A command or a path from the window is no row.
    expect(await service.open({ ...request, choice: "/bin/sh" })).toMatchObject({ ok: false });
    expect(await service.open({ ...request, choice: "env; id" })).toMatchObject({ ok: false });
    expect(launches).toEqual([]);
  });

  it("starts nothing for a path that leaves the folder, or a request that is not valid", async () => {
    const { service, launches, opened } = setup({ saved: { kind: "system" } });
    expect(await service.open({ itemId: ITEM, path: "../secret.txt" })).toMatchObject({ ok: false });
    expect(await service.open({ itemId: ITEM, path: "src/escape.js" })).toMatchObject({ ok: false });
    expect(await service.open({ itemId: "../etc", path: "a" })).toEqual({ ok: false, message: "No file was named." });
    expect(await service.open({ itemId: ITEM, path: 5 })).toEqual({ ok: false, message: "No file was named." });
    expect(await service.open(null)).toEqual({ ok: false, message: "No file was named." });
    expect(launches).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("passes the engine's refusal on", async () => {
    const refusing = editorService({ ...setupDeps(), query: async () => ({ ok: false, error: { code: "not_found", message: "The worktree of this item is not there any more." } }) as never });
    expect(await refusing.open({ itemId: ITEM, path: "a" })).toEqual({ ok: false, message: "The worktree of this item is not there any more." });
  });

  describe("Choose an app", () => {
    it("starts the app the user picked, and remembers its path", async () => {
      const { service, launches, state } = setup({ apps: ["/Applications/Nova.app"], picked: "/Applications/Nova.app" });
      expect(await service.open({ ...request, choice: "choose" })).toEqual({ ok: true });
      expect(launches[0]).toMatchObject({ command: "/usr/bin/open", args: ["-a", "/Applications/Nova.app", join(root, "src", "format.js")] });
      expect(state().editor).toEqual({ kind: "custom", path: "/Applications/Nova.app" });
    });

    it("is cancelled, with nothing started or remembered, when the dialog closes without a pick", async () => {
      const { service, launches, state } = setup();
      expect(await service.open({ ...request, choice: "choose" })).toEqual({ ok: false, message: "", cancelled: true });
      expect(launches).toEqual([]);
      expect(state().editor).toBeUndefined();
    });

    it("refuses a pick that is not an app", async () => {
      const { service, launches } = setup({ picked: "/Applications/notes.txt" });
      expect(await service.open({ ...request, choice: "choose" })).toEqual({ ok: false, message: "notes.txt is not an app Tokama can start." });
      expect(launches).toEqual([]);
    });

    it("lists the remembered app and starts it again without the dialog", async () => {
      const { service, launches } = setup({ apps: ["/Applications/Nova.app"], saved: { kind: "custom", path: "/Applications/Nova.app" } });
      expect(await service.choices()).toMatchObject({ remembered: true, selected: "custom", name: "Nova" });
      expect(await service.open(request)).toEqual({ ok: true });
      expect(launches[0]?.args).toEqual(["-a", "/Applications/Nova.app", join(root, "src", "format.js")]);
    });
  });
});

describe("openFile (the Workflows page)", () => {
  it("opens in the remembered editor, else the first one found, and resolves to '' or the reason", async () => {
    const remembered = setup({ saved: { kind: "env" }, env: { VISUAL: "code" } });
    expect(await remembered.service.openFile("/work/a.yaml")).toBe("");
    expect(remembered.launches[0]).toMatchObject({ command: "/usr/bin/code", args: ["/work/a.yaml"] });

    const none = setup({ env: { EDITOR: "zed" } });
    expect(await none.service.openFile("/work/a.yaml")).toBe("");
    expect(none.launches[0]?.command).toBe("/bin/zed");

    const system = setup();
    const real = join(root, "src", "format.js");
    expect(await system.service.openFile(real)).toBe("");
    expect(system.launches[0]).toMatchObject({ command: "/usr/bin/open", args: ["-t", real] });

    const failing = setup({ env: { EDITOR: "zed" }, launchFails: "exited with code 1" });
    expect(await failing.service.openFile("/work/a.yaml")).toBe("Zed did not start: zed: exited with code 1.");
    expect(failing.state().editor).toBeUndefined();
  });
});

/** The deps of a default setup, for a test that swaps one. */
function setupDeps(): EditorServiceDeps {
  return {
    platform: undefined,
    store: { get: () => DEFAULT_DESKTOP_STATE, update: () => undefined },
    env: async () => ({}),
    resolveProgram: () => undefined,
    query: async () => ({ ok: true, data: { path: root, where: "worktree" } }) as never,
    launch: async () => ({ ok: true, value: null }),
    openPath: async () => "",
    reveal: () => undefined,
    chooseApp: async () => undefined,
  };
}
