// Settings > Diagnostics: the entries kept on this computer, read-only, with exactly what is sent for
// each. While sharing is on, entries go by themselves: the page says when, shows each entry's Sent
// word, and offers Send now. While it is off, nothing leaves until Send all, which ends with the
// report id to give us. The filters change only what shows; Send all, Send now and Save as file take
// every entry that applies, not only the shown ones. Entry text is rendered as React text only,
// never as HTML.
import { type ReactElement, useState } from "react";
import type { ConnectionState, DiagnosticsItem, DiagnosticsSendFailure, DiagnosticsSendResult, TokamaBridge } from "../../shared/bridge.js";
import { ConnectionFailure } from "../shell/ConnectionStatus.js";
import { type Line, manualItems, type SentCell, sentCell, sharingLine, sharingPhase, type SharingPhase, waitingItems } from "./diagnosticsSharing.js";
import { DATE_FILTERS, type DateFilter, failedLine, inDateRange, reportIdText, sendingLine, sendLabel, sentLine, shownType, sizeLabel, summary, TYPE_FILTERS, TYPE_WORD, type TypeFilter, timeLabel, type ShownType } from "./diagnosticsText.js";
import { useDiagnostics } from "./useDiagnostics.js";
import { Button } from "../ui/Button.js";
import { CopyButton, toClipboard } from "../ui/CopyButton.js";
import { ErrorRetry } from "../ui/ErrorRetry.js";
import { StatusMark } from "../ui/status.js";
import { NOT_PUBLIC, SUPPORT_EMAIL, SupportMailText } from "../ui/SupportMail.js";
import { Switch } from "../ui/Switch.js";
import { EmptyState, Placeholder } from "../ui/EmptyState.js";
import { AgentIcon, ErrorIcon, type IconProps, PulseIcon, UsageIcon, WarningIcon } from "../ui/icons.js";

const TEXT = {
  heading: "Diagnostics",
  introBefore: "Errors and warnings of Tokama, how agent runs end, and a daily usage summary. Before an entry is saved, paths, repo names and item titles are replaced with placeholders like ",
  introAfter: ". What you read here is exactly what is sent.",
  cap: "Kept on this computer: last 30 days, up to 2 MB.",
  type: "Type",
  date: "Date",
  filterNote: "Filters only change what you see; Send all sends everything.",
  filterNoteShared: "Filters only change what you see.",
  columns: ["Time", "Type", "Summary", "Sent"],
  entries: "Entries",
  entry: "Entry",
  exact: "Exactly what is sent",
  clear: "Clear all",
  clearList: "Clear the list",
  save: "Save as file…",
  collect: "Collect diagnostics",
  collectOn: "Collecting is on while sharing is on.",
  turnOff: "Turn sharing off",
  reportId: "Report id",
  copyReportId: "Copy report id",
  reportHint: `Send this id to ${SUPPORT_EMAIL} when you report a problem. ${NOT_PUBLIC}`,
  empty: "Nothing waiting",
  emptyHint: "New errors, warnings and the daily usage summary show up here.",
  loading: "Loading",
  starting: "Waiting for the engine",
  loadFailed: "Could not load the diagnostics",
  saveFailed: "Couldn’t save the file.",
  clearFailed: "Couldn’t clear the entries.",
  sendFailed: "Couldn’t send. Try again.",
  includeFailed: "Couldn’t add them. Try again.",
} as const;

/** `Send now (2 waiting)`. */
const sendNowLabel = (count: number) => `Send now (${count} waiting)`;

/** The symbol of each type: a robot, a crossed circle, a warning triangle, a bar chart. The word always goes with it. */
const TYPE_ICON: Record<ShownType, (props: IconProps) => ReactElement> = { agent_run: AgentIcon, error: ErrorIcon, warning: WarningIcon, usage: UsageIcon };

/** Why a Send now fails without the sender having recorded a failure: the page tells it itself. The others show in the line as "Could not send since". */
const LOCAL_FAILURES: ReadonlySet<DiagnosticsSendFailure> = new Set(["not_connected", "busy", "sharing_on", "sharing_off", "nothing", "no_receiver"]);

type Bar =
  | { readonly status: "idle" }
  | { readonly status: "sending"; readonly count: number }
  | { readonly status: "sent"; readonly count: number; readonly kept: number; readonly reports: readonly string[] }
  | { readonly status: "failed"; readonly count: number; readonly reason: DiagnosticsSendFailure; readonly detail?: string }
  | { readonly status: "notice"; readonly text: string };

export interface DiagnosticsPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  /** Opens Settings > Privacy, where sharing is turned on or off. */
  readonly onOpenPrivacy?: () => void;
  /** A fixed time for tests; otherwise the clock. */
  readonly now?: number;
}

export function DiagnosticsPage({ bridge, connection, onOpenPrivacy, now: fixedNow }: DiagnosticsPageProps) {
  const { state, reload } = useDiagnostics(bridge, connection);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [dateFilter, setDateFilter] = useState<DateFilter>("7d");
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [bar, setBar] = useState<Bar>({ status: "idle" });
  const [busy, setBusy] = useState(false);
  const [collectPending, setCollectPending] = useState(false);
  /** Send now is running, for this many entries. */
  const [sendingNow, setSendingNow] = useState<number | undefined>(undefined);
  /** What the line says after something it offered did not work; the next action clears it. */
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const now = fixedNow ?? Date.now();

  const head = (
    <div className="dg-head">
      <h1 className="dg-title">{TEXT.heading}</h1>
      <p className="dg-intro">
        {TEXT.introBefore}
        <code className="mono">&lt;path&gt;</code>
        {TEXT.introAfter}
      </p>
      <p className="dg-cap">{TEXT.cap}</p>
    </div>
  );

  if (connection.status !== "connected" || state.status !== "loaded") {
    return (
      <section className="dg" aria-label={TEXT.heading}>
        {head}
        <div className="dg-state">
          {connection.status === "failed" ? (
            <ConnectionFailure state={connection} onRetry={() => void bridge.retryConnection()} />
          ) : connection.status !== "connected" ? (
            <Placeholder>{TEXT.starting}</Placeholder>
          ) : state.status === "loading" ? (
            <Placeholder>{TEXT.loading}</Placeholder>
          ) : (
            <ErrorRetry title={TEXT.loadFailed} onRetry={() => void reload()} />
          )}
        </div>
      </section>
    );
  }

  const { items, collect, settings, info, sender } = state;
  const phase = sharingPhase(settings, info);
  const answerIsShare = settings?.sharing.answer === "share";
  const sentOf = (item: DiagnosticsItem) => sentCell(item, settings, phase, now);
  const dated = items.filter((item) => inDateRange(item.entry.at, dateFilter, now));
  const shown = dated.filter((item) => typeFilter === "all" || shownType(item.entry) === typeFilter);
  const selected = shown.find((item) => item.entry.id === selectedId) ?? shown[0];
  const count = (type: TypeFilter) => dated.filter((item) => type === "all" || shownType(item.entry) === type).length;
  const ids = items.map((item) => item.entry.id);
  /** What Send all takes: not an entry a send took. */
  const sendable = manualItems(items);
  const waiting = waitingItems(items, settings, phase, now);
  const line = sharingLine({ settings, info, status: sender, items, now, sendingNow, notice });

  const sendAll = async () => {
    const asked = sendable.map((item) => item.entry.id);
    setBusy(true);
    setBar({ status: "sending", count: asked.length });
    const result: DiagnosticsSendResult = await bridge.sendDiagnostics(asked).catch(() => ({ ok: false, reason: "network", count: asked.length }));
    setBar(result.ok ? { status: "sent", count: result.sent, kept: result.kept ?? 0, reports: result.reports } : { status: "failed", count: result.count, reason: result.reason, ...(result.detail !== undefined && { detail: result.detail }) });
    await reload();
    setBusy(false);
  };
  const sendNow = async () => {
    const asked = waiting.length;
    setBusy(true);
    setNotice(undefined);
    setSendingNow(asked);
    const result = await bridge.sendSharingNow().catch(() => undefined);
    setSendingNow(undefined);
    if (result === undefined) setNotice(TEXT.sendFailed);
    else if (!result.ok && LOCAL_FAILURES.has(result.reason)) setNotice(failedLine(asked, result.reason));
    await reload();
    setBusy(false);
  };
  const includeEarlier = async () => {
    setBusy(true);
    setNotice(undefined);
    const result = await bridge.includeEarlier().catch(() => undefined);
    if (result?.ok !== true) setNotice(TEXT.includeFailed);
    await reload();
    setBusy(false);
  };
  const clearAll = async () => {
    setBusy(true);
    const reply = await bridge.command({ type: "diagnostics_delete", all: true }).catch(() => ({ ok: false as const }));
    setBar(reply.ok ? { status: "idle" } : { status: "notice", text: TEXT.clearFailed });
    // The buttons wait for the list after the clear, so Send all never names cleared entries.
    await reload();
    setBusy(false);
  };
  const saveAll = async () => {
    setBusy(true);
    const result = await bridge.saveDiagnostics(ids).catch(() => ({ ok: false as const, reason: "failed" as const }));
    if (!result.ok && result.reason === "failed") setBar({ status: "notice", text: TEXT.saveFailed });
    setBusy(false);
  };
  const flipCollect = async () => {
    if (collect === undefined) return;
    setCollectPending(true);
    await bridge.command({ type: "diagnostics_settings", collect: !collect }).catch(() => undefined);
    await reload();
    setCollectPending(false);
  };
  const act = (action: "try_now" | "include_earlier" | "privacy") => {
    if (action === "privacy") onOpenPrivacy?.();
    else if (action === "try_now") void sendNow();
    else void includeEarlier();
  };

  // While sharing is on, collecting cannot be off, so the switch is not shown; the note says why.
  // A stored state with Share and collecting off keeps the switch: the note would be false.
  const collectEnd = answerIsShare && settings?.collect === true ? (
    phase === "on" ? (
      <span className="dg-collect-note">
        {TEXT.collectOn}{" "}
        <Button variant="link" inline onClick={() => onOpenPrivacy?.()}>
          {TEXT.turnOff}
        </Button>
      </span>
    ) : undefined
  ) : (
    <Switch label={TEXT.collect} on={collect} pending={collectPending} onFlip={() => void flipCollect()} />
  );
  const empty = items.length === 0;

  return (
    <section className="dg" aria-label={TEXT.heading}>
      {head}
      {line !== undefined && <SharingLine line={line} busy={busy} onAct={act} />}
      {empty ? (
        <EmptyState className="dg-empty" icon={<PulseIcon size={20} />} title={TEXT.empty} text={TEXT.emptyHint} />
      ) : (
        <>
          <div className="dg-filters">
            <div className="dg-types" role="radiogroup" aria-label={TEXT.type}>
              {TYPE_FILTERS.map(({ id, label }) => (
                <Button variant="plain" key={id} role="radio" aria-checked={typeFilter === id} className="dg-type" onClick={() => setTypeFilter(id)}>
                  {id !== "all" && <TypeIcon type={id} />}
                  {label}
                  <span className="dg-count mono">{count(id)}</span>
                </Button>
              ))}
            </div>
            <label className="dg-date">
              {TEXT.date}
              <select value={dateFilter} onChange={(event) => setDateFilter(event.target.value as DateFilter)}>
                {DATE_FILTERS.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <span className="dg-note">{answerIsShare ? TEXT.filterNoteShared : TEXT.filterNote}</span>
          </div>
          <div className="dg-panes">
            <div className="dg-list">
              <div className="dg-row dg-columns" aria-hidden="true">
                {TEXT.columns.map((column) => (
                  <span key={column}>{column}</span>
                ))}
              </div>
              <ul className="dg-rows" aria-label={TEXT.entries}>
                {shown.map((item) => (
                  <li key={item.entry.id}>
                    <EntryRow item={item} now={now} sent={sentOf(item)} selected={item === selected} onSelect={() => setSelectedId(item.entry.id)} />
                  </li>
                ))}
              </ul>
            </div>
            <section className="dg-detail" aria-label={TEXT.entry}>
              {selected !== undefined && <EntryDetail item={selected} now={now} sent={sentOf(selected)} />}
            </section>
          </div>
        </>
      )}
      {empty && bar.status !== "sent" ? (
        collectEnd !== undefined && <div className="dg-bar dg-bar-end">{collectEnd}</div>
      ) : (
        <div className="dg-bar">
          <BarStatus bar={bar} />
          <Actions
            phase={phase}
            busy={busy}
            empty={empty}
            sendable={sendable.length}
            waiting={waiting.length}
            onSendAll={() => void sendAll()}
            onSendNow={() => void sendNow()}
            onClear={() => void clearAll()}
            onSave={() => void saveAll()}
          />
          {collectEnd !== undefined && <span className="dg-bar-end">{collectEnd}</span>}
        </div>
      )}
    </section>
  );
}

interface ActionsProps {
  readonly phase: SharingPhase;
  readonly busy: boolean;
  readonly empty: boolean;
  readonly sendable: number;
  readonly waiting: number;
  readonly onSendAll: () => void;
  readonly onSendNow: () => void;
  readonly onClear: () => void;
  readonly onSave: () => void;
}

/**
 * The bottom bar's buttons. Sharing on: Send now (outlined, the moment before you write to us), Save as file, Clear the list.
 * Sharing off: Send all (filled), Clear all, Save as file. Paused: no send at all, the answer is Share but nothing goes.
 */
function Actions({ phase, busy, empty, sendable, waiting, onSendAll, onSendNow, onClear, onSave }: ActionsProps) {
  const save = (
    <Button variant="secondary" size="lg" disabled={busy || empty} onClick={onSave}>
      {TEXT.save}
    </Button>
  );
  const clear = (
    <Button variant="danger" size="lg" disabled={busy || empty} onClick={onClear}>
      {phase === "on" ? TEXT.clearList : TEXT.clear}
    </Button>
  );
  if (phase === "on") {
    return (
      <>
        <Button variant="secondary" size="lg" disabled={busy || waiting === 0} onClick={onSendNow}>
          {sendNowLabel(waiting)}
        </Button>
        {save}
        {clear}
      </>
    );
  }
  return (
    <>
      {phase !== "paused" && (
        <Button variant="primary" size="lg" disabled={busy || sendable === 0} onClick={onSendAll}>
          {sendLabel(sendable)}
        </Button>
      )}
      {clear}
      {save}
    </>
  );
}

/** The line under the title: one mark, what happens by itself, and at most one thing to press. */
function SharingLine({ line, busy, onAct }: { readonly line: Line; readonly busy: boolean; readonly onAct: (action: NonNullable<Line["action"]>["kind"]) => void }) {
  const { action } = line;
  return (
    <div className="dg-line" role="status">
      <StatusMark status={line.mark} className="dg-line-mark" />
      <span className="dg-line-text">
        <strong>{line.lead}</strong>
        {line.text !== undefined && ` ${line.text}`}
      </span>
      {line.tail !== undefined && <span className="dg-line-tail">{line.tail}</span>}
      {action !== undefined && (
        <Button variant={action.kind === "privacy" ? "link" : "secondary"} size={action.kind === "privacy" ? undefined : "md"} className="dg-line-action" disabled={busy && action.kind !== "privacy"} onClick={() => onAct(action.kind)}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

function EntryRow({ item, now, sent, selected, onSelect }: { readonly item: DiagnosticsItem; readonly now: number; readonly sent: SentCell | undefined; readonly selected: boolean; readonly onSelect: () => void }) {
  const type = shownType(item.entry);
  return (
    <Button variant="plain" className="dg-row dg-entry" aria-pressed={selected} onClick={onSelect}>
      <span className="dg-time mono">{timeLabel(item.entry.at, now)}</span>
      <TypeLabel type={type} />
      <span className="dg-summary ellipsis">{summary(item.entry)}</span>
      <span className="dg-sent" data-state={sent?.state}>
        {sent !== undefined && <SentWord sent={sent} />}
      </span>
    </Button>
  );
}

/** The symbol with the word. A time says "Sent" to screen readers; the other states say theirs aloud already. */
function SentWord({ sent }: { readonly sent: SentCell }) {
  return (
    <>
      <StatusMark status={sent.mark} className="dg-sent-symbol" />
      {sent.state === "sent" && <span className="visually-hidden">Sent </span>}
      <span className={sent.state === "sent" ? "mono" : undefined}>{sent.word}</span>
    </>
  );
}

function EntryDetail({ item, now, sent }: { readonly item: DiagnosticsItem; readonly now: number; readonly sent: SentCell | undefined }) {
  return (
    <>
      <p className="dg-detail-meta">
        <TypeLabel type={shownType(item.entry)} />
        <span className="dg-time mono">{timeLabel(item.entry.at, now)}</span>
        {sent !== undefined && (
          <span className="dg-detail-sent" data-state={sent.state}>
            <StatusMark status={sent.mark} className="dg-sent-symbol" />
            {sent.at !== undefined ? `Sent ${timeLabel(sent.at, now)}` : sent.word} · {sent.gloss}
          </span>
        )}
        <span className="dg-size mono">{sizeLabel(item.text)}</span>
      </p>
      <h2 className="dg-detail-title">{summary(item.entry)}</h2>
      <h3 className="dg-exact">{TEXT.exact}</h3>
      <pre className="dg-text mono">{item.text}</pre>
    </>
  );
}

function TypeLabel({ type }: { readonly type: ShownType }) {
  return (
    <span className="dg-type-label" data-type={type}>
      <TypeIcon type={type} />
      {TYPE_WORD[type]}
    </span>
  );
}

function TypeIcon({ type }: { readonly type: ShownType }) {
  const Icon = TYPE_ICON[type];
  return (
    <span className="dg-symbol" data-type={type}>
      <Icon size={13} />
    </span>
  );
}

function BarStatus({ bar }: { readonly bar: Bar }) {
  if (bar.status === "idle") return null;
  const [status, text] =
    bar.status === "sending" ? (["checking", sendingLine(bar.count)] as const) : bar.status === "sent" ? (["passed", sentLine(bar.count, bar.kept)] as const) : (["failed", bar.status === "failed" ? failedLine(bar.count, bar.reason, bar.detail) : bar.text] as const);
  const reports = bar.status === "sent" ? reportIdText(bar.reports) : "";
  return (
    <p className="dg-status" role="status">
      <StatusMark status={status} className="dg-status-symbol" />
      <span>{text}</span>
      {reports !== "" && (
        <>
          <span className="dg-report-label">{TEXT.reportId}</span>
          <code className="dg-report mono">{reports}</code>
          <CopyButton copy={toClipboard(reports)} ariaLabel={TEXT.copyReportId} size="sm" />
          <span className="dg-report-hint">
            <SupportMailText text={TEXT.reportHint} />
          </span>
        </>
      )}
    </p>
  );
}
