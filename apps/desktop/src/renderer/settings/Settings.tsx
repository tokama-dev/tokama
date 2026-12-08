// Settings, its own space: a settings nav takes the place of the rail and the sidebar, with Back,
// then the settings pages by group. Only pages that work are listed; a page that is not built yet
// stays in ENTRIES with `shown: false`. To bring it back, add its SettingsPage member and render
// branch, then give the entry that `id` and `shown: true`. List-type pages fill the two panes to
// the right of the nav.
import type { Setup } from "@tokama/core";
import { useState, type ComponentType } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { AgentIcon, BellIcon, BookIcon, GeneralIcon, PlugIcon, PrivacyIcon, PulseIcon, WorkflowListIcon, TerminalIcon } from "../ui/icons.js";
import { WorkflowsPage } from "../workflows/WorkflowsPage.js";
import { AgentsPage } from "./AgentsPage.js";
import type { AgentTarget } from "./describe.js";
import { AiClisPage } from "./AiClisPage.js";
import { ConnectionsPage } from "./ConnectionsPage.js";
import { DiagnosticsPage } from "./DiagnosticsPage.js";
import { GeneralPage } from "./GeneralPage.js";
import { NotificationsPage } from "./NotificationsPage.js";
import { PrivacyPage } from "./PrivacyPage.js";
import type { Target } from "./privacyState.js";
import { ReposPage } from "./ReposPage.js";
import { Button } from "../ui/Button.js";

type NavIcon = ComponentType;

const TEXT = { nav: "Settings", back: "← Back", title: "Settings" } as const;

export type SettingsPage = "general" | "notifications" | "connections" | "repos" | "workflows" | "agents" | "ai-clis" | "diagnostics" | "privacy";

type Entry = { readonly group: string; readonly label: string } & (
  | { readonly shown: true; readonly id: SettingsPage; readonly icon: NavIcon }
  /** A page that is not built yet: it has no page id. */
  | { readonly shown: false; readonly id?: undefined }
);

/** The first entry of the nav, above every group and with no group name of its own. */
const GENERAL = { id: "general", label: "General", Icon: GeneralIcon } as const;

const ENTRIES: readonly Entry[] = [
  { group: "Personal", label: "Notifications", id: "notifications", icon: BellIcon, shown: true },
  { group: "Personal", label: "Diagnostics", id: "diagnostics", icon: PulseIcon, shown: true },
  { group: "Personal", label: "Privacy", id: "privacy", icon: PrivacyIcon, shown: true },
  { group: "Setup", label: "Connections", id: "connections", icon: PlugIcon, shown: true },
  { group: "Setup", label: "Repos", id: "repos", icon: BookIcon, shown: true },
  { group: "Setup", label: "Workflows", id: "workflows", icon: WorkflowListIcon, shown: true },
  { group: "Setup", label: "Agents", id: "agents", icon: AgentIcon, shown: true },
  { group: "Engine", label: "AI CLIs", id: "ai-clis", icon: TerminalIcon, shown: true },
  { group: "Engine", label: "Local models", shown: false },
  { group: "Engine", label: "Git & worktrees", shown: false },
  { group: "Engine", label: "Run limits", shown: false },
];

/** The groups with their listed pages; a group with no listed page is left out. */
const shownGroups = (): readonly { readonly name: string; readonly pages: readonly { readonly id: SettingsPage; readonly label: string; readonly Icon: NavIcon }[] }[] => {
  const groups = new Map<string, { id: SettingsPage; label: string; Icon: NavIcon }[]>();
  for (const entry of ENTRIES) {
    if (!entry.shown) continue;
    groups.set(entry.group, [...(groups.get(entry.group) ?? []), { id: entry.id, label: entry.label, Icon: entry.icon }]);
  }
  return [...groups].map(([name, pages]) => ({ name, pages }));
};

export interface SettingsProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly setup: Setup | undefined;
  readonly onBack: () => void;
  /** The page Settings opens on. Default: Agents. */
  readonly initialPage?: SettingsPage;
  /** On the Agents page: the agent to select first. */
  readonly initialAgent?: AgentTarget;
  /** On the General page: scroll to the AI suggestions box and focus its switch (a greyed "with AI" button sent us). */
  readonly focusAiSuggestions?: boolean;
  /** The Privacy page's links to the screens outside Settings, and the sharing question for a changed list. */
  readonly onOpenAbout?: () => void;
  readonly onOpenInsights?: () => void;
  readonly onOpenGetStarted?: () => void;
  readonly onReviewSharing?: () => void;
}

/** The Settings page each Privacy link opens; the others leave Settings. */
const INNER: Partial<Record<Target, SettingsPage>> = { diagnostics: "diagnostics", workflows: "workflows", "ai-clis": "ai-clis", repos: "repos" };

export function Settings({ bridge, connection, setup, onBack, initialPage = "agents", initialAgent, focusAiSuggestions = false, onOpenAbout, onOpenInsights, onOpenGetStarted, onReviewSharing }: SettingsProps) {
  const [page, setPage] = useState<SettingsPage>(initialPage);
  // The agent the Agents page selects first: the one a screen sent us to, then the one picked on another page.
  const [agent, setAgent] = useState<AgentTarget | undefined>(initialAgent);
  const openAgent = (target: AgentTarget) => {
    setAgent(target);
    setPage("agents");
  };
  const openFromPrivacy = (target: Target) => {
    const inner = INNER[target];
    if (inner !== undefined) setPage(inner);
    else if (target === "about") onOpenAbout?.();
    else if (target === "insights") onOpenInsights?.();
    else onOpenGetStarted?.();
  };
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label={TEXT.nav}>
        <Button variant="quiet" className="settings-back" onClick={onBack}>
          {TEXT.back}
        </Button>
        <p className="settings-title">{TEXT.title}</p>
        <Button variant="plain" className="settings-entry" aria-current={page === GENERAL.id ? "page" : undefined} onClick={() => setPage(GENERAL.id)}>
          <GENERAL.Icon />
          {GENERAL.label}
        </Button>
        {shownGroups().map((group) => (
          <div key={group.name} className="settings-group" role="group" aria-label={group.name}>
            <span className="settings-group-name" aria-hidden="true">
              {group.name}
            </span>
            {group.pages.map(({ id, label, Icon }) => (
              <Button variant="plain" key={id} className="settings-entry" aria-current={id === page ? "page" : undefined} onClick={() => setPage(id)}>
                <Icon />
                {label}
              </Button>
            ))}
          </div>
        ))}
      </nav>
      {page === "general" ? (
        <GeneralPage bridge={bridge} connection={connection} focusSuggestions={focusAiSuggestions} onOpenPrivacy={() => setPage("privacy")} />
      ) : page === "notifications" ? (
        <NotificationsPage bridge={bridge} />
      ) : page === "connections" ? (
        <ConnectionsPage bridge={bridge} connection={connection} setup={setup} />
      ) : page === "repos" ? (
        <ReposPage bridge={bridge} connection={connection} setup={setup} />
      ) : page === "workflows" ? (
        <WorkflowsPage bridge={bridge} connection={connection} agents={setup?.agents ?? []} connections={setup?.connections ?? []} onOpenAgent={openAgent} />
      ) : page === "ai-clis" ? (
        <AiClisPage bridge={bridge} connection={connection} setup={setup} />
      ) : page === "diagnostics" ? (
        <DiagnosticsPage bridge={bridge} connection={connection} onOpenPrivacy={() => setPage("privacy")} />
      ) : page === "privacy" ? (
        <PrivacyPage bridge={bridge} connection={connection} setup={setup} onOpen={openFromPrivacy} onReviewSharing={() => onReviewSharing?.()} />
      ) : (
        <AgentsPage bridge={bridge} connection={connection} setup={setup} initialAgent={agent} />
      )}
    </div>
  );
}
