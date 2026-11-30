// Settings > Privacy: what Tokama sends from this computer and where it goes, one row per outgoing
// call, in four groups that always come in the same order. Each row says what and when, where it
// goes, what is sent and its state now. The page has two controls: the Usage and diagnostics switch
// (with the support id) and the links to the pages that own the other settings. Opening it sends
// nothing: it reads the update state, the diagnostics settings and the sharing info the window
// already has. All text is React text, never HTML.
import type { DiagnosticsSettings, Setup } from "@tokama/core";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { ConnectionState, SharingAnswerResult, SharingInfo, TokamaBridge } from "../../shared/bridge.js";
import type { UpdateState } from "../../shared/update.js";
import { CHROME } from "../privacy/words.js";
import { Button } from "../ui/Button.js";
import { CopyButton, toClipboard } from "../ui/CopyButton.js";
import { ExternalLink } from "../ui/ExternalLink.js";
import { NOT_PUBLIC, SUPPORT_EMAIL, SupportMailText } from "../ui/SupportMail.js";
import { CommandsIcon, GitHostIcon, type IconProps, PrivacyNeverIcon, ServerIcon, TerminalIcon } from "../ui/icons.js";
import { DialogFrame, Modal } from "../ui/Modal.js";
import { StatusMark } from "../ui/status.js";
import { Switch } from "../ui/Switch.js";
import { BROWSER_NOTE, EVERY_ENTRY, FULL_LIST, GROUPS, type GroupId, NEVER_SENT, RECEIVER_KEEPS_DAYS, REGISTRIES_SHOWN, REGISTRY_HOSTS, type Row, SHARED_SENT, UNSHARED_SENT, UNSHARED_WHEN } from "./privacyFacts.js";
import { type RowState, sharingState, stateOf, type Target } from "./privacyState.js";

const TEXT = {
  heading: "Privacy",
  intro: "What Tokama sends from this computer, and where it goes.",
  localOnlyTitle: "Local-only mode",
  localOnly: "When on: no code and no results go to a cloud AI tool, and Tokama does not push. Steps and helpers need an AI that runs on this computer.",
  localOnlyOff: "Off",
  localOnlyWhy: "Cannot be turned on in this version: no local AI can run steps yet.",
  goesTo: "Goes to",
  whatIsSent: "What is sent",
  never: "Never sent to Tokama",
  noToolTitle: "No AI tool is set up, so nothing is sent.",
  noToolText: "Once one is ready, this part lists agent calls, helpers, web lookups, the login check and plan limits, with the tool's name.",
  noToolButton: "Open Get started",
  switchLabel: "Share usage and diagnostics",
  fullList: "The full list",
  hideFullList: "Hide the full list",
  privacyNotice: "Privacy notice · tokama.dev/privacy",
  review: "Review and answer",
  supportId: "Support id",
  supportIdOn: `Send this id to ${SUPPORT_EMAIL} when you report a problem. ${NOT_PUBLIC} With it we can find the entries of this install. It is random. We use it only to count usage and to find this install’s entries when you send it to us.`,
  supportIdOff: `There is no support id while sharing is off. To report a problem, press Send all on Diagnostics and send the report id it shows to ${SUPPORT_EMAIL}. ${NOT_PUBLIC}`,
  none: "None",
  copyId: "Copy support id",
  reset: "Reset id…",
  failed: "Could not change that. Try again.",
  moreRegistries: (count: number) => `and ${count} more`,
  fewerRegistries: "Show fewer",
  offTitle: "Turn sharing off?",
  offText: "Nothing more is sent, and the support id is removed from this computer.",
  offNote: `What was already sent stays on Tokama’s server for up to ${RECEIVER_KEEPS_DAYS} days, unless you choose to delete it now. Deleting cannot be undone.`,
  cancel: "Cancel",
  turnOff: "Turn off",
  turnOffDelete: "Turn off and delete what was sent",
  resetTitle: "Reset the support id?",
  resetText: "This install gets a new random id. Entries sent from now on carry the new id.",
  resetNote: `Entries already sent keep the old id, and are deleted after ${RECEIVER_KEEPS_DAYS} days. If you gave us the old id for a problem report, we can no longer match new entries to it. Entries not sent yet under the old id are deleted from this computer.`,
  resetButton: "Reset id",
} as const;

const GROUP_ICON: Record<GroupId, (props: IconProps) => ReactNode> = { tokama: ServerIcon, ai_tool: TerminalIcon, git_host: GitHostIcon, commands: CommandsIcon };

/** Text with `code` spans: what sits between backticks shows in the code font. */
function WithCode({ text }: { readonly text: string }) {
  return (
    <>
      {text.split("`").map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="mono">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

export interface PrivacyData {
  readonly update: UpdateState | undefined;
  readonly settings: DiagnosticsSettings | undefined;
  readonly info: SharingInfo | undefined;
  readonly reload: () => Promise<void>;
}

/**
 * What the page reads, once and again when the engine says the diagnostics changed: the update state
 * (and its changes), the sharing info and the diagnostics settings. Reads only; nothing is sent.
 */
export function usePrivacyData(bridge: TokamaBridge, connection: ConnectionState): PrivacyData {
  const [update, setUpdate] = useState<UpdateState | undefined>(undefined);
  const [info, setInfo] = useState<SharingInfo | undefined>(undefined);
  const [settings, setSettings] = useState<DiagnosticsSettings | undefined>(undefined);
  const latest = useRef(0);
  const connected = connection.status === "connected";
  useEffect(() => {
    let current = true;
    void bridge.getUpdate().then((state) => current && setUpdate(state), () => undefined);
    void bridge.getSharing().then((value) => current && setInfo(value), () => undefined);
    const stop = bridge.onUpdate((state) => setUpdate(state));
    return () => {
      current = false;
      stop();
    };
  }, [bridge]);
  const reload = useCallback(async () => {
    const load = ++latest.current;
    const reply = await bridge.query({ type: "diagnostics_settings" }).catch(() => undefined);
    if (load === latest.current) setSettings(reply?.ok === true ? reply.data : undefined);
  }, [bridge]);
  useEffect(() => bridge.onEvent(({ event }) => event.type === "diagnostics_changed" && connected && void reload()), [bridge, connected, reload]);
  useEffect(() => {
    if (connected) void reload();
    else setSettings(undefined);
    return () => {
      latest.current++;
    };
  }, [connected, reload]);
  return { update, settings, info, reload };
}

export interface PrivacyPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly setup: Setup | undefined;
  /** Opens the page a state links to. */
  readonly onOpen: (target: Target) => void;
  /** Opens the sharing question again, for a list that changed. */
  readonly onReviewSharing: () => void;
  /** A fixed time for tests; otherwise the clock. */
  readonly now?: number;
}

type Dialog = "off" | "reset";

export function PrivacyPage({ bridge, connection, setup, onOpen, onReviewSharing, now: fixedNow }: PrivacyPageProps) {
  const data = usePrivacyData(bridge, connection);
  const [dialog, setDialog] = useState<Dialog | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [fullList, setFullList] = useState(false);
  const now = fixedNow ?? Date.now();
  const view = sharingState({ settings: data.settings, info: data.info, deleted });
  // No AI tool ready: the group folds into one line. Before the setup is read the rows show.
  const noTool = setup !== undefined && !setup.health.clis.some((cli) => cli.installed);

  const apply = async (change: () => Promise<SharingAnswerResult>, after?: (result: SharingAnswerResult) => void) => {
    setBusy(true);
    setFailed(false);
    const result = await change().catch((): SharingAnswerResult => ({ ok: false, reason: "failed" }));
    if (!result.ok) setFailed(true);
    else after?.(result);
    await data.reload();
    setBusy(false);
  };
  const flip = () => {
    if (view.on === true) setDialog("off");
    else void apply(() => bridge.setSharing("share"), () => setDeleted(false));
  };
  const turnOff = (forget: boolean) => {
    setDialog(undefined);
    void apply(() => bridge.setSharing("dont_share", { forget }), (result) => setDeleted(result.ok && result.forget === "done"));
  };
  const reset = () => {
    setDialog(undefined);
    void apply(() => bridge.resetSupportId());
  };

  return (
    <section className="pv" aria-label={TEXT.heading}>
      <div className="pv-body">
        <header className="pv-head">
          <h1 className="pv-title">{TEXT.heading}</h1>
          <p className="pv-intro">{TEXT.intro}</p>
        </header>
        <div className="pv-local">
          <div>
            <h2 className="pv-local-title">{TEXT.localOnlyTitle}</h2>
            <p className="pv-local-text">{TEXT.localOnly}</p>
          </div>
          <div className="pv-local-state">
            <span className="pv-state-word">{TEXT.localOnlyOff}</span>
            <span className="pv-note">{TEXT.localOnlyWhy}</span>
          </div>
        </div>
        {GROUPS.map((group) => {
          const Icon = GROUP_ICON[group.id];
          const titleId = `pv-group-${group.id}`;
          return (
            <section key={group.id} className="pv-group" aria-labelledby={titleId}>
              <h2 id={titleId} className="pv-group-title">
                <Icon />
                {group.title}
              </h2>
              {group.id === "ai_tool" && noTool ? (
                <div className="pv-fold">
                  <div>
                    <p className="pv-fold-title">{TEXT.noToolTitle}</p>
                    <p className="pv-note">{TEXT.noToolText}</p>
                  </div>
                  <Button variant="secondary" onClick={() => onOpen("get-started")}>
                    {TEXT.noToolButton}
                  </Button>
                </div>
              ) : (
                group.rows.map((row) =>
                  row.id === "diagnostics" ? (
                    <div key={row.id}>
                      <RowView row={view.supportId === null ? { ...row, sent: UNSHARED_SENT, when: UNSHARED_WHEN } : { ...row, sent: SHARED_SENT }} stateCell={<SharingCell view={view} busy={busy} failed={failed} onFlip={flip} onOpen={onOpen} onReview={onReviewSharing} />} extra={<FullListLine open={fullList} onToggle={() => setFullList(!fullList)} />} />
                      {fullList && <FullList />}
                      {view.available && <SupportId id={view.supportId} busy={busy} onReset={() => setDialog("reset")} />}
                    </div>
                  ) : (
                    <RowView key={row.id} row={row} stateCell={<StateCell state={stateOf(row.id, { update: data.update, now })} onOpen={onOpen} />} />
                  ),
                )
              )}
            </section>
          );
        })}
        <section className="pv-group" aria-labelledby="pv-group-never">
          <h2 id="pv-group-never" className="pv-group-title">
            <PrivacyNeverIcon />
            {TEXT.never}
          </h2>
          <ul className="pv-never">
            {NEVER_SENT.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <p className="pv-note pv-browser-note">{BROWSER_NOTE}</p>
        </section>
      </div>
      {dialog === "off" && <TurnOffDialog onCancel={() => setDialog(undefined)} onTurnOff={turnOff} />}
      {dialog === "reset" && <ResetDialog onCancel={() => setDialog(undefined)} onReset={reset} />}
    </section>
  );
}

function RowView({ row, stateCell, extra }: { readonly row: Row; readonly stateCell: ReactNode; readonly extra?: ReactNode }) {
  const [allRegistries, setAllRegistries] = useState(false);
  return (
    <div className="pv-row" role="group" aria-label={row.name}>
      <div className="pv-what">
        <h3 className="pv-name">{row.name}</h3>
        <p className="pv-when">
          <WithCode text={row.when} />
        </p>
      </div>
      <div className="pv-goes">
        <span className="pv-label">{TEXT.goesTo}</span>
        {row.goes.map((part, index) =>
          "host" in part ? (
            <span key={index} className="pv-host mono">
              {part.host}
            </span>
          ) : "example" in part ? (
            <span key={index} className="pv-host mono">
              {part.example}
            </span>
          ) : "registries" in part ? (
            <span key={index} className="pv-registries">
              {(allRegistries ? REGISTRY_HOSTS : REGISTRY_HOSTS.slice(0, REGISTRIES_SHOWN)).map((host) => (
                <span key={host} className="pv-host mono">
                  {host}
                </span>
              ))}
              <Button variant="link" aria-expanded={allRegistries} onClick={() => setAllRegistries(!allRegistries)}>
                {allRegistries ? TEXT.fewerRegistries : TEXT.moreRegistries(REGISTRY_HOSTS.length - REGISTRIES_SHOWN)}
              </Button>
            </span>
          ) : (
            <span key={index} className="pv-goes-text">
              {part.text}
            </span>
          ),
        )}
        {row.goesNote !== undefined && <span className="pv-note">{row.goesNote}</span>}
      </div>
      <div className="pv-sent">
        <span className="pv-label">{TEXT.whatIsSent}</span>
        <p className="pv-sent-text">
          <WithCode text={row.sent} />
        </p>
        {row.id === "diagnostics" && <p className="pv-note">{EVERY_ENTRY}</p>}
        {extra}
      </div>
      <div className="pv-state">{stateCell}</div>
    </div>
  );
}

function StateCell({ state, onOpen }: { readonly state: RowState; readonly onOpen: (target: Target) => void }) {
  return (
    <>
      <span className="pv-state-word">
        {state.mark !== undefined && <StatusMark status={state.mark} />} {state.word}
      </span>
      {state.note !== undefined && <span className="pv-note">{state.note}</span>}
      {state.link !== undefined && (
        <Button variant="link" onClick={() => onOpen(state.link!.to)}>
          {state.link.label}
        </Button>
      )}
    </>
  );
}

function SharingCell({ view, busy, failed, onFlip, onOpen, onReview }: { readonly view: ReturnType<typeof sharingState>; readonly busy: boolean; readonly failed: boolean; readonly onFlip: () => void; readonly onOpen: (target: Target) => void; readonly onReview: () => void }) {
  return (
    <>
      {view.available && <Switch className="pv-switch" label={TEXT.switchLabel} on={view.on} pending={busy} disabled={view.review} onFlip={onFlip} />}
      <StateCell state={view.state} onOpen={onOpen} />
      {view.review && (
        <Button variant="secondary" onClick={onReview}>
          {TEXT.review}
        </Button>
      )}
      {failed && (
        <span className="pv-failed" role="alert">
          <StatusMark status="warning" /> {TEXT.failed}
        </span>
      )}
    </>
  );
}

function FullListLine({ open, onToggle }: { readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <Button variant="link" className="pv-full-toggle" aria-expanded={open} onClick={onToggle}>
      {open ? TEXT.hideFullList : TEXT.fullList}
    </Button>
  );
}

function FullList() {
  return (
    <div className="pv-full">
      <h4 className="pv-full-label">{FULL_LIST.sentLabel}</h4>
      <ul className="pv-full-list">
        {FULL_LIST.sent.map((text) => (
          <li key={text}>
            <span>
              <WithCode text={text} />
            </span>
          </li>
        ))}
      </ul>
      <h4 className="pv-full-label">{FULL_LIST.keptOutLabel}</h4>
      <ul className="pv-full-list">
        {FULL_LIST.keptOut.map((text) => (
          <li key={text}>
            <span>
              <WithCode text={text} />
            </span>
          </li>
        ))}
      </ul>
      <ExternalLink href={CHROME.privacyHref}>{TEXT.privacyNotice}</ExternalLink>
    </div>
  );
}

function SupportId({ id, busy, onReset }: { readonly id: string | null; readonly busy: boolean; readonly onReset: () => void }) {
  return (
    <div className="pv-id">
      <h3 className="pv-id-title">{TEXT.supportId}</h3>
      <p className="pv-id-text">
        <SupportMailText text={id === null ? TEXT.supportIdOff : TEXT.supportIdOn} />
      </p>
      {id === null ? (
        <p className="pv-id-none">{TEXT.none}</p>
      ) : (
        <div className="pv-id-line">
          <code className="pv-id-code mono">{id}</code>
          <CopyButton copy={toClipboard(id)} ariaLabel={TEXT.copyId} />
          <Button variant="secondary" disabled={busy} onClick={onReset}>
            {TEXT.reset}
          </Button>
        </div>
      )}
    </div>
  );
}

function TurnOffDialog({ onCancel, onTurnOff }: { readonly onCancel: () => void; readonly onTurnOff: (forget: boolean) => void }) {
  const titleId = useId();
  return (
    <Modal labelledBy={titleId} className="pv-dialog" onClose={onCancel}>
      <DialogFrame
        titleId={titleId}
        title={TEXT.offTitle}
        onClose={onCancel}
        footer={
          <>
            <Button variant="secondary" onClick={onCancel}>
              {TEXT.cancel}
            </Button>
            <Button variant="secondary" onClick={() => onTurnOff(false)}>
              {TEXT.turnOff}
            </Button>
            <Button variant="secondary" onClick={() => onTurnOff(true)}>
              {TEXT.turnOffDelete}
            </Button>
          </>
        }
      >
        <p>{TEXT.offText}</p>
        <p className="pv-note">{TEXT.offNote}</p>
      </DialogFrame>
    </Modal>
  );
}

function ResetDialog({ onCancel, onReset }: { readonly onCancel: () => void; readonly onReset: () => void }) {
  const titleId = useId();
  return (
    <Modal labelledBy={titleId} className="pv-dialog" onClose={onCancel}>
      <DialogFrame
        titleId={titleId}
        title={TEXT.resetTitle}
        onClose={onCancel}
        footer={
          <>
            <Button variant="secondary" onClick={onCancel}>
              {TEXT.cancel}
            </Button>
            <Button variant="secondary" onClick={onReset}>
              {TEXT.resetButton}
            </Button>
          </>
        }
      >
        <p>{TEXT.resetText}</p>
        <p className="pv-note">{TEXT.resetNote}</p>
      </DialogFrame>
    </Modal>
  );
}
