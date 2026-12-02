// Settings > General: "AI suggestions", the one switch for every small AI job Tokama
// does when a button marked "with AI" is clicked, the tool and model it picked by itself, and the
// list of those jobs. The switch is saved at once, by the engine, and is a signed command. The
// text comes from the engine as React text, never as HTML.
import type { HelpersResult } from "@tokama/core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { Button } from "../ui/Button.js";
import { TipRow } from "../ui/HelpTip.js";
import { SuggestIcon } from "../ui/icons.js";
import { Switch } from "../ui/Switch.js";

export const AI_SUGGESTIONS_TEXT = {
  title: "AI suggestions",
  line: "Small AI jobs Tokama does for you when you click a button marked “with AI”. They use a small model on your AI tool, read only what the button says, and never change files.",
  runsOn: "Runs on",
  noTool: "No AI tool ready",
  localOnly: "Off in Local AI only · needs a cloud AI tool · ",
  privacy: "Settings › Privacy",
  list: "What AI suggestions do",
  failed: "Could not save that.",
} as const;

/** The engine's words for a pick that is missing because local-only mode is on. */
const LOCAL_ONLY_PREFIX = "Local-only mode";

export interface AiSuggestionsBoxProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  /** Move the focus to the switch once the box is read: a link from a greyed button lands here. */
  readonly focusSwitch?: boolean;
  readonly onOpenPrivacy?: (() => void) | undefined;
}

export function AiSuggestionsBox({ bridge, connection, focusSwitch = false, onOpenPrivacy }: AiSuggestionsBoxProps) {
  const [data, setData] = useState<HelpersResult | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const box = useRef<HTMLElement>(null);
  const titleId = useId();
  const focused = useRef(false);
  const connected = connection.status === "connected";

  const read = useCallback(() => {
    void bridge
      .query({ type: "helpers" })
      .then((reply) => reply.ok && setData(reply.data))
      .catch(() => undefined);
  }, [bridge]);
  useEffect(() => {
    if (connected) read();
  }, [connected, read]);
  // The switch is also changed from another window: the engine says so with a setup change.
  useEffect(() => bridge.onEvent(({ event }) => event.type === "setup_changed" && read()), [bridge, read]);

  useEffect(() => {
    if (!focusSwitch || data === undefined || focused.current) return;
    focused.current = true;
    box.current?.scrollIntoView?.({ block: "end" });
    box.current?.querySelector<HTMLElement>("[role=switch]")?.focus();
  }, [focusSwitch, data]);

  const flip = async (): Promise<void> => {
    if (data === undefined || pending) return;
    setPending(true);
    setProblem(undefined);
    const reply = await bridge.command({ type: "set_ai_suggestions", on: !data.enabled }).catch((error: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(error) } }));
    setPending(false);
    if (reply.ok) read();
    else setProblem(reply.error.message);
  };

  if (data === undefined) return null;
  const localOnly = data.pick === undefined && data.helpers.some((helper) => helper.problem?.startsWith(LOCAL_ONLY_PREFIX) === true);
  return (
    <section ref={box} className="ai-sug" aria-label={AI_SUGGESTIONS_TEXT.title}>
      <div className="ai-sug-head">
        <h2 id={titleId}>{AI_SUGGESTIONS_TEXT.title}</h2>
        <Switch labelledBy={titleId} on={data.enabled} pending={pending} onFlip={() => void flip()} />
      </div>
      <p className="ai-sug-line">{AI_SUGGESTIONS_TEXT.line}</p>
      {problem !== undefined && (
        <p className="ai-sug-failed" role="alert">
          {AI_SUGGESTIONS_TEXT.failed} {problem}
        </p>
      )}
      <div className="ai-sug-runs">
        <span className="ai-sug-runs-label">{AI_SUGGESTIONS_TEXT.runsOn}</span>{" "}
        {data.pick !== undefined ? (
          <span>
            {data.pick.name} · <span className="ai-sug-model">{data.pick.model}</span>
          </span>
        ) : localOnly ? (
          <span>
            {AI_SUGGESTIONS_TEXT.localOnly}
            {onOpenPrivacy === undefined ? (
              AI_SUGGESTIONS_TEXT.privacy
            ) : (
              <Button variant="link" onClick={onOpenPrivacy}>
                {AI_SUGGESTIONS_TEXT.privacy}
              </Button>
            )}
          </span>
        ) : (
          <span>{AI_SUGGESTIONS_TEXT.noTool}</span>
        )}
      </div>
      <ul className="ai-sug-list" aria-label={AI_SUGGESTIONS_TEXT.list}>
        {data.helpers.map((helper) => (
          <TipRow key={helper.helperId} text={helper.about} className="ai-sug-item">
            <SuggestIcon />
            <span>{helper.name}</span> <span className="ai-sug-where">· {helper.where}</span>
          </TipRow>
        ))}
      </ul>
    </section>
  );
}
