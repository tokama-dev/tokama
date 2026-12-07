// The status switch with the search, and below it the pipeline list or the workflow's kanban.
// The range picker is on every tab; when the range hides finished runs, an empty list names them
// and a quiet hint next to the picker counts them.
// Needs you and Running come from the board's items, in full and without day headers. The stopped
// items still on disk come from the engine, whatever the range, as the last group of the Active tab. Done and
// Failed come from the engine a page at a time (Load older adds the next), under day headers when
// the range is longer than today; the kanban's Done column shows their first pages and counts them
// all. The switch counts finished work from the board's counts. While a search is typed, the
// engine decides the hits of every group, 200 ms after the last key; groups without a hit are
// hidden, and with no hit at all one message takes their place. Rows show the board's record of
// an item when it has one, so a row follows the item's events before its page loads again.
import type { BoardCount, FinishAction, ItemRecord, Setup } from "@tokama/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { Board } from "../board/Board.js";
import {
  effectiveRange,
  type Filter,
  type GroupKey,
  GROUPS_OF,
  groupItems,
  hiddenByRange,
  type ItemGroup,
  listsFinished,
  RANGES,
  rangeWords,
  showAllTime,
  sinceOf,
  STATUS_FILTERS,
  type StatusFilter as Status,
  type View,
  visibleItems,
} from "../model.js";
import type { AgentTarget } from "../settings/describe.js";
import { SearchIcon } from "../ui/icons.js";
import { StatusFilter } from "../shell/StatusFilter.js";
import type { Layout } from "../useViewState.js";
import { AwayStrip } from "./AwayStrip.js";
import { ItemList, type OnDiskControl } from "./ItemList.js";
import { type GroupPage, type ListRequest, PAGE_SIZE, useWorkList } from "./useWorkList.js";
import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/EmptyState.js";
import { markOf } from "../ui/status.js";

/** Wait after the last key before the search goes to the engine. */
export const SEARCH_DELAY_MS = 200;

const TEXT = {
  loadOlder: "Load older",
  loadingOlder: `${markOf("queued").symbol} Loading older…`,
  showing: (shown: number, total: number) => (
    <>
      Showing <span className="mono">{shown}</span> of <span className="mono">{total}</span>
    </>
  ),
  olderFailed: `${markOf("failed").symbol} Could not load older work. The engine did not answer.`,
  firstFailed: `${markOf("failed").symbol} Could not load this work. The engine did not answer.`,
  tryAgain: "Try again",
  everything: "That is everything.",
  everythingIn: (words: string) => `That is everything in the ${words}.`,
  showAllTime: "Show all time",
  noMatch: (q: string) => `No work matches ‘${q}’`,
  searched: (scope: string) => `Searched titles, repos, workflows and agents in ${scope}.`,
  clearSearch: "Clear search",
  searchAllTime: "Search all time",
  emptyTitle: {
    active: "No active runs.",
    done: "No done runs in this range.",
    failed: "No failed runs in this range.",
    all: "No runs in this range.",
  } satisfies Record<Exclude<Status, "needs">, string>,
  hiddenLine: (count: number, kind: string, range: string) =>
    `${count} ${kind} ${count === 1 ? "run from earlier is" : "runs from earlier are"} hidden by the range ‘${range}’.`,
} as const;

export interface WorkAreaProps {
  readonly bridge: TokamaBridge;
  readonly connected: boolean;
  readonly setup: Setup;
  /** The open items of the view, from the board. */
  readonly scoped: readonly ItemRecord[];
  /** The finished items of the view, counted, from the board. */
  readonly counts: readonly BoardCount[];
  /** Every open item of the board by id: the freshest record of a row. */
  readonly items: ReadonlyMap<string, ItemRecord>;
  readonly view: View;
  readonly filter: Filter;
  readonly onFilter: (patch: Partial<Filter>) => void;
  readonly layout: Layout;
  readonly workflow: Setup["workflows"][number] | undefined;
  readonly now: number;
  readonly selectedItemId: string | undefined;
  readonly onSelectItem: (itemId: string) => void;
  /** A row that waits for you, and "Answer N →" (`answer`): the item in the full view, with no drawer step. */
  readonly onOpenFull?: ((itemId: string, answer?: boolean) => void) | undefined;
  readonly onFinish?: ((itemId: string, action: FinishAction) => void | Promise<void>) | undefined;
  readonly onDiscard?: ((itemId: string) => void) | undefined;
  readonly onOpenAgent?: ((agent: AgentTarget) => void) | undefined;
  /** The Active tab's group of stopped items still on disk: closed or open, and the header's request for its name. */
  readonly onDisk?: OnDiskControl | undefined;
}

const finished = (group: GroupKey) => group === "done" || group === "failed" || group === "stopped";

export function WorkArea(props: WorkAreaProps) {
  const { bridge, connected, setup, scoped, counts, items, view, filter, onFilter, layout, workflow, now } = props;
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const rangeRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const clear = () => {
    setText("");
    setQ("");
  };

  // The header asked to see the group of stopped items on disk: a search would hide it, so it ends.
  const focusAsked = props.onDisk?.focus === true;
  useEffect(() => {
    if (focusAsked) {
      setText("");
      setQ("");
    }
  }, [focusAsked]);

  const board = workflow !== undefined && layout === "board";
  const searching = !board && q !== "";
  const range = effectiveRange(filter);
  const since = sinceOf(range, now);
  const scope = view.kind === "repo" ? { repo: view.id } : view.kind === "workflow" ? { workflow: view.id } : {};
  const keys = GROUPS_OF[filter.status];
  // The stopped items with files on disk are asked for with no range: they stay until discarded.
  const requests: ListRequest[] = keys.filter((group) => finished(group) || group === "on_disk" || searching).map((group) => ({ group, ...scope, ...(finished(group) && { since }), ...(searching && { q }) }));
  const list = useWorkList(bridge, connected, requests);

  const fresh = (item: ItemRecord) => items.get(item.id) ?? item;
  const groups: ItemGroup[] = groupItems(scoped, filter, now).map((group) => {
    const page = list.pages.get(group.key);
    if (page === undefined) return group;
    return { ...group, items: page.items.map(fresh), count: page.total, days: finished(group.key) && range !== "today" ? page.days : undefined };
  });
  // While searching, a group shows only once it has a hit; the on-disk group shows only with a row, and has no empty line.
  // A failed first load of the on-disk group stays in view, so its error line and Try again show.
  const shown = groups.filter((group) => {
    if (group.key === "on_disk" && list.pages.get("on_disk")?.failed === "first") return true;
    return searching || group.key === "on_disk" ? group.count !== undefined && group.count > 0 : true;
  });
  const totals = searching ? groups.map((group) => group.count) : [];
  const results = totals.every((count) => count !== undefined) ? totals.reduce<number>((sum, count) => sum + (count ?? 0), 0) : undefined;

  const footer = (group: GroupKey, page: GroupPage | undefined): ReactNode => {
    if (page === undefined || page.total === undefined) {
      if (page?.failed !== "first") return undefined;
      return (
        <div className="pl-more">
          <span className="pl-more-failed" role="alert">
            {TEXT.firstFailed}
          </span>
          <Button variant="secondary" onClick={() => list.retry(group)}>
            {TEXT.tryAgain}
          </Button>
        </div>
      );
    }
    if (page.cursor !== undefined) {
      if (page.loading === "older") {
        return (
          <div className="pl-more">
            <Button variant="secondary" disabled>
              {TEXT.loadingOlder}
            </Button>
          </div>
        );
      }
      return (
        <div className="pl-more">
          {page.failed === "older" ? (
            <>
              <span className="pl-more-failed" role="alert">
                {TEXT.olderFailed}
              </span>
              <Button variant="secondary" onClick={() => list.loadOlder(group)}>
                {TEXT.tryAgain}
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={() => list.loadOlder(group)}>
                {TEXT.loadOlder}
              </Button>
              <span className="pl-more-note">{TEXT.showing(page.items.length, page.total)}</span>
            </>
          )}
        </div>
      );
    }
    // The end of a range that took more than one page.
    if (!finished(group) || range === "today" || page.items.length <= PAGE_SIZE) return undefined;
    return (
      <div className="pl-more">
        <span className="pl-more-note">{range === "all" ? TEXT.everything : TEXT.everythingIn(rangeWords(range))}</span>
        {range !== "all" && (
          <Button variant="secondary" onClick={() => onFilter({ range: "all" })}>
            {TEXT.showAllTime}
          </Button>
        )}
      </div>
    );
  };
  const footers = Object.fromEntries(keys.map((group) => [group, footer(group, list.pages.get(group))]));
  // The kanban: the open items, then the first pages of Done and Failed, which count in full.
  const finishedPages = keys.filter(finished).flatMap((group) => list.pages.get(group) ?? []);
  const boardItems = [...visibleItems(scoped, filter, now), ...finishedPages.flatMap((page) => page.items.map(fresh))];
  const notLoaded = finishedPages.reduce((sum, page) => sum + Math.max(0, (page.total ?? 0) - page.items.length), 0);

  const rangeLabel = RANGES.find((r) => r.id === filter.range)?.label ?? filter.range;
  const where = `${STATUS_FILTERS.find((status) => status.id === filter.status)?.label ?? filter.status}${listsFinished(filter.status) ? ` · ${rangeLabel}` : ""}`;

  // The range hides finished runs, and everything the tab lists is known to be empty. A finished
  // group that has not loaded yet is not known, so it shows no message.
  const hidden = hiddenByRange(counts, filter.status, filter.range, now);
  // Needs you never lists finished runs, so the range is not why it is empty.
  const emptyTitle = filter.status === "needs" ? undefined : TEXT.emptyTitle[filter.status];
  const hiddenAll = !board && !searching && emptyTitle !== undefined && hidden > 0 && groups.every((group) => (finished(group.key) || group.key === "on_disk" ? group.count === 0 : group.items.length === 0));
  // The button or hint that was pressed goes away with the hidden runs: the picker takes the focus.
  const showAll = () => {
    onFilter(showAllTime(filter.status));
    rangeRef.current?.focus();
  };
  const hiddenKind =filter.status === "done" ? "done" : filter.status === "failed" ? "failed" : "finished";
  return (
    <>
      <StatusFilter
        items={scoped}
        finishedCounts={counts}
        filter={filter}
        now={now}
        onChange={onFilter}
        search={board ? undefined : { text, onText: setText, onClear: clear, results: searching ? results : undefined }}
        rangeRef={rangeRef}
        hidden={searching || hiddenAll ? undefined : { count: hidden, onShow: showAll }}
      />
      {view.kind === "all" && (
        <AwayStrip
          bridge={bridge}
          connected={connected}
          setup={setup}
          open={scoped}
          now={now}
          onSelectItem={props.onSelectItem}
          onFilter={onFilter}
          onFinish={props.onFinish}
          onDiscard={props.onDiscard}
          onOpenAgent={props.onOpenAgent}
        />
      )}
      {board ? (
        <Board items={boardItems} notLoaded={notLoaded} agents={setup.agents} workflow={workflow} selectedItemId={props.selectedItemId} onSelect={props.onSelectItem} onAnswer={props.onOpenFull === undefined ? undefined : (itemId) => props.onOpenFull?.(itemId, true)} now={now} />
      ) : hiddenAll && emptyTitle !== undefined ? (
        <div role="status">
          <EmptyState
            className="pl-hidden"
            title={emptyTitle}
            text={TEXT.hiddenLine(hidden, hiddenKind, rangeLabel)}
            action={
              <Button variant="secondary" className="pl-hidden-action" onClick={showAll}>
                {TEXT.showAllTime}
              </Button>
            }
          />
        </div>
      ) : searching && results === 0 ? (
        <div className="pl-no-match" role="status">
          <span className="pl-no-match-title">
            <SearchIcon size={15} />
            {TEXT.noMatch(q)}
          </span>
          <span className="pl-more-note">{TEXT.searched(where)}</span>
          <span className="pl-no-match-actions">
            <Button variant="secondary" onClick={clear}>
              {TEXT.clearSearch}
            </Button>
            {listsFinished(filter.status) && filter.range !== "all" && (
              <Button variant="secondary" onClick={() => onFilter({ range: "all" })}>
                {TEXT.searchAllTime}
              </Button>
            )}
          </span>
        </div>
      ) : (
        <ItemList
          groups={shown}
          setup={setup}
          now={now}
          selectedItemId={props.selectedItemId}
          onSelect={props.onSelectItem}
          {...(props.onOpenFull !== undefined && { onOpenFull: props.onOpenFull })}
          repoId={view.kind === "repo" ? view.id : undefined}
          footers={footers}
          {...(props.onDisk !== undefined && { onDisk: { ...props.onDisk, focus: props.onDisk.focus && !searching } })}
          {...(props.onFinish !== undefined && { onFinish: props.onFinish })}
          {...(props.onDiscard !== undefined && { onDiscard: props.onDiscard })}
          {...(props.onOpenAgent !== undefined && { onOpenAgent: props.onOpenAgent })}
        />
      )}
    </>
  );
}
