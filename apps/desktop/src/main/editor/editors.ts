// What Tokama knows of editors, without touching the system: the editors it can find by name, how
// to read the `$VISUAL` or `$EDITOR` value, and which of those values need a terminal.
import { basename } from "node:path";

export interface KnownEditor {
  /** The id the app keeps in `desktop.json` and the picker sends back. */
  readonly id: string;
  readonly name: string;
  /** The app's folder name on macOS, under /Applications or ~/Applications. */
  readonly macApp?: string;
  /** The programs that start it on Linux, in the order they are tried. */
  readonly programs?: readonly string[];
}

/** The editors Tokama looks for. A new one is a row here: the platform code finds it by these names. */
export const KNOWN_EDITORS: readonly KnownEditor[] = [
  { id: "vscode", name: "Visual Studio Code", macApp: "Visual Studio Code.app", programs: ["code"] },
  { id: "cursor", name: "Cursor", macApp: "Cursor.app", programs: ["cursor"] },
  { id: "windsurf", name: "Windsurf", macApp: "Windsurf.app", programs: ["windsurf"] },
  { id: "zed", name: "Zed", macApp: "Zed.app", programs: ["zed", "zeditor"] },
  { id: "sublime", name: "Sublime Text", macApp: "Sublime Text.app", programs: ["subl"] },
  { id: "textmate", name: "TextMate", macApp: "TextMate.app" },
  { id: "bbedit", name: "BBEdit", macApp: "BBEdit.app" },
  { id: "nova", name: "Nova", macApp: "Nova.app" },
  { id: "gnome-text-editor", name: "Text Editor", programs: ["gnome-text-editor"] },
  { id: "gedit", name: "gedit", programs: ["gedit"] },
  { id: "kate", name: "Kate", programs: ["kate"] },
  { id: "xed", name: "Xed", programs: ["xed"] },
  { id: "geany", name: "Geany", programs: ["geany"] },
  { id: "mousepad", name: "Mousepad", programs: ["mousepad"] },
];

/** The editor with this id, or undefined. */
export const knownEditor = (id: string): KnownEditor | undefined => KNOWN_EDITORS.find((editor) => editor.id === id);

/** An editor command read from `$VISUAL` or `$EDITOR`: the program to find, and the arguments written after it. */
export interface EnvCommand {
  readonly program: string;
  readonly args: readonly string[];
}

/** Characters that would mean something to a shell. A value with one is not split here: no shell runs it. */
const SHELL_CHARACTERS = /["'\\$`|&;<>(){}*?!#~\n\r\0]/;

/**
 * The command in an environment value such as `zed` or `code --wait`: words split on spaces, the
 * first one the program. A value that needs a shell to read (quotes, `$`, pipes) or is empty gives undefined.
 */
export function parseEnvCommand(value: string | undefined): EnvCommand | undefined {
  if (value === undefined || value.length > 1024 || SHELL_CHARACTERS.test(value)) return undefined;
  const [program, ...args] = value.split(/\s+/).filter((word) => word !== "");
  return program === undefined ? undefined : { program, args };
}

/** Editors that draw in the terminal. Tokama has no terminal to give them. */
const TERMINAL_EDITORS: ReadonlySet<string> = new Set(["vi", "vim", "nvim", "view", "vimx", "lvim", "nvi", "nano", "pico", "micro", "hx", "helix", "kak", "joe", "jed", "ne", "ed", "mg", "vis", "emacs-nox"]);
/** Programs that are a window unless these flags put them in the terminal. */
const TERMINAL_FLAGS: ReadonlySet<string> = new Set(["-nw", "-t", "--tty", "--no-window-system"]);
const WINDOWED_UNLESS_FLAGGED: ReadonlySet<string> = new Set(["emacs", "emacsclient"]);

/** Whether the command needs a terminal to show its editor: `vim`, `nano`, `emacs -nw`. */
export function needsTerminal(command: EnvCommand): boolean {
  const name = basename(command.program);
  return TERMINAL_EDITORS.has(name) || (WINDOWED_UNLESS_FLAGGED.has(name) && command.args.some((arg) => TERMINAL_FLAGS.has(arg)));
}

/** The name the link shows for a command: "Zed" for `zed --wait`, the program's own name when Tokama does not know it. */
export function commandName(command: EnvCommand): string {
  const name = basename(command.program);
  return KNOWN_EDITORS.find((editor) => editor.programs?.includes(name))?.name ?? name;
}

/** An app's name from its path: "Sublime Text" for `/Applications/Sublime Text.app`, a program's file name otherwise. */
export const appName = (path: string): string => basename(path).replace(/\.app$/, "");
