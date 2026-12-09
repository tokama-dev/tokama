// The work list's pages from the engine's item_list query: one page set per group asked for. A
// changed request (filter, range, view or search) starts its group again at the first page; Load
// older adds the next page below. An item_updated event for an item of a group, or for an item
// already listed in it, loads the group again shortly after, as many rows as it shows, so a newly
// finished item appears and Load older keeps what it loaded. Until that reply is in, the item's
// record from the event is shown at the top of its groups, so its card or row never blinks out. A reply for a request that was
// replaced in the meantime is dropped.
import type { ItemRecord } from "@tokama/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { bucketOf, type GroupKey, listDay } from "../model.js";

/** Rows per page. */
export const PAGE_SIZE = 50;
/** The most rows the engine gives in one page (its MAX_LIST_PAGE); a reload of more rows asks for this many. */
const MAX_PAGE = 1000;
/** Wait after an item event before loading again, so a burst of events loads once. */
export const REFRESH_DELAY_MS = 150;

export interface ListRequest {
  readonly group: GroupKey;
  /** The first local day of done and failed items; undefined for all time. */
  readonly since?: string | undefined;
  /** Only done and failed items that ended at or after this time (epoch ms), whenever they started. */
  readonly endedAfter?: number | undefined;
  readonly repo?: string | undefined;
  /** Only items with no repo. */
  readonly noRepo?: true | undefined;
  readonly workflow?: string | undefined;
  /** The search text; undefined or empty for none. */
  readonly q?: string | undefined;
}

export interface GroupPage {
  readonly request: ListRequest;
  /** In the engine's order, newest first by end time (start time for a live item). */
  readonly items: readonly ItemRecord[];
  /** Every matching item, loaded or not; undefined until the first page is in. */
  readonly total: number | undefined;
  /** Each local day's matching items, loaded or not. */
  readonly days: ReadonlyMap<string, number>;
  /** Where the next page starts; undefined on the last page. */
  readonly cursor: string | undefined;
  /** What is on its way: the first page, or the next with Load older. */
  readonly loading: "first" | "older" | undefined;
  /** What did not load. */
  readonly failed: "first" | "older" | undefined;
}

export interface WorkList {
  /** One page set per request, for that request: a group whose request changed reads as loading, never as the old rows. */
  readonly pages: ReadonlyMap<GroupKey, GroupPage>;
  readonly loadOlder: (group: GroupKey) => void;
  /** Loads a group again from its first page, after a failed load. */
  readonly retry: (group: GroupKey) => void;
}

const keyOf = (request: ListRequest) => JSON.stringify([request.group, request.since, request.endedAfter, request.repo, request.noRepo, request.workflow, request.q ?? ""]);

/** The groups a finished item belongs to. */
const groupsOfFinished = (item: ItemRecord): GroupKey[] => {
  const bucket = bucketOf(item);
  return bucket === "done" || bucket === "failed" ? [bucket] : bucket === "stopped" ? (item.onDisk !== undefined ? ["stopped", "on_disk"] : ["stopped"]) : [];
};

/** An item that finished, held until a reply to a request sent after it came has brought it into each of its groups. */
interface Settling {
  readonly item: ItemRecord;
  readonly waiting: ReadonlySet<GroupKey>;
  /** Replies to requests numbered up to this one may not hold the item yet. */
  readonly after: number;
}

const inScope = (item: ItemRecord, request: ListRequest): boolean =>
  (request.q ?? "") === "" &&
  (request.since === undefined || listDay(item) >= request.since) &&
  (request.endedAfter === undefined || (item.outcome?.at ?? -1) >= request.endedAfter) &&
  (request.repo === undefined || (item.repoIds as readonly string[]).includes(request.repo)) &&
  (request.noRepo !== true || item.repoIds.length === 0) &&
  (request.workflow === undefined || item.workflowId === request.workflow);

/** The held items without `group`, for a reply to request `token`, which only counts for items that finished before it was sent. */
function settledIn(held: ReadonlyMap<string, Settling>, group: GroupKey, token: number): ReadonlyMap<string, Settling> {
  const next = new Map(held);
  for (const [id, entry] of held) {
    if (!entry.waiting.has(group) || token <= entry.after) continue;
    const waiting = new Set(entry.waiting);
    waiting.delete(group);
    if (waiting.size === 0) next.delete(id);
    else next.set(id, { ...entry, waiting });
  }
  return next;
}

const empty = (request: ListRequest): GroupPage => ({ request, items: [], total: undefined, days: new Map(), cursor: undefined, loading: "first", failed: undefined });

type Mode = "first" | "refresh" | "older";

export function useWorkList(bridge: TokamaBridge, connected: boolean, requests: readonly ListRequest[]): WorkList {
  const [pages, setPages] = useState<ReadonlyMap<GroupKey, GroupPage>>(() => new Map());
  const current = useRef(pages);
  current.current = pages;
  // The last request sent per group: a reply to an older one is dropped. One counter for all
  // groups, so a group asked for again never reuses the token of a reply still on its way.
  const tokens = useRef(new Map<GroupKey, number>());
  const sent = useRef(0);
  const [settling, setSettling] = useState<ReadonlyMap<string, Settling>>(() => new Map());

  const update = useCallback((group: GroupKey, change: (page: GroupPage) => GroupPage | undefined) => {
    setPages((before) => {
      const page = before.get(group);
      const next = page === undefined ? undefined : change(page);
      if (next === undefined) return before;
      current.current = new Map(before).set(group, next);
      return current.current;
    });
  }, []);

  const load = useCallback(
    (group: GroupKey, mode: Mode) => {
      const page = current.current.get(group);
      if (page === undefined) return;
      const token = ++sent.current;
      tokens.current.set(group, token);
      const { request } = page;
      // A refresh during Load older replaces it, so it takes the older page's rows too.
      const wanted = page.items.length + (page.loading === "older" ? PAGE_SIZE : 0);
      const limit = mode === "refresh" ? Math.min(MAX_PAGE, Math.max(PAGE_SIZE, wanted)) : PAGE_SIZE;
      const before = mode === "older" ? page.cursor : undefined;
      if (mode === "first") update(group, () => empty(request));
      if (mode === "older") update(group, (p) => ({ ...p, loading: "older", failed: undefined }));
      void bridge
        .query({
          type: "item_list",
          group,
          limit,
          ...(request.since !== undefined && { since: request.since }),
          ...(request.endedAfter !== undefined && { endedAfter: request.endedAfter }),
          ...(request.repo !== undefined && { repo: request.repo }),
          ...(request.noRepo === true && { noRepo: true as const }),
          ...(request.workflow !== undefined && { workflow: request.workflow }),
          ...(request.q !== undefined && request.q !== "" && { q: request.q }),
          ...(before !== undefined && { before }),
        })
        .catch(() => undefined)
        .then((reply) => {
          if (tokens.current.get(group) !== token) return;
          if (reply?.ok === true && mode !== "older") setSettling((held) => settledIn(held, group, token));
          update(group, (p) => {
            if (reply === undefined || !reply.ok) {
              // A failed refresh keeps the rows there are; it is tried again on the next change.
              if (mode === "refresh" && p.total !== undefined) return { ...p, loading: undefined };
              return { ...p, loading: undefined, failed: mode === "older" ? "older" : "first" };
            }
            const { items, nextCursor, total, days } = reply.data;
            const cursor = nextCursor ?? undefined;
            if (mode !== "older") return { request: p.request, items, total, days: new Map(days.map((d) => [d.day, d.count])), cursor, loading: undefined, failed: undefined };
            const listed = new Set(p.items.map((item) => item.id));
            const merged = new Map(p.days);
            for (const d of days) merged.set(d.day, d.count);
            return { ...p, items: [...p.items, ...items.filter((item) => !listed.has(item.id))], total, days: merged, cursor, loading: undefined, failed: undefined };
          });
        });
    },
    [bridge, update],
  );

  // A changed request starts its group again; groups no longer asked for are dropped. Back on a
  // connection, the groups kept load again too (events may have been missed while away).
  const key = JSON.stringify(requests.map(keyOf));
  const wasConnected = useRef(false);
  useEffect(() => {
    const reconnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (!connected) return;
    const wanted = new Map(requests.map((request) => [request.group, request]));
    const before = current.current;
    const next = new Map<GroupKey, GroupPage>();
    const fresh: GroupKey[] = [];
    for (const [group, request] of wanted) {
      const page = before.get(group);
      if (page !== undefined && keyOf(page.request) === keyOf(request) && page.failed !== "first") next.set(group, page);
      else {
        next.set(group, empty(request));
        fresh.push(group);
      }
    }
    for (const group of before.keys()) if (!wanted.has(group)) tokens.current.delete(group);
    current.current = next;
    setPages(next);
    for (const group of next.keys()) {
      if (fresh.includes(group)) load(group, "first");
      else if (reconnected) load(group, "refresh");
    }
    // `requests` is read through `key`, which holds every field.
  }, [key, connected, load]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const due = new Set<GroupKey>();
    const later = (groups: Iterable<GroupKey>) => {
      for (const group of groups) due.add(group);
      if (due.size === 0 || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        for (const group of due) load(group, "refresh");
        due.clear();
      }, REFRESH_DELAY_MS);
    };
    const stop = bridge.onEvent(({ event }) => {
      if (event.type === "setup_changed") return later(current.current.keys());
      if (event.type !== "item_updated") return;
      const { item } = event;
      const bucket = bucketOf(item);
      // A finished item is shown in its groups from now on, before their pages come: no blank frame between the two.
      const waiting = new Set(groupsOfFinished(item).filter((group) => current.current.has(group)));
      const after = sent.current;
      setSettling((held) => {
        if (waiting.size === 0 && !held.has(item.id)) return held;
        const next = new Map(held);
        if (waiting.size === 0) next.delete(item.id);
        else next.set(item.id, { item, waiting, after });
        return next;
      });
      // A stopped item that stops now is in no on_disk page yet: that group loads again for it too.
      const groups: GroupKey[] = bucket === "active" ? ["running"] : bucket === "stopped" ? ["stopped", "on_disk"] : [bucket];
      later([...current.current].flatMap(([key, page]) => (groups.includes(key) || page.items.some((listed) => listed.id === item.id) ? [key] : [])));
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [bridge, load]);

  const shown = new Map(
    requests.map((request): [GroupKey, GroupPage] => {
      const page = pages.get(request.group);
      if (page === undefined || keyOf(page.request) !== keyOf(request)) return [request.group, empty(request)];
      if (page.total === undefined) return [request.group, page];
      const listed = new Set(page.items.map((item) => item.id));
      const coming = [...settling.values()].flatMap((entry) => (entry.waiting.has(request.group) && !listed.has(entry.item.id) && inScope(entry.item, request) ? [entry.item] : []));
      if (coming.length === 0) return [request.group, page];
      const days = new Map(page.days);
      for (const item of coming) days.set(listDay(item), (days.get(listDay(item)) ?? 0) + 1);
      return [request.group, { ...page, items: [...coming, ...page.items], total: page.total + coming.length, days }];
    }),
  );
  return {
    pages: shown,
    loadOlder: useCallback((group: GroupKey) => load(group, "older"), [load]),
    retry: useCallback((group: GroupKey) => load(group, "first"), [load]),
  };
}
