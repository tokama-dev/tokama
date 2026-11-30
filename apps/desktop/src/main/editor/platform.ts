// The part of "Open in your editor" that differs by system: which editors are installed, how one
// is started on a file, and what Choose an app accepts. macOS has app bundles, started with
// `open -a`; Linux has programs on the PATH. Windows has no implementation yet, so the picker
// there offers the system's own app only. Nothing here starts an editor: the program lookup, the
// file checks and the text editor lookup come in through `deps`, so it is tested with fakes.
import { createProcessRunner, findOnPath } from "@tokama/core";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { KNOWN_EDITORS } from "./editors.js";

export interface InstalledEditor {
  readonly id: string;
  readonly name: string;
  /** The app bundle on macOS, the program's full path on Linux. */
  readonly target: string;
}

export interface EditorPlatform {
  /** The known editors installed on this computer. `path` is the PATH to look in. */
  installed(path: string | undefined): readonly InstalledEditor[];
  /** The program and arguments that open `file` with `target`: an installed editor, or an app the user picked. */
  start(target: string, file: string): { readonly command: string; readonly args: readonly string[] };
  /**
   * The program and arguments that open `file` with the system's text editor, or undefined when
   * the system names none. Never the app the system keeps for the file's type: a file's own
   * attributes can choose that app, and an agent writes the file.
   */
  systemText(file: string, path: string | undefined): Promise<{ readonly command: string; readonly args: readonly string[] } | undefined>;
  /** Whether `path` may be the app a user picked: an `.app` folder on macOS, a runnable file on Linux. */
  acceptsApp(path: string): boolean;
  /** Where the Choose an app dialog opens, and what it lets the user pick. */
  readonly chooser: { readonly folder: string; readonly extensions?: readonly string[] };
}

export interface EditorPlatformDeps {
  readonly home: string;
  /** Whether `path` is a folder (an app bundle). */
  readonly isFolder: (path: string) => boolean;
  /** Whether `path` is a regular file the user may run. */
  readonly isProgram: (path: string) => boolean;
  /** The full path of the program `name` on `path`, or undefined. */
  readonly findProgram: (name: string, path: string | undefined) => string | undefined;
  /** The id of the desktop entry the system uses for text/plain (`gedit.desktop`), or undefined. */
  readonly textHandler: (path: string | undefined) => Promise<string | undefined>;
}

const OPEN = "/usr/bin/open";

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const isProgram = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The real file checks and PATH lookup for `editorPlatformFor`. */
export const systemEditorFiles = (home: string): EditorPlatformDeps => ({ home, isFolder, isProgram, findProgram: (name, path) => findOnPath(name, { PATH: path }), textHandler: (path) => textHandler(home, path) });

/** Asks `xdg-mime` for the desktop entry of text/plain; undefined when it is missing, fails or names none. */
async function textHandler(home: string, path: string | undefined): Promise<string | undefined> {
  const program = findOnPath("xdg-mime", { PATH: path });
  if (program === undefined) return undefined;
  let id = "";
  const result = await createProcessRunner().run({
    command: { argv: [program, "query", "default", "text/plain"] },
    cwd: home,
    ...(path === undefined ? {} : { env: { PATH: path } }),
    timeoutMs: 3000,
    stdout: { onLine: (line) => void (id ||= line.trim()) },
  });
  return result.kind === "finished" && result.exitCode === 0 && /^[A-Za-z0-9._-]+\.desktop$/.test(id) ? id : undefined;
}

/** The full path of an editor program: a bare name is looked up on `path`, a full path must itself be a program. */
export const resolveEditorProgram = (program: string, path: string | undefined): string | undefined =>
  program.includes("/") ? (isAbsolute(program) && isProgram(program) ? program : undefined) : findOnPath(program, { PATH: path });

/** The implementation for `platform`, or undefined where there is none (Windows). */
export function editorPlatformFor(platform: NodeJS.Platform, deps: EditorPlatformDeps): EditorPlatform | undefined {
  if (platform === "darwin") {
    const folders = ["/Applications", join(deps.home, "Applications")];
    return {
      installed: () =>
        KNOWN_EDITORS.flatMap((editor) => {
          const found = editor.macApp === undefined ? undefined : folders.map((folder) => join(folder, editor.macApp as string)).find((app) => deps.isFolder(app));
          return found === undefined ? [] : [{ id: editor.id, name: editor.name, target: found }];
        }),
      // `file` is a full path, so `open` cannot read it as an option.
      start: (target, file) => ({ command: OPEN, args: ["-a", target, file] }),
      // `-t` opens the default text editor, whatever the file's type or its own attributes say.
      systemText: async (file) => ({ command: OPEN, args: ["-t", file] }),
      acceptsApp: (path) => path.endsWith(".app") && deps.isFolder(path),
      chooser: { folder: "/Applications", extensions: ["app"] },
    };
  }
  if (platform === "linux") {
    return {
      installed: (path) =>
        KNOWN_EDITORS.flatMap((editor) => {
          const found = editor.programs?.flatMap((program) => deps.findProgram(program, path) ?? [])[0];
          return found === undefined ? [] : [{ id: editor.id, name: editor.name, target: found }];
        }),
      start: (target, file) => ({ command: target, args: [file] }),
      systemText: async (file, path) => {
        const entry = await deps.textHandler(path);
        const launcher = entry === undefined ? undefined : deps.findProgram("gtk-launch", path);
        return entry === undefined || launcher === undefined ? undefined : { command: launcher, args: [entry, file] };
      },
      acceptsApp: (path) => deps.isProgram(path),
      chooser: { folder: "/usr/bin" },
    };
  }
  return undefined;
}
