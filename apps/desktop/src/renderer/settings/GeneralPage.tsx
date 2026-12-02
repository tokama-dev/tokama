// Settings > General: the settings that apply to every AI tool. Today that is one box, "AI suggestions".
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { AiSuggestionsBox } from "./AiSuggestionsBox.js";

const TEXT = {
  heading: "General",
  intro: "Settings that apply to every AI tool.",
} as const;

export interface GeneralPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  /** Opened from a greyed "with AI" button: focus the switch of the AI suggestions box. */
  readonly focusSuggestions?: boolean;
  readonly onOpenPrivacy?: (() => void) | undefined;
}

export function GeneralPage({ bridge, connection, focusSuggestions = false, onOpenPrivacy }: GeneralPageProps) {
  return (
    <section className="general" aria-labelledby="general-heading">
      <div className="general-body">
        <h1 id="general-heading" className="general-heading">
          {TEXT.heading}
        </h1>
        <p className="general-intro">{TEXT.intro}</p>
        <AiSuggestionsBox bridge={bridge} connection={connection} focusSwitch={focusSuggestions} onOpenPrivacy={onOpenPrivacy} />
      </div>
    </section>
  );
}
