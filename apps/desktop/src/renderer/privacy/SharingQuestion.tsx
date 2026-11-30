// The sharing question: a dialog over whatever screen opens, once the engine is connected and
// before the crash prompt and What's new. Two outlined buttons of one size, none focused (the
// focus starts on the title); ✕ and Esc mean Don't share; a click outside does nothing. Nothing is
// sent before an answer. The answer goes to the main process, which changes the setting in its own order.
import { useEffect, useRef, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { Button } from "../ui/Button.js";
import { ExternalLink } from "../ui/ExternalLink.js";
import { DialogFrame, Modal } from "../ui/Modal.js";
import { StatusMark } from "../ui/status.js";
import { SupportMailText } from "../ui/SupportMail.js";
import { CHROME, LINE_MS, QUESTION } from "./words.js";

export type Answer = "share" | "dont_share";

type Phase = { readonly kind: "checking" } | { readonly kind: "asking"; readonly update: boolean } | { readonly kind: "done" };

/**
 * Whether the question shows, and what its buttons do. It asks when the user has not answered and
 * was shown it fewer than two times (a start with the question open and no answer counts as one),
 * or when they said Share for an older list than this build's. `usedBefore`: the user used Tokama
 * before sharing existed, so the question carries the line on what changes. `held`: the crash
 * prompt and What's new wait until the question is settled; a failed read counts as settled.
 */
export function useSharingQuestion(bridge: TokamaBridge, connection: ConnectionState, usedBefore: boolean) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<Answer | undefined>(undefined);
  const connected = connection.status === "connected";
  const checking = phase.kind === "checking";
  useEffect(() => {
    if (!connected || !checking) return;
    let current = true;
    const settle = (next: Phase) => {
      if (current) setPhase(next);
    };
    void (async () => {
      const info = await bridge.getSharing().catch(() => undefined);
      if (info === undefined || !info.available) return settle({ kind: "done" });
      const reply = await bridge.query({ type: "diagnostics_settings" }).catch(() => undefined);
      if (reply === undefined || !reply.ok) return settle({ kind: "done" });
      const { sharing } = reply.data;
      const unanswered = sharing.answer === null && sharing.asked < 2;
      const older = sharing.answer === "share" && sharing.listVersion !== info.listVersion;
      if (!current) return;
      if (!unanswered && !older) return settle({ kind: "done" });
      // Closing the app without an answer counts as one asking. The count is stored before the dialog shows, so a quit right after it appears cannot lose it.
      // When it is not stored (the engine went away, or the store failed), the dialog waits for the next start.
      const stored = await bridge.command({ type: "diagnostics_settings", asked: true }).catch(() => undefined);
      if (!current) return;
      if (stored === undefined || !stored.ok) return settle({ kind: "done" });
      settle({ kind: "asking", update: unanswered && usedBefore });
    })();
    return () => {
      current = false;
    };
  }, [bridge, connected, checking, usedBefore]);
  useEffect(() => {
    if (line === undefined) return;
    const timer = setTimeout(() => setLine(undefined), LINE_MS);
    return () => clearTimeout(timer);
  }, [line]);
  const answer = async (choice: Answer) => {
    if (busy) return;
    setBusy(true);
    const result = await bridge.setSharing(choice).catch(() => undefined);
    setBusy(false);
    // Not applied (the engine went away): the question stays, and the user can answer again.
    if (result === undefined || !result.ok) return;
    setPhase({ kind: "done" });
    setLine(choice);
  };
  return {
    /** The dialog is on screen. */
    open: connected && phase.kind === "asking",
    update: phase.kind === "asking" && phase.update,
    busy,
    answer,
    /** Asks the question again, from Settings, when the list changed; it does not count as an asking. */
    reopen: () => setPhase({ kind: "asking", update: false }),
    line,
    /** The crash prompt and What's new wait. */
    held: phase.kind === "asking" || (phase.kind === "checking" && connection.status !== "failed"),
  };
}

export interface SharingQuestionProps {
  /** Show the line on what changes for a user who used Tokama before sharing existed. */
  readonly update: boolean;
  readonly busy: boolean;
  readonly onAnswer: (answer: Answer) => void;
}

const TITLE_ID = "sharing-question-title";

export function SharingQuestion({ update, busy, onAnswer }: SharingQuestionProps) {
  const title = useRef<HTMLHeadingElement>(null);
  // None of the buttons has the focus: it starts on the title, so Enter chooses nothing.
  useEffect(() => title.current?.focus(), []);
  return (
    <Modal labelledBy={TITLE_ID} className="sharing-question" onClose={() => onAnswer("dont_share")}>
      <DialogFrame
        titleId={TITLE_ID}
        title={QUESTION.title}
        titleRef={title}
        closeLabel={CHROME.close}
        onClose={() => onAnswer("dont_share")}
        footer={
          <>
            <ExternalLink href={CHROME.privacyHref} className="sq-link">
              {QUESTION.privacyLink}
            </ExternalLink>
            <Button variant="secondary" size="lg" disabled={busy} onClick={() => onAnswer("dont_share")}>
              {QUESTION.dontShare}
            </Button>
            <Button variant="secondary" size="lg" disabled={busy} onClick={() => onAnswer("share")}>
              {QUESTION.share}
            </Button>
          </>
        }
      >
        <div className="sq-body">
          {update && <p className="sq-note">{QUESTION.updateNote}</p>}
          <p className="sq-intro">{QUESTION.intro}</p>
          <div className="sq-block">
            <h3 className="sq-label">{QUESTION.sharedLabel}</h3>
            <ul className="sq-list">
              {QUESTION.shared.map((text) => (
                <li key={text}>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="sq-block">
            <h3 className="sq-label">{QUESTION.neverLabel}</h3>
            <p className="sq-never">{QUESTION.never}</p>
          </div>
          <p className="sq-closing">{QUESTION.closing}</p>
          <p className="sq-closing">
            <SupportMailText text={CHROME.reportLine} />
          </p>
        </div>
      </DialogFrame>
    </Modal>
  );
}

/** The line after the answer: Share or Don't share (✕ and Esc too). It goes by itself; the screen decides when. */
export function SharingLine({ answer }: { readonly answer: Answer }) {
  return (
    <div className="sharing-line rise-in" role="status">
      <StatusMark status={answer === "share" ? "passed" : "unknown"} />
      <span>{answer === "share" ? CHROME.lineShare : CHROME.lineDontShare}</span>
    </div>
  );
}
