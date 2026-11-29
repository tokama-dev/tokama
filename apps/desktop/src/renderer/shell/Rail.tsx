// The icon rail: panel toggle, Board, Needs you, Insights, Settings, Attention, then at the bottom one icon per
// AI tool and the user. A mark on an icon means the user has to do something, never that something exists: a number
// on Needs you (1 to 9, then 9+), one "!" on any other icon. The reason is in the icon's name and its
// tooltip. The AI tools are the usage entry: each has a ring that fills to its fullest plan window (a
// meter with its own red "!" and "✕", not a call to act), hovering or focusing it shows that tool's
// plan limits, and clicking opens Insights at that tool's list. The Insights icon is always in the top
// group and opens the page as it was left; with no tool set up the bottom group is not there. Settings shows a "!" only while a crash report waits for an answer, and then opens on Diagnostics.
// Attention is in the rail only while something is broken, and opens a popup with the issues and
// how to fix them. A ready update shows above the user button while the sidebar is closed. The
// user button opens About. Needs you opens its page, Settings opens Settings.
import type { AgentSummary, AiCliId, Setup, UsageReport } from "@tokama/core";
import { type CSSProperties, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { brand } from "../brand/index.js";
import { railTools } from "../insights/usage-model.js";
import type { UpdateChipView } from "../../shared/update.js";
import { type CliIssue, type HealthProblem } from "../model.js";
import { UpdateRailIcon } from "../update/UpdateChip.js";
import { AttentionPopup, attentionName } from "./Attention.js";
import { RailTool } from "./RailTool.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useHostTip } from "../ui/useTip.js";
import { AttentionIcon, BoardIcon, InboxIcon, InsightsIcon, PanelIcon, SettingsIcon, UserIcon } from "../ui/icons.js";
import { Button, type ButtonProps } from "../ui/Button.js";
import { Badge } from "../ui/Badge.js";

const TEXT = {
  rail: "App",
  panel: "Sidebar",
  board: "Board",
  needsYou: "Needs you",
  outOfDate: "out of date",
  insights: "Insights",
  tools: "AI tools",
  settings: "Settings",
  attention: "Attention",
  crashWaiting: "Tokama stopped unexpectedly. Send the report?",
  about: "About Tokama",
} as const;

export interface RailProps {
  readonly panelOpen: boolean;
  /** The id of the sidebar, which the toggle controls while it is shown. */
  readonly panelId: string;
  readonly onTogglePanel: () => void;
  /** Items that need you; undefined when the count is out of date (the last load failed). */
  readonly needsYou: number | undefined;
  /** AI CLIs the engineer has to sign in to again. */
  readonly issues: readonly CliIssue[];
  /** Git and config problems; they count on Attention only. */
  readonly problems?: readonly HealthProblem[];
  /** Attention opened: the issues should be checked again. */
  readonly onAttention?: () => void;
  /** The plan windows the rings and tooltips show; undefined until loaded. */
  readonly usage?: UsageReport | undefined;
  readonly now?: number;
  /** The Insights page is the open view. */
  readonly insightsOpen?: boolean;
  /** Insights opens: at that tool's list when a tool icon was clicked, as it was left when the Insights icon was. */
  readonly onInsights?: (tool?: AiCliId) => void;
  /** Some tool's tooltip opened (true) or the last one closed (false): the numbers should be current while one shows. */
  readonly onInsightsTip?: (shown: boolean) => void;
  /** The agents working on each AI tool now, by name. */
  readonly running?: ReadonlyMap<AiCliId, readonly string[]>;
  /** About is the open view; the Board button then leads back. */
  readonly aboutOpen: boolean;
  /** The Needs you page is the open view. */
  readonly needsYouOpen: boolean;
  readonly onBoard: () => void;
  readonly onNeedsYou: () => void;
  readonly onAbout: () => void;
  readonly onSettings: () => void;
  /** The setup: which AI tools are installed, and each one's login and version. */
  readonly setup?: Setup | undefined;
  /** A crash report waits for an answer and asking after a crash is on: Settings shows "!". */
  readonly crashWaiting?: boolean;
  /** A ready update, shown above the user button while the sidebar is closed (its chip shows there when it is open). */
  readonly update?: { readonly view: UpdateChipView; readonly onActivate: () => void; readonly onOpenNotes: () => void };
}

export { TIP_CLOSE_MS, TIP_OPEN_MS } from "../ui/useTip.js";

/** No agent works on the tool. */
const NONE: readonly string[] = [];
const NO_AGENTS: readonly AgentSummary[] = [];

/** "Needs you · 2", or just "Needs you" when there are none. */
const withCount = (label: string, count: number) => (count > 0 ? `${label} · ${count}` : label);

/** "Settings · Tokama stopped unexpectedly. Send the report?": the icon's name, then the reason for its mark. */
const withCause = (label: string, cause: string | undefined) => (cause === undefined ? label : `${label} · ${cause}`);

/** A rail button whose name also shows in the shared tooltip, to its right, on hover and keyboard focus. */
function RailButton({ label, tipOff = false, children, ...props }: Omit<ButtonProps, "aria-label" | "title" | "variant" | "className"> & { readonly label: string; /** No tooltip now (the Attention popup is open). */ readonly tipOff?: boolean }) {
  const { ref, open } = useHostTip(!tipOff);
  const anchor = `--rail-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <Button variant="plain" className="rail-button" aria-label={label} style={{ anchorName: anchor } as CSSProperties} {...props}>
      {children}
      <span ref={ref} hidden />
      {open && !tipOff && (
        <Tooltip id={`${anchor.slice(2)}-tip`} anchor={anchor} className="rail-tip" decorative>
          {label}
        </Tooltip>
      )}
    </Button>
  );
}

interface AttentionButtonProps {
  readonly issues: readonly CliIssue[];
  readonly problems: readonly HealthProblem[];
  /** The popup opened: the issues should be checked again. */
  readonly onOpen: (() => void) | undefined;
  /** Where the focus goes when the last issue is gone while it was on the button. */
  readonly returnFocus: RefObject<HTMLButtonElement | null>;
}

/**
 * The Attention icon and its popup. The rail renders it only while something is broken, so the popup
 * (its state lives here) goes with the last issue, and so does the focus if it was on the button.
 */
function AttentionButton({ issues, problems, onOpen, returnFocus }: AttentionButtonProps) {
  const popupId = useId();
  const [popupOpen, setPopupOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setPopupOpen(false);
    // A press anywhere outside the Attention button and its popup closes the popup.
    const onPress = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setPopupOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPress);
    };
  }, []);
  // The cleanup runs before the button leaves the page, while the focus is still on it.
  useLayoutEffect(
    () => () => {
      if (wrapper.current?.contains(document.activeElement) === true) returnFocus.current?.focus();
    },
    [returnFocus],
  );
  const label = withCause(TEXT.attention, attentionName(issues, problems));
  return (
    <div className="attention" ref={wrapper}>
      <RailButton
        label={label}
        tipOff={popupOpen}
        data-tone="fail"
        aria-haspopup="dialog"
        aria-expanded={popupOpen}
        aria-controls={popupOpen ? popupId : undefined}
        onClick={() => {
          if (!popupOpen) onOpen?.();
          setPopupOpen(!popupOpen);
        }}
      >
        <AttentionIcon />
      </RailButton>
      {popupOpen && <AttentionPopup id={popupId} issues={issues} problems={problems} />}
    </div>
  );
}

export function Rail({ panelOpen, panelId, onTogglePanel, needsYou, issues, problems = [], onAttention, usage, now = Date.now(), insightsOpen = false, onInsights, onInsightsTip, running, aboutOpen, needsYouOpen, onBoard, onNeedsYou, onAbout, onSettings, setup, crashWaiting = false, update }: RailProps) {
  const attention = issues.length + problems.length;
  const boardButton = useRef<HTMLButtonElement>(null);
  // The usage reloads while any tool's tooltip shows. Each tool opens and closes its own, and moving
  // from one to the next closes the first as the second opens, so the rail reports only the
  // change between "some tooltip shows" and "none does".
  const shownTips = useRef(new Set<AiCliId>());
  const tipHeard = useRef(onInsightsTip);
  tipHeard.current = onInsightsTip;
  const [lastOpened, setLastOpened] = useState<AiCliId | undefined>(undefined);
  const onTip = useCallback((cliId: AiCliId, shown: boolean) => {
    if (shown) setLastOpened(cliId);
    const tips = shownTips.current;
    const before = tips.size > 0;
    if (shown) tips.add(cliId);
    else tips.delete(cliId);
    if (tips.size > 0 !== before) tipHeard.current?.(tips.size > 0);
  }, []);
  const tools = railTools(usage, setup, issues);
  const settingsLabel = withCause(TEXT.settings, crashWaiting ? TEXT.crashWaiting : undefined);
  const needsYouLabel = needsYou === undefined ? `${TEXT.needsYou} · ${TEXT.outOfDate}` : withCount(TEXT.needsYou, needsYou);
  return (
    <nav className="rail" aria-label={TEXT.rail}>
      <img className="rail-mark" src={brand.mark32Url} alt={brand.name} width={22} height={22} />
      <Button
        variant="plain"
        className="rail-button"
        aria-label={TEXT.panel}
        title={TEXT.panel}
        aria-pressed={panelOpen}
        aria-controls={panelOpen ? panelId : undefined}
        onClick={onTogglePanel}
      >
        <PanelIcon />
      </Button>
      <Button variant="plain" className="rail-button" ref={boardButton} aria-label={TEXT.board} title={TEXT.board} aria-current={aboutOpen || needsYouOpen || insightsOpen ? undefined : "page"} onClick={onBoard}>
        <BoardIcon />
      </Button>
      <RailButton label={needsYouLabel} data-tone={needsYou !== undefined && needsYou > 0 ? "warn" : undefined} aria-current={needsYouOpen ? "page" : undefined} onClick={onNeedsYou}>
        <InboxIcon />
        <Badge count={needsYou ?? 0} tone="warn" />
      </RailButton>
      <RailButton label={TEXT.insights} aria-current={insightsOpen ? "page" : undefined} onClick={() => onInsights?.()}>
        <InsightsIcon />
      </RailButton>
      <RailButton label={settingsLabel} onClick={onSettings}>
        <SettingsIcon />
        {crashWaiting && <Badge count={1} tone="warn" symbol="!" />}
      </RailButton>
      {attention > 0 && <AttentionButton issues={issues} problems={problems} onOpen={onAttention} returnFocus={boardButton} />}
      <div className="rail-spacer" />
      {update !== undefined && <UpdateRailIcon view={update.view} onActivate={update.onActivate} onOpenNotes={update.onOpenNotes} />}
      {tools.length > 0 && (
        <div role="group" aria-label={TEXT.tools} className="rail-tools">
          {tools.map((cliId) => (
            <RailTool
              key={cliId}
              cliId={cliId}
              usage={usage}
              issue={issues.find((issue) => issue.cliId === cliId)}
              health={setup?.health.clis.find((entry) => entry.cliId === cliId)}
              running={running?.get(cliId) ?? NONE}
              agents={setup?.agents ?? NO_AGENTS}
              now={now}
              onInsights={onInsights}
              onTip={onTip}
              lastOpened={lastOpened}
            />
          ))}
        </div>
      )}
      <Button variant="plain" className="rail-user" aria-label={TEXT.about} title={TEXT.about} aria-current={aboutOpen ? "page" : undefined} onClick={onAbout}>
        <UserIcon />
      </Button>
    </nav>
  );
}

