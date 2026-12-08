// What the desktop app remembers on this machine: the window, the panel widths and a few view
// choices. The main process keeps it in `~/.tokama/desktop.json`; the renderer gets it at start
// and sends back changes to its own part. Pure: no files, no Electron. Reading is forgiving, so
// a file from an older version, a hand edit or a broken write never stops the app: every field
// that is not valid falls back to its default.
import type { AiCliId } from "@tokama/core";
import { isVersion } from "./whats-new.js";

/** The AI tools the Insights filter can remember; a file naming another tool falls back to All. */
export const USAGE_TOOLS = ["claude-code", "codex-cli", "ollama"] as const satisfies readonly AiCliId[];

/** Panel widths in px: where an edge may go, and where a double-click resets it. */
export const SIDEBAR_WIDTH = { min: 200, max: 360, default: 264 } as const;
export const DRAWER_WIDTH = { min: 340, max: 640, default: 420 } as const;
/** The icon rail never resizes. */
export const RAIL_WIDTH = 60;
/** The main area never gets narrower than this: the drawer gives way first, then the sidebar, then the drawer floats. */
export const MAIN_MIN_WIDTH = 420;

export const SECTIONS = ["workflows", "repos"] as const;
export type SectionName = (typeof SECTIONS)[number];
export const STATUS_FILTERS = ["active", "needs", "done", "failed", "all"] as const;
export const RANGES = ["today", "7d", "30d", "all"] as const;

export type LastView = { readonly kind: "all" | "norepo" } | { readonly kind: "workflow" | "repo"; readonly id: string };
export interface LastFilter {
  readonly status: (typeof STATUS_FILTERS)[number];
  readonly range: (typeof RANGES)[number];
}

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** How one kind of notification reaches the user: a banner with a sound, a banner alone, a sound alone, or nothing. */
export const NOTE_MODES = ["both", "banner", "sound", "off"] as const;
export type NoteMode = (typeof NOTE_MODES)[number];
/** Which sounds play: the ones Tokama ships, or the system's own. A file saved by an older version calls the second one "macos"; reading maps that name. */
export const SOUND_SETS = ["tokama", "system"] as const;
export type SoundSet = (typeof SOUND_SETS)[number];
export const NOTE_KINDS = ["needsYou", "finished", "failed"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
/** The sounds the app can play: one per kind of notification, and the call of the Tokay in About. */
export const SOUND_NAMES = ["needsYou", "finished", "failed", "tokayCall"] as const;
export type SoundName = (typeof SOUND_NAMES)[number];

/** How each kind of desktop notification reaches the user, and which sounds play. */
export interface NotificationSettings {
  readonly needsYou: NoteMode;
  readonly finished: NoteMode;
  readonly failed: NoteMode;
  readonly sounds: SoundSet;
}

/** The release notes still to show, each by the version of its note: the card (a release with highlights) and the "Updated to" chip (fixes only, or security). Set when the app starts after an update; cleared when the user closes the card or the chip first shows. */
export interface WhatsNewDue {
  readonly card?: string;
  readonly chip?: string;
}

/**
 * Where "While you were away" stands on this machine, all epoch ms. `seenUntil`: what ended or
 * asked before it was shown or dismissed. `leftAt`: when the user went away, until they are back.
 * `due`: they were away 15 minutes or more and have not pressed Got it. `backAt`: when they came back, while due.
 */
export interface AwayState {
  readonly seenUntil: number;
  readonly leftAt?: number;
  readonly due: boolean;
  readonly backAt?: number;
}

/** What the window knows of it: no `leftAt`. */
export type AwayInfo = Omit<AwayState, "leftAt">;

/** Where the "Get started" checklist stands on this machine. */
export interface GetStartedState {
  /** The first item has started (or the user had items already): the checklist no longer takes the place of the empty board. */
  readonly done: boolean;
  /** The "Setup done" line was closed (or never shows, for a user who had items already). */
  readonly lineClosed: boolean;
  /** The first item the user started; the line stays until it ends, and its text shows in step 4. */
  readonly firstItemId?: string;
}

/**
 * The editor "Open in your editor" uses, as the user chose it: the one named by `$VISUAL` or
 * `$EDITOR`, what the system opens the file type with, one of the editors Tokama knows (by its
 * id in the main process's list), or an app the user picked with Choose an app.
 */
export type EditorChoice =
  | { readonly kind: "env" }
  | { readonly kind: "system" }
  | { readonly kind: "found"; readonly id: string }
  | { readonly kind: "custom"; readonly path: string };

export interface DesktopState {
  readonly window: {
    /** The window's normal (not maximized) bounds; absent until the window has been placed once. */
    readonly bounds?: WindowBounds;
    readonly maximized: boolean;
    readonly fullscreen: boolean;
  };
  readonly sidebar: { readonly width: number; readonly collapsed: boolean };
  readonly drawer: { readonly width: number };
  readonly collapsedSections: readonly SectionName[];
  readonly lastView: LastView;
  /** The status filter and range of `lastView`. */
  readonly lastFilter: LastFilter;
  readonly getStarted: GetStartedState;
  /** The work list's group "Stopped · still on disk" is closed to one line; absent: open. */
  readonly stoppedClosed?: true;
  /** The AI tool the Insights Usage tab is filtered to; absent: all tools. */
  readonly usageTool?: AiCliId;
  /** The cloud AI tools the user agreed to send a folder's file names and build files to, once each, from the repo dialog; absent: none. */
  readonly helperConsent?: readonly AiCliId[];
  /** The repos whose last Start with the New work switch "Commit by itself when the checks pass" had it on; a repo not listed starts with it off. */
  readonly commitByItself?: readonly string[];
  /** The repo folder chosen last in the Add repo picker. */
  readonly lastRepoFolder?: string;
  /** The editor chosen in the "Open in your editor" picker; the main process owns it. Absent: none chosen yet. */
  readonly editor?: EditorChoice;
  readonly notifications: NotificationSettings;
  /** True once a banner has told the user where to change how Tokama notifies them; the main process sets it. */
  readonly notificationHintShown: boolean;
  /** After a crash, the next start asks to send a report; false after "Don't ask again". */
  readonly askAfterCrash: boolean;
  /** The newest version of the app that has run; the main process sets it at each start. Absent in a file an older version wrote. */
  readonly lastRunVersion?: string;
  /** The release notes not yet shown; the main process owns it. */
  readonly whatsNewDue?: WhatsNewDue;
  /** The "While you were away" strip; the main process owns it. Absent until the first start. */
  readonly away?: AwayState;
}

/** What the renderer may change; the window, the repo folder, the crash prompt and the release notes shown belong to the main process. */
export type LayoutPatch = Partial<Pick<DesktopState, "sidebar" | "drawer" | "collapsedSections" | "lastView" | "lastFilter" | "getStarted">> & {
  /** True closes the group of stopped items still on disk; false opens it. */
  readonly stoppedClosed?: boolean;
  /** `undefined` says all tools. */
  readonly usageTool?: AiCliId | undefined;
  /** The whole list of tools the user agreed to send to. */
  readonly helperConsent?: readonly AiCliId[];
  /** The whole list of repos whose switch was on at their last Start. */
  readonly commitByItself?: readonly string[];
};
/** The keys of a layout patch the main process accepts. */
const LAYOUT_KEYS = ["sidebar", "drawer", "collapsedSections", "lastView", "lastFilter", "getStarted", "stoppedClosed", "usageTool", "helperConsent", "commitByItself"] as const;
/** The most repos the remembered switch lists. */
export const MAX_REMEMBERED_REPOS = 200;

export const DEFAULT_DESKTOP_STATE: DesktopState = {
  window: { maximized: false, fullscreen: false },
  sidebar: { width: SIDEBAR_WIDTH.default, collapsed: false },
  drawer: { width: DRAWER_WIDTH.default },
  collapsedSections: [],
  lastView: { kind: "all" },
  lastFilter: { status: "active", range: "today" },
  getStarted: { done: false, lineClosed: false },
  notifications: { needsYou: "both", finished: "banner", failed: "both", sounds: "tokama" },
  notificationHintShown: false,
  askAfterCrash: true,
};

type Limits = { readonly min: number; readonly max: number };

/** `width` rounded and held inside `limits`. */
export const clampWidth = (width: number, limits: Limits): number => Math.min(limits.max, Math.max(limits.min, Math.round(width)));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined => list.find((entry) => entry === value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const MAX_TEXT = 512;

function width(value: unknown, limits: Limits & { readonly default: number }): number {
  return finite(value) ? clampWidth(value, limits) : limits.default;
}

function bounds(value: unknown): WindowBounds | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width: w, height: h } = value;
  if (!finite(x) || !finite(y) || !finite(w) || !finite(h) || w < 1 || h < 1) return undefined;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) };
}

function lastView(value: unknown): LastView {
  if (!isRecord(value)) return DEFAULT_DESKTOP_STATE.lastView;
  if (value["kind"] === "norepo") return { kind: "norepo" };
  if (value["kind"] === "workflow" || value["kind"] === "repo") {
    const id = value["id"];
    if (typeof id === "string" && id !== "" && id.length <= MAX_TEXT) return { kind: value["kind"], id };
  }
  return DEFAULT_DESKTOP_STATE.lastView;
}

function lastFilter(value: unknown): LastFilter {
  const record = isRecord(value) ? value : {};
  return {
    status: oneOf(STATUS_FILTERS, record["status"]) ?? DEFAULT_DESKTOP_STATE.lastFilter.status,
    range: oneOf(RANGES, record["range"]) ?? DEFAULT_DESKTOP_STATE.lastFilter.range,
  };
}

function getStarted(value: unknown): GetStartedState {
  const record = isRecord(value) ? value : {};
  const first = record["firstItemId"];
  return {
    done: record["done"] === true,
    lineClosed: record["lineClosed"] === true,
    ...(typeof first === "string" && first !== "" && first.length <= MAX_TEXT ? { firstItemId: first } : {}),
  };
}

/**
 * The notification settings in `value`. A kind saved as a mode is kept. A kind saved by an older
 * version as on or off becomes a mode: on with the one Sound switch on is Banner + sound, on
 * without it is Banner only, off is Off. Anything else falls back to the default of that field.
 */
function notifications(value: unknown): NotificationSettings {
  const record = isRecord(value) ? value : {};
  const defaults = DEFAULT_DESKTOP_STATE.notifications;
  const mode = (kind: NoteKind): NoteMode => {
    const saved = record[kind];
    if (typeof saved === "boolean") return !saved ? "off" : record["sound"] === true ? "both" : "banner";
    return oneOf(NOTE_MODES, saved) ?? defaults[kind];
  };
  const savedSounds = record["sounds"] === "macos" ? "system" : record["sounds"];
  return { needsYou: mode("needsYou"), finished: mode("finished"), failed: mode("failed"), sounds: oneOf(SOUND_SETS, savedSounds) ?? defaults.sounds };
}

/** Whether the notification hint counts as seen: as saved, or true for a file an older version wrote (a user who has used the app). */
function hintShown(root: Record<string, unknown>): boolean {
  if (typeof root["notificationHintShown"] === "boolean") return root["notificationHintShown"];
  const old = root["notifications"];
  return isRecord(old) && NOTE_KINDS.some((kind) => typeof old[kind] === "boolean");
}

/** The due versions in `value` that are valid; undefined when none is. */
function whatsNewDue(value: unknown): WhatsNewDue | undefined {
  if (!isRecord(value)) return undefined;
  const { card, chip } = value;
  if (!isVersion(card) && !isVersion(chip)) return undefined;
  return { ...(isVersion(card) ? { card } : {}), ...(isVersion(chip) ? { chip } : {}) };
}

/** The away state in `value`; undefined unless it has a valid `seenUntil`. */
function awayState(value: unknown): AwayState | undefined {
  if (!isRecord(value)) return undefined;
  const { seenUntil, leftAt, backAt } = value;
  const time = (at: unknown): at is number => finite(at) && at >= 0;
  if (!time(seenUntil)) return undefined;
  return { seenUntil, ...(time(leftAt) ? { leftAt } : {}), due: value["due"] === true, ...(time(backAt) ? { backAt } : {}) };
}

/** The repo ids in `value`: distinct words, as many as the state keeps; undefined when none is valid. */
function repoIdList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = [...new Set(value.filter((id): id is string => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/.test(id)))].slice(0, MAX_REMEMBERED_REPOS);
  return ids.length === 0 ? undefined : ids;
}

/** The ids of the editors Tokama knows are short lowercase words. */
export const EDITOR_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The editor choice in `value`; undefined unless it is one of the four kinds with a valid detail. */
export function editorChoice(value: unknown): EditorChoice | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, id, path } = value;
  if (kind === "env" || kind === "system") return { kind };
  if (kind === "found" && typeof id === "string" && EDITOR_ID.test(id)) return { kind, id };
  if (kind === "custom" && typeof path === "string" && path !== "" && path.length <= MAX_TEXT && !path.includes("\0")) return { kind, path };
  return undefined;
}

/** The state in `input` (a parsed file or a renderer message), with every invalid field replaced by its default. */
export function parseDesktopState(input: unknown): DesktopState {
  const root = isRecord(input) ? input : {};
  const win = isRecord(root["window"]) ? root["window"] : {};
  const sidebar = isRecord(root["sidebar"]) ? root["sidebar"] : {};
  const drawer = isRecord(root["drawer"]) ? root["drawer"] : {};
  const sections = Array.isArray(root["collapsedSections"]) ? root["collapsedSections"] : [];
  const placed = bounds(win["bounds"]);
  const folder = root["lastRepoFolder"];
  const lastRun = root["lastRunVersion"];
  const due = whatsNewDue(root["whatsNewDue"]);
  const away = awayState(root["away"]);
  const editor = editorChoice(root["editor"]);
  const tool = oneOf(USAGE_TOOLS, root["usageTool"]);
  const consent: unknown = root["helperConsent"];
  const agreed = Array.isArray(consent) ? USAGE_TOOLS.filter((name) => consent.includes(name)) : [];
  const commitRepos = repoIdList(root["commitByItself"]);
  return {
    window: { ...(placed === undefined ? {} : { bounds: placed }), maximized: win["maximized"] === true, fullscreen: win["fullscreen"] === true },
    sidebar: { width: width(sidebar["width"], SIDEBAR_WIDTH), collapsed: sidebar["collapsed"] === true },
    drawer: { width: width(drawer["width"], DRAWER_WIDTH) },
    collapsedSections: SECTIONS.filter((name) => sections.includes(name)),
    lastView: lastView(root["lastView"]),
    lastFilter: lastFilter(root["lastFilter"]),
    getStarted: getStarted(root["getStarted"]),
    ...(root["stoppedClosed"] === true ? { stoppedClosed: true as const } : {}),
    ...(tool === undefined ? {} : { usageTool: tool }),
    ...(agreed.length === 0 ? {} : { helperConsent: agreed }),
    ...(commitRepos === undefined ? {} : { commitByItself: commitRepos }),
    notifications: notifications(root["notifications"]),
    notificationHintShown: hintShown(root),
    ...(typeof folder === "string" && folder !== "" && folder.length <= MAX_TEXT ? { lastRepoFolder: folder } : {}),
    ...(editor === undefined ? {} : { editor }),
    askAfterCrash: root["askAfterCrash"] !== false,
    ...(isVersion(lastRun) ? { lastRunVersion: lastRun } : {}),
    ...(due === undefined ? {} : { whatsNewDue: due }),
    ...(away === undefined ? {} : { away }),
  };
}

/** `state` with the parts of `patch` that are valid; anything else in the patch is ignored. */
export function applyLayoutPatch(state: DesktopState, patch: unknown): DesktopState {
  if (!isRecord(patch)) return state;
  const merged = parseDesktopState({ ...state, ...Object.fromEntries(LAYOUT_KEYS.filter((key) => key in patch).map((key) => [key, patch[key]])) });
  // The tool is set when the patch names a valid one, and dropped (all tools) when it names none; the group is closed only when the patch says true.
  const kept = Object.fromEntries(Object.entries(state).filter(([key]) => key !== "usageTool" && key !== "helperConsent" && key !== "stoppedClosed" && key !== "commitByItself")) as unknown as DesktopState;
  return {
    ...kept,
    sidebar: merged.sidebar,
    drawer: merged.drawer,
    collapsedSections: merged.collapsedSections,
    lastView: merged.lastView,
    lastFilter: merged.lastFilter,
    getStarted: merged.getStarted,
    ...(merged.stoppedClosed === true ? { stoppedClosed: true as const } : {}),
    ...(merged.usageTool === undefined ? {} : { usageTool: merged.usageTool }),
    ...(merged.helperConsent === undefined ? {} : { helperConsent: merged.helperConsent }),
    ...(merged.commitByItself === undefined ? {} : { commitByItself: merged.commitByItself }),
  };
}

/** `state` with the modes and sound set of `patch` that are valid; any other field or value is ignored. */
export function applyNotificationsPatch(state: DesktopState, patch: unknown): DesktopState {
  if (!isRecord(patch)) return state;
  const modes = NOTE_KINDS.filter((kind) => oneOf(NOTE_MODES, patch[kind]) !== undefined).map((kind) => [kind, patch[kind]]);
  const sounds = oneOf(SOUND_SETS, patch["sounds"]) === undefined ? [] : [["sounds", patch["sounds"]]];
  return { ...state, notifications: notifications({ ...state.notifications, ...Object.fromEntries([...modes, ...sounds]) }) };
}
