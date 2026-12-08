// A bridge over the test data for renderer tests: `setup` and `item` answer from it, and `board`
// (open items and counts) and `item_list` from it plus the items pushed since (a simple stand-in for the engine's index: group,
// end day, repo, workflow and a title search). Connection changes and events are pushed by hand
// inside React's act().
import type { BoardCount, ItemRecord } from "@tokama/core";
import { act } from "react";
import { vi } from "vitest";
import type { AboutInfo, BridgeEvent, ConnectionState, DiagnosticsLoad, DiagnosticsSaveResult, DiagnosticsSendResult, EditorChoices, EditorOption, OpenInEditorResult, OpenResult, SharingAnswerResult, SharingInfo, SharingSendResult, SharingStatus, ToolsPathInfo, TokamaBridge, WhatsNewInfo } from "../../shared/bridge.js";
import { type AwayInfo, DEFAULT_DESKTOP_STATE, type DesktopState } from "../../shared/desktop-state.js";
import type { InstallResult, UpdateState } from "../../shared/update.js";
import { bucketOf, isOpen, listDay, listTime } from "../model.js";
import { items, setup } from "./sample.js";

export type Reply = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

/** The rows the picker lists on a machine with `$VISUAL=zed` and Sublime Text installed. */
export const EDITOR_OPTIONS: readonly EditorOption[] = [
  { id: "env", kind: "env", label: "zed", via: "VISUAL" },
  { id: "system", kind: "system", label: "" },
  { id: "found:sublime", kind: "found", label: "Sublime Text" },
  { id: "choose", kind: "choose", label: "" },
];

export const ABOUT_INFO: AboutInfo = {
  app: { version: "1.2.3", built: "2026-11-24", commit: "85a75e3" },
  engine: { version: "1.2.3", apiVersion: 4, pid: 48211 },
  dataFolder: "~/.tokama",
  runtime: { electron: "45.4.1", node: "24.1.0" },
  platform: "macOS · arm64",
};

/** No release notes at all: what an app with an empty notes folder reports. */
export const NO_NOTES: WhatsNewInfo = { appVersion: ABOUT_INFO.app.version, notes: [] };

export const CONNECTED: ConnectionState = { status: "connected", engineId: "e-1" };

/** What an app remembers once setup is done: the Get started list neither shows nor leaves a line. */
export const SETUP_DONE: DesktopState = { ...DEFAULT_DESKTOP_STATE, getStarted: { done: true, lineClosed: true } };

export function fakeBridge(initial: ConnectionState, options: { boardItems?: ItemRecord[]; reply?: (query: { type: string }) => Reply | Promise<Reply> | undefined; commandReply?: (command: { type: string }) => Reply | Promise<Reply>; pickFolder?: () => Promise<string | null>; openWorkflowFile?: () => Promise<OpenResult>; showWorkflowFile?: () => Promise<OpenResult>; openAttemptFile?: () => Promise<OpenResult>; openReadCopy?: () => Promise<OpenResult>; about?: AboutInfo; toolsPath?: ToolsPathInfo; copyBuildInfo?: () => Promise<void>; showDataFolder?: () => Promise<OpenResult>; openNotices?: () => Promise<OpenResult>; desktopState?: DesktopState; loadDiagnostics?: () => Promise<DiagnosticsLoad>; sendDiagnostics?: (ids: readonly string[]) => Promise<DiagnosticsSendResult>; saveDiagnostics?: (ids: readonly string[]) => Promise<DiagnosticsSaveResult>; whatsNew?: WhatsNewInfo | (() => Promise<WhatsNewInfo>); update?: UpdateState; installUpdate?: () => Promise<InstallResult>; away?: AwayInfo; sharing?: SharingInfo; setSharing?: (answer: "share" | "dont_share", options?: { readonly forget?: boolean }) => Promise<SharingAnswerResult>; resetSupportId?: () => Promise<SharingAnswerResult>; sendSharingNow?: () => Promise<SharingSendResult>; includeEarlier?: () => Promise<SharingAnswerResult>; sharingStatus?: SharingStatus } = {}) {
  let connectionListener: ((state: ConnectionState) => void) | undefined;
  let openListener: ((itemId: string) => void) | undefined;
  let getStartedListener: (() => void) | undefined;
  // The update state the main process would hold; `setUpdate` changes it and tells the listeners.
  let updateState: UpdateState = options.update ?? { status: "idle" };
  const updateListeners = new Set<(state: UpdateState) => void>();
  // The away state the main process would hold; `setAway` changes it and tells the listeners, and Got it ends it.
  let awayState: AwayInfo = options.away ?? { seenUntil: 0, due: false };
  const awayListeners = new Set<(info: AwayInfo) => void>();
  // Every subscriber hears every event: the app and the open drawer both listen.
  const eventListeners = new Set<(event: BridgeEvent) => void>();
  const stops = { connection: vi.fn(), event: vi.fn() };
  const boardItems = options.boardItems ?? items;
  const listed = new Map(boardItems.map((item) => [item.id, item]));
  const query = vi.fn(async (q: { type: string; itemId?: string }): Promise<Reply> => {
    const custom = options.reply?.(q);
    if (custom) return custom;
    if (q.type === "setup") return { ok: true, data: setup };
    if (q.type === "board") return { ok: true, data: board([...listed.values()]) };
    if (q.type === "item_list") return { ok: true, data: itemList([...listed.values()], q as unknown as ListQuery) };
    if (q.type === "item_diff") return { ok: true, data: { kind: "none" } };
    const item = q.type === "item" ? boardItems.find((candidate) => candidate.id === q.itemId) : undefined;
    if (item) return { ok: true, data: { item } };
    return { ok: false, error: { code: "not_implemented", message: q.type } };
  });
  const bridge = {
    getConnection: vi.fn(async () => initial),
    retryConnection: vi.fn(async () => undefined),
    restartEngine: vi.fn(async () => undefined),
    onConnection: vi.fn((listener: (state: ConnectionState) => void) => {
      connectionListener = listener;
      return stops.connection;
    }),
    query,
    command: vi.fn(async (c: { type: string }): Promise<Reply> => options.commandReply?.(c) ?? { ok: false, error: { code: "not_implemented", message: c.type } }),
    pickFolder: vi.fn(options.pickFolder ?? (async () => null)),
    openWorkflowFile: vi.fn(options.openWorkflowFile ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    showWorkflowFile: vi.fn(options.showWorkflowFile ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    openAttemptFile: vi.fn(options.openAttemptFile ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    openReadCopy: vi.fn(options.openReadCopy ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    getEditors: vi.fn(async (): Promise<EditorChoices> => ({ options: EDITOR_OPTIONS, selected: "env", remembered: false })),
    openInEditor: vi.fn(async (): Promise<OpenInEditorResult> => ({ ok: true })),
    getToolsPath: vi.fn(async (): Promise<ToolsPathInfo> => options.toolsPath ?? { source: "inherited" }),
    getAboutInfo: vi.fn(async () => options.about ?? ABOUT_INFO),
    copyBuildInfo: vi.fn(options.copyBuildInfo ?? (async () => undefined)),
    showDataFolder: vi.fn(options.showDataFolder ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    openNotices: vi.fn(options.openNotices ?? (async (): Promise<OpenResult> => ({ ok: true }))),
    getDesktopState: vi.fn(async () => options.desktopState ?? DEFAULT_DESKTOP_STATE),
    saveLayout: vi.fn(async () => undefined),
    reportError: vi.fn(async () => undefined),
    countUsage: vi.fn(async () => undefined),
    saveNotifications: vi.fn(async () => undefined),
    playSound: vi.fn(async () => undefined),
    notificationStatus: vi.fn(async () => ({ blocked: false, canOpenSettings: true, soundPlayerMissing: false })),
    sendTestNotification: vi.fn(async () => undefined),
    openNotificationSettings: vi.fn(async () => undefined),
    setViewedItem: vi.fn(async () => undefined),
    onOpenItem: vi.fn((listener: (itemId: string) => void) => {
      openListener = listener;
      return () => {
        openListener = undefined;
      };
    }),
    onOpenGetStarted: vi.fn((listener: () => void) => {
      getStartedListener = listener;
      return () => {
        getStartedListener = undefined;
      };
    }),
    loadDiagnostics: vi.fn(options.loadDiagnostics ?? (async (): Promise<DiagnosticsLoad> => ({ ok: true, items: [] }))),
    sendDiagnostics: vi.fn(options.sendDiagnostics ?? (async (): Promise<DiagnosticsSendResult> => ({ ok: false, reason: "nothing", count: 0 }))),
    saveDiagnostics: vi.fn(options.saveDiagnostics ?? (async (): Promise<DiagnosticsSaveResult> => ({ ok: false, reason: "cancelled" }))),
    stopCrashPrompt: vi.fn(async () => undefined),
    getSharing: vi.fn(async (): Promise<SharingInfo> => options.sharing ?? { available: true, listVersion: 1 }),
    setSharing: vi.fn(options.setSharing ?? (async (): Promise<SharingAnswerResult> => ({ ok: true }))),
    sendSharingNow: vi.fn(options.sendSharingNow ?? (async (): Promise<SharingSendResult> => ({ ok: false, reason: "sharing_off" }))),
    resetSupportId: vi.fn(options.resetSupportId ?? (async (): Promise<SharingAnswerResult> => ({ ok: true }))),
    includeEarlier: vi.fn(options.includeEarlier ?? (async (): Promise<SharingAnswerResult> => ({ ok: true }))),
    getSharingStatus: vi.fn(async (): Promise<SharingStatus> => options.sharingStatus ?? { sending: false }),
    getWhatsNew: vi.fn(async () => (typeof options.whatsNew === "function" ? options.whatsNew() : (options.whatsNew ?? NO_NOTES))),
    closeWhatsNew: vi.fn(async () => undefined),
    getUpdate: vi.fn(async () => updateState),
    onUpdate: vi.fn((listener: (state: UpdateState) => void) => {
      updateListeners.add(listener);
      return () => void updateListeners.delete(listener);
    }),
    checkForUpdates: vi.fn(async () => undefined),
    openUpdateNotes: vi.fn(async () => undefined),
    installUpdate: vi.fn(options.installUpdate ?? (async (): Promise<InstallResult> => ({ ok: true }))),
    getAway: vi.fn(async () => awayState),
    onAway: vi.fn((listener: (info: AwayInfo) => void) => {
      awayListeners.add(listener);
      return () => void awayListeners.delete(listener);
    }),
    closeAway: vi.fn(async () => {
      awayState = { seenUntil: Date.now(), due: false };
      for (const listener of awayListeners) listener(awayState);
    }),
    onEvent: vi.fn((listener: (event: BridgeEvent) => void) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
        stops.event();
      };
    }),
  } as unknown as TokamaBridge;
  const setConnection = (state: ConnectionState) => act(async () => connectionListener?.(state));
  let seq = 0;
  /** `pushItem` without `act`: for a test that lets React's own scheduler decide when the renders and their effects run. */
  const emitItem = (item: ItemRecord) => {
    listed.set(item.id, item);
    for (const listener of eventListeners) listener({ kind: "event", seq: seq++, event: { type: "item_updated", item } });
  };
  const pushItem = (item: ItemRecord) => act(async () => emitItem(item));
  const pushEvent = (event: BridgeEvent["event"]) => act(async () => {
      for (const listener of eventListeners) listener({ kind: "event", seq: seq++, event });
    });
  const command = bridge.command as unknown as ReturnType<typeof vi.fn>;
  const retryConnection = bridge.retryConnection as unknown as ReturnType<typeof vi.fn>;
  const openWorkflowFile = bridge.openWorkflowFile as unknown as ReturnType<typeof vi.fn>;
  const showWorkflowFile = bridge.showWorkflowFile as unknown as ReturnType<typeof vi.fn>;
  const copyBuildInfo = bridge.copyBuildInfo as unknown as ReturnType<typeof vi.fn>;
  const showDataFolder = bridge.showDataFolder as unknown as ReturnType<typeof vi.fn>;
  const openNotices = bridge.openNotices as unknown as ReturnType<typeof vi.fn>;
  const saveLayout = bridge.saveLayout as unknown as ReturnType<typeof vi.fn>;
  const saveNotifications = bridge.saveNotifications as unknown as ReturnType<typeof vi.fn>;
  const playSound = bridge.playSound as unknown as ReturnType<typeof vi.fn>;
  const setViewedItem = bridge.setViewedItem as unknown as ReturnType<typeof vi.fn>;
  const getWhatsNew = bridge.getWhatsNew as unknown as ReturnType<typeof vi.fn>;
  const closeWhatsNew = bridge.closeWhatsNew as unknown as ReturnType<typeof vi.fn>;
  const installUpdate = bridge.installUpdate as unknown as ReturnType<typeof vi.fn>;
  const checkForUpdates = bridge.checkForUpdates as unknown as ReturnType<typeof vi.fn>;
  const notificationStatus = bridge.notificationStatus as unknown as ReturnType<typeof vi.fn>;
  const sendTestNotification = bridge.sendTestNotification as unknown as ReturnType<typeof vi.fn>;
  const openNotificationSettings = bridge.openNotificationSettings as unknown as ReturnType<typeof vi.fn>;
  const openUpdateNotes = bridge.openUpdateNotes as unknown as ReturnType<typeof vi.fn>;
  /** The main process moves to a new update state and tells the window. */
  const setUpdate = (state: UpdateState) =>
    act(async () => {
      updateState = state;
      for (const listener of updateListeners) listener(state);
    });
  const closeAway = bridge.closeAway as unknown as ReturnType<typeof vi.fn>;
  /** The main process moves to a new away state and tells the window. */
  const setAway = (info: AwayInfo) =>
    act(async () => {
      awayState = info;
      for (const listener of awayListeners) listener(info);
    });
  /** A click on a notification: the main process asks the window to open the item. */
  const openItem = (itemId: string) => act(async () => openListener?.(itemId));
  /** Help > Get started: the main process asks the window to open the checklist. */
  const openGetStarted = () => act(async () => getStartedListener?.());
  return { bridge, openGetStarted, query, saveLayout, saveNotifications, playSound, notificationStatus, sendTestNotification, openNotificationSettings, setViewedItem, getWhatsNew, closeWhatsNew, openItem, copyBuildInfo, showDataFolder, openNotices, command, retryConnection, openWorkflowFile, showWorkflowFile, setConnection, pushItem, emitItem, pushEvent, stops, installUpdate, checkForUpdates, openUpdateNotes, setUpdate, closeAway, setAway };
}

export interface ListQuery {
  readonly group: string;
  readonly since?: string;
  readonly endedAfter?: number;
  readonly repo?: string;
  readonly noRepo?: true;
  readonly workflow?: string;
  readonly q?: string;
  readonly before?: string;
  readonly limit: number;
}

/** A stopped item that still has files on disk, as the engine's on_disk group lists it. */
const keptOnDisk = (item: ItemRecord): boolean => item.state === "stopped" && item.onDisk !== undefined;

/** The engine's board answer over these items: the open ones, and the finished ones counted by day, workflow and repos. */
export function board(all: readonly ItemRecord[]): { items: ItemRecord[]; counts: BoardCount[] } {
  const counts = new Map<string, BoardCount>();
  for (const item of all) {
    const bucket = bucketOf(item);
    if (bucket !== "done" && bucket !== "failed" && bucket !== "stopped") continue;
    const day = listDay(item);
    const key = JSON.stringify([day, item.workflowId, item.repoIds]);
    const row = counts.get(key) ?? { day, workflowId: item.workflowId, repoIds: item.repoIds, done: 0, failed: 0, stopped: 0, stoppedOnDisk: 0 };
    counts.set(key, { ...row, [bucket]: row[bucket] + 1, stoppedOnDisk: row.stoppedOnDisk + (keptOnDisk(item) ? 1 : 0) });
  }
  return { items: all.filter(isOpen), counts: [...counts.values()] };
}

/** The engine's item_list answer over these items. */
export function itemList(all: readonly ItemRecord[], query: ListQuery) {
  const groupOf = (item: ItemRecord) => (bucketOf(item) === "active" ? "running" : bucketOf(item));
  const text = (query.q ?? "").trim().toLowerCase();
  const finished = query.group === "done" || query.group === "failed" || query.group === "stopped";
  const matching = all
    .filter((item) => (query.group === "on_disk" ? keptOnDisk(item) : groupOf(item) === query.group))
    .filter((item) => !finished || query.since === undefined || listDay(item) >= query.since)
    .filter((item) => !finished || query.endedAfter === undefined || (item.outcome?.at ?? -1) >= query.endedAfter)
    .filter((item) => query.repo === undefined || (item.repoIds as readonly string[]).includes(query.repo))
    .filter((item) => query.noRepo !== true || item.repoIds.length === 0)
    .filter((item) => query.workflow === undefined || item.workflowId === query.workflow)
    .filter((item) => text === "" || item.title.toLowerCase().includes(text))
    .sort((a, b) => listTime(b) - listTime(a) || (a.id < b.id ? 1 : -1));
  const key = (item: ItemRecord) => `${listTime(item)}:${item.id}`;
  const start = query.before === undefined ? 0 : matching.findIndex((item) => key(item) === query.before) + 1;
  const page = matching.slice(start, start + query.limit);
  const more = start + query.limit < matching.length;
  const onPage = [...new Set(page.map(listDay))];
  return {
    items: page,
    nextCursor: more ? key(page.at(-1)!) : null,
    total: matching.length,
    days: finished ? onPage.map((day) => ({ day, count: matching.filter((item) => listDay(item) === day).length })) : [],
  };
}
