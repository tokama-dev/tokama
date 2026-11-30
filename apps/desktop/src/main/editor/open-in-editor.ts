// "Open in your editor" on the diff, the result card and the Workflows page. The window names a
// file by item and repo-relative path, and an editor by the id of a row this module listed; it never
// sends a path or a command. The main process asks the engine for the folder of the item's files
// (the worktree, or the repo's checkout after a merge) with a query its window may not send, opens
// only a file that is really inside it, and starts the editor with that path as one argument and
// no shell. The editor is the one the user chose in the picker. Until they chose: `$VISUAL`, then
// `$EDITOR` (an editor that needs a terminal is skipped), then the system's text editor, never the
// app the system keeps for the file's type.
import type { QueryReply } from "@tokama/client";
import { parseQuery, type Launch, type QueryType, type Result } from "@tokama/core";
import { lstatSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import type { EditorChoices, EditorOption, OpenInEditorResult } from "../../shared/bridge.js";
import type { EditorChoice } from "../../shared/desktop-state.js";
import type { DesktopStore } from "../desktop-store.js";
import { appName, commandName, type EnvCommand, needsTerminal, parseEnvCommand } from "./editors.js";
import type { EditorPlatform } from "./platform.js";

export interface EditorServiceDeps {
  /** The system's part; undefined where there is none (Windows): only the system's own app is offered. */
  readonly platform: EditorPlatform | undefined;
  readonly store: Pick<DesktopStore, "get" | "update">;
  /** The environment an editor starts with: the app's own, with the PATH of the user's login shell. */
  readonly env: () => Promise<Readonly<Record<string, string | undefined>>>;
  /** The full path of a program: found on `path`, or checked when `program` is already a full path. */
  readonly resolveProgram: (program: string, path: string | undefined) => string | undefined;
  /** Sends a query to the engine, main-only ones included. */
  readonly query: (input: unknown) => Promise<QueryReply<QueryType>>;
  /** The kernel's `launchDetached`. */
  readonly launch: (launch: Launch) => Promise<Result<null, { readonly message: string }>>;
  /** Electron's `shell.openPath`: resolves to an error message, or "" when the file opened. Used only where the system has no part (Windows). */
  readonly openPath: (path: string) => Promise<string>;
  /** Electron's `shell.showItemInFolder`: shows the file in the file manager, for a system with no text editor to start. */
  readonly reveal: (path: string) => void;
  /** The native Choose an app dialog: the path picked, or undefined when it was cancelled. */
  readonly chooseApp: (chooser: EditorPlatform["chooser"]) => Promise<string | undefined>;
}

export interface EditorService {
  /** The picker's rows and what is chosen now. */
  choices(): Promise<EditorChoices>;
  /** Opens a file of an item, or its folder, in the editor of `input.choice` or the remembered one. `input` comes from the renderer. */
  open(input: unknown): Promise<OpenInEditorResult>;
  /** Opens a file Tokama checked itself, in the remembered editor, or the first one found; resolves to "" or why not. */
  openFile(path: string): Promise<string>;
}

const MAX_PATH = 4096;

/** The real path to open inside `root`, or why the file may not be opened. `rel` is the repo-relative path; absent: the folder itself. */
export function openableTreePath(root: string, rel: string | undefined, where: string): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } {
  const refuse = (why: string) => ({ ok: false as const, message: `Tokama does not open ${rel === undefined ? "this folder" : basename(rel) || "this file"}: ${why}.` });
  const segments = rel?.split("/");
  if (rel !== undefined) {
    if (rel === "" || rel.length > MAX_PATH || rel.includes("\0") || isAbsolute(rel)) return refuse("its path is not a plain path in the repo");
    if (segments?.some((segment) => segment === "" || segment === "." || segment === "..")) return refuse("its path is not a plain path in the repo");
  }
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(segments === undefined ? root : join(root, ...segments));
  } catch {
    return refuse(`it is not in the ${where}`);
  }
  if (segments === undefined) return lstatSync(real).isDirectory() ? { ok: true, path: real } : refuse("it is not a folder");
  const inside = relative(realRoot, real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return refuse("it is outside the repo");
  try {
    if (!lstatSync(real).isFile()) return refuse("it is not a file");
  } catch {
    return refuse(`it is not in the ${where}`);
  }
  return { ok: true, path: real };
}

/** File types the system runs or installs when it "opens" them, instead of showing them. */
const SYSTEM_RUNS = new Set([
  ".command", ".terminal", ".tool", ".app", ".pkg", ".mpkg", ".dmg", ".scpt", ".scptd", ".workflow", ".action", ".jar",
  ".desktop", ".appimage", ".run", ".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".lnk", ".url", ".webloc", ".inetloc", ".fileloc",
  ".sh", ".bash", ".zsh", ".csh", ".ksh", ".fish",
  ".py", ".pyw", ".pl", ".rb", ".php", ".lua", ".tcl", ".jnlp", ".shortcut", ".osax", ".html", ".htm", ".xhtml", ".svg",
]);

/** Programs that open a file with whatever app the system keeps for its type: the system's own app under another name. */
const SYSTEM_OPENERS = new Set(["open", "xdg-open", "gio", "gio-launch-desktop", "gnome-open", "kde-open", "kde-open5", "kde-open6", "exo-open", "mimeopen", "start", "explorer"]);

/**
 * Why the system's own app must not open `file`, or undefined. The system decides what "open"
 * means for a file: for a script, an app bundle or any file that can run, it may run it. The files
 * of an item are written by an agent, so only a file that cannot run goes to the system. An
 * editor the user picked only shows the file, so this applies to the system's app alone.
 */
export function systemOpenRefusal(file: string): string | undefined {
  const name = basename(file);
  try {
    const stat = lstatSync(file);
    if (stat.isDirectory() && !SYSTEM_RUNS.has(extname(name).toLowerCase())) return undefined;
    if (!SYSTEM_RUNS.has(extname(name).toLowerCase()) && (stat.mode & 0o111) === 0) return undefined;
  } catch {
    return `The system's app is not used for ${name}: it could not be read.`;
  }
  return `The system's app is not used for ${name}: the system may run this kind of file instead of showing it.`;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The editor `$VISUAL` or `$EDITOR` names, when it can be started here. */
interface EnvEditor {
  readonly via: "VISUAL" | "EDITOR";
  readonly value: string;
  readonly command: EnvCommand;
  readonly program: string;
}

export function editorService(deps: EditorServiceDeps): EditorService {
  const envEditor = (env: Env): EnvEditor | undefined => {
    for (const via of ["VISUAL", "EDITOR"] as const) {
      const value = env[via]?.trim() ?? "";
      const command = parseEnvCommand(value);
      if (command === undefined || needsTerminal(command)) continue;
      const program = deps.resolveProgram(command.program, env["PATH"]);
      if (program !== undefined) return { via, value, command, program };
    }
    return undefined;
  };

  /** What can be picked now, in the order the picker lists it. */
  const situation = (env: Env) => {
    const fromEnv = envEditor(env);
    const installed = deps.platform?.installed(env["PATH"]) ?? [];
    const saved = deps.store.get().editor;
    const custom = saved?.kind === "custom" && deps.platform?.acceptsApp(saved.path) === true ? saved.path : undefined;
    const options: EditorOption[] = [
      ...(fromEnv === undefined ? [] : [{ id: "env", kind: "env" as const, label: fromEnv.value, via: fromEnv.via }]),
      { id: "system", kind: "system", label: "" },
      ...installed.map((editor) => ({ id: `found:${editor.id}`, kind: "found" as const, label: editor.name })),
      ...(custom === undefined ? [] : [{ id: "custom", kind: "custom" as const, label: appName(custom) }]),
      ...(deps.platform === undefined ? [] : [{ id: "choose", kind: "choose" as const, label: "" }]),
    ];
    const rememberedId = saved === undefined ? undefined : saved.kind === "found" ? `found:${saved.id}` : saved.kind;
    const remembered = options.find((option) => option.id === rememberedId);
    return { env: fromEnv, installed, custom, options, remembered, selected: remembered?.id ?? (fromEnv === undefined ? "system" : "env") };
  };

  const nameOf = (option: EditorOption | undefined, fromEnv: EnvEditor | undefined): string | undefined =>
    option === undefined || option.kind === "system" || option.kind === "choose" ? undefined : option.kind === "env" && fromEnv !== undefined ? commandName(fromEnv.command) : option.label;

  type Started = { readonly ok: true; readonly remember?: EditorChoice } | { readonly ok: false; readonly message: string; readonly cancelled?: true };

  const run = async (name: string, launch: Launch): Promise<Started | undefined> => {
    const result = await deps.launch(launch);
    return result.ok ? undefined : { ok: false, message: `${name} did not start: ${basename(launch.command)}: ${result.error.message}.` };
  };

  /** Starts the editor of row `id` on `file`. */
  const start = async (id: string, file: string, env: Env, now: ReturnType<typeof situation>): Promise<Started> => {
    const option = now.options.find((candidate) => candidate.id === id);
    if (option === undefined) return { ok: false, message: "That editor is not on this computer any more." };
    const launchEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const name = nameOf(option, now.env) ?? "The system's app";
    if (option.kind === "system") {
      const refusal = systemOpenRefusal(file);
      if (refusal !== undefined) return { ok: false, message: refusal };
      // Never the app the system keeps for the file's type: a file's own attributes can choose it.
      if (deps.platform === undefined) {
        const failure = await deps.openPath(file);
        return failure === "" ? { ok: true, remember: { kind: "system" } } : { ok: false, message: `The file did not open: ${failure}` };
      }
      const text = await deps.platform.systemText(file, env["PATH"]);
      if (text === undefined) {
        deps.reveal(file);
        return { ok: true, remember: { kind: "system" } };
      }
      const failed = await run(name, { ...text, env: launchEnv });
      return failed ?? { ok: true, remember: { kind: "system" } };
    }
    if (option.kind === "env" && now.env !== undefined) {
      const opener = SYSTEM_OPENERS.has(basename(now.env.program)) ? systemOpenRefusal(file) : undefined;
      if (opener !== undefined) return { ok: false, message: opener };
      const failed = await run(name, { command: now.env.program, args: [...now.env.command.args, file], env: launchEnv });
      return failed ?? { ok: true, remember: { kind: "env" } };
    }
    if (deps.platform === undefined) return { ok: false, message: "This system has no editor to start." };
    if (option.kind === "found") {
      const editor = now.installed.find((candidate) => `found:${candidate.id}` === id);
      if (editor === undefined) return { ok: false, message: "That editor is not on this computer any more." };
      const failed = await run(name, { ...deps.platform.start(editor.target, file), env: launchEnv });
      return failed ?? { ok: true, remember: { kind: "found", id: editor.id } };
    }
    let app = option.kind === "custom" ? now.custom : undefined;
    if (option.kind === "choose") {
      app = await deps.chooseApp(deps.platform.chooser);
      if (app === undefined) return { ok: false, message: "", cancelled: true };
      if (!deps.platform.acceptsApp(app)) return { ok: false, message: `${basename(app)} is not an app Tokama can start.` };
    }
    if (app === undefined) return { ok: false, message: "That editor is not on this computer any more." };
    const opener = SYSTEM_OPENERS.has(basename(app)) ? systemOpenRefusal(file) : undefined;
    if (opener !== undefined) return { ok: false, message: opener };
    const failed = await run(appName(app), { ...deps.platform.start(app, file), env: launchEnv });
    return failed ?? { ok: true, remember: { kind: "custom", path: app } };
  };

  return {
    async choices() {
      const now = situation(await deps.env());
      const name = nameOf(now.remembered, now.env);
      return { options: now.options, selected: now.selected, remembered: now.remembered !== undefined, ...(name === undefined ? {} : { name }) };
    },

    async open(input) {
      if (typeof input !== "object" || input === null) return { ok: false, message: "No file was named." };
      const { itemId, path, choice } = input as { itemId?: unknown; path?: unknown; choice?: unknown };
      const query = parseQuery({ type: "item_tree_path", itemId });
      if (!query.ok || query.value.type !== "item_tree_path") return { ok: false, message: "No file was named." };
      if ((path !== undefined && typeof path !== "string") || (choice !== undefined && typeof choice !== "string")) return { ok: false, message: "No file was named." };
      const reply = await deps.query(query.value);
      if (!reply.ok) return { ok: false, message: reply.error.message };
      const tree = reply.data as { path?: unknown; where?: unknown };
      if (typeof tree.path !== "string") return { ok: false, message: "The files of this item are not on this machine." };
      // Only the merged card opens a folder, and only the user's own checkout: an item's worktree holds what an agent wrote.
      if (path === undefined && tree.where !== "checkout") return { ok: false, message: "Tokama opens the folder of a merged item only." };
      const checked = openableTreePath(tree.path, path, tree.where === "checkout" ? "checkout" : "worktree");
      if (!checked.ok) return checked;
      const env = await deps.env();
      const now = situation(env);
      const wanted = choice ?? (now.remembered === undefined ? undefined : now.selected);
      if (wanted === undefined) return { ok: false, message: "No editor is chosen yet." };
      const started = await start(wanted, checked.path, env, now);
      if (!started.ok) return started;
      // A choice sticks only after the editor started.
      const remember = started.remember;
      if (choice !== undefined && remember !== undefined) deps.store.update((state) => ({ ...state, editor: remember }));
      return { ok: true };
    },

    async openFile(file) {
      const env = await deps.env();
      const now = situation(env);
      const started = await start(now.selected, file, env, now);
      return started.ok ? "" : started.message;
    },
  };
}
