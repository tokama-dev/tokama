// The sidebar is navigation only: "+ New work", "All work", then WORKFLOWS and REPOS. Each row
// carries badges (needs you, failed today) that show only above zero, All work also says how many run, and a "+" that
// appears on hover or focus. Items are never listed here: they appear in the main area. The
// engine's health sits under "+ New work". Engine text (names) is rendered as React text only.
import type { BoardCount, ItemRecord, Setup } from "@tokama/core";
import { type CSSProperties, Fragment, type ReactNode, useEffect, useId, useRef } from "react";
import type { ConnectionState } from "../../shared/bridge.js";
import { RepoMenu } from "../repos/RepoMenu.js";
import { ALL_WORK, type Badge, badgesOf, inView, NO_REPO, NO_REPO_WORD, needsYouCount, runningCount, sameView, type View, viewKey } from "../model.js";
import type { Section } from "../useViewState.js";
import { EngineHealth, StaleEngineNote } from "./ConnectionStatus.js";
import { pickChip, type SidebarChipCandidate } from "./sidebar-chip.js";
import { AllWorkIcon, RepoIcon } from "../ui/icons.js";
import { WorkflowIcon } from "./WorkflowIcon.js";
import { Button } from "../ui/Button.js";
import { StatusCounts } from "../ui/Badge.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useTip } from "../ui/useTip.js";

const TEXT = {
  panel: "Sidebar",
  newWork: "+ New work",
  setUpFirst: (word: string) => `Set up an AI CLI first: ${word.toLowerCase()}`,
  noRepos: "No repos added yet.",
  thisMachine: "This machine",
  allWork: "All work",
  running: (count: number) => `${count} running`,
  workflows: "Workflows",
  repos: "Repos",
  collapse: (section: string) => `Collapse ${section}`,
  expand: (section: string) => `Expand ${section}`,
  start: (name: string) => `Start ${name}`,
  quickTask: (repo: string) => `Quick task in ${repo}`,
  addRepo: "+ Add repo",
  stale: "Out of date: the last update failed",
} as const;

export interface SidebarProps {
  readonly id: string;
  readonly connection: ConnectionState;
  /** Undefined until the first load. */
  readonly setup: Setup | undefined;
  /** The open items. */
  readonly items: readonly ItemRecord[];
  /** The finished items, counted. */
  readonly counts: readonly BoardCount[];
  /** The items are from an earlier load: the last one failed. */
  readonly stale: boolean;
  readonly now: number;
  readonly view: View;
  readonly onSelectView: (view: View) => void;
  readonly collapsed: ReadonlySet<Section>;
  readonly onToggleSection: (section: Section) => void;
  /** "+ New work": opens the input as it is. */
  readonly onNewWork: () => void;
  /** The "+" on a workflow row (that workflow) or a repo row (that repo): opens the input filled in. */
  readonly onStartIn: (view: View) => void;
  /** "+ Add repo": opens the folder picker. */
  readonly onAddRepo: () => void;
  /** Opens the Edit repo dialog for a repo. */
  readonly onEditRepo: (repoId: string) => void;
  /** Removes a repo; resolves to the engine's message when it refused. */
  readonly onRemoveRepo: (repoId: string) => Promise<string | undefined>;
  /** What may take the chip slot at the foot; the one with the highest priority shows. */
  readonly chips?: readonly SidebarChipCandidate[];
  /** A card above the chip slot, such as the release notes. */
  readonly foot?: ReactNode;
  /** Why no work can start: the status word of the AI CLI row of the checklist ("Not installed"). "+ New work" then says so on hover and focus. */
  readonly newWorkBlock?: string | undefined;
}

export function Sidebar(props: SidebarProps) {
  const { id, connection, setup, items, counts, stale, now, view, onSelectView, collapsed, onToggleSection, onNewWork, onStartIn, onAddRepo, onEditRepo, onRemoveRepo, chips = [], foot } = props;
  const workflows = (setup?.workflows ?? []).map((workflow) => ({ view: { kind: "workflow", id: workflow.id } as const, name: workflow.name, icon: <WorkflowIcon icon={workflow.icon} color={workflow.color} /> }));
  const repos = (setup?.repos ?? []).map((repo) => ({ view: { kind: "repo", id: repo.id } as const, name: repo.id, removable: repo.sample !== true }));
  // "No repo" is a way to filter only where it can hold something: a workflow that may run with no repo.
  const showNoRepo = setup?.workflows.some((workflow) => workflow.start.repoOptional === true) ?? false;
  // A removed repo's row takes the focus with it: "+ Add repo" gets it instead of the page.
  const addRepo = useRef<HTMLButtonElement>(null);
  const repoCount = repos.length;
  const lastRepoCount = useRef(repoCount);
  useEffect(() => {
    const shrank = repoCount < lastRepoCount.current;
    lastRepoCount.current = repoCount;
    if (shrank && (document.activeElement === null || document.activeElement === document.body)) addRepo.current?.focus();
  }, [repoCount]);
  const chip = pickChip(chips);
  const badges = (inScope: (entry: Pick<ItemRecord, "workflowId" | "repoIds">) => boolean) => badgesOf(items.filter(inScope), counts.filter(inScope), now);
  const row = (entry: { readonly view: View; readonly name: string }, icon: ReactNode, startLabel: string, mono = false, menu?: ReactNode) => (
    <Row
      key={viewKey(entry.view)}
      name={entry.name}
      icon={icon}
      mono={mono}
      badges={badges((item) => inView(item, entry.view))}
      selected={sameView(view, entry.view)}
      startLabel={startLabel}
      onStart={() => onStartIn(entry.view)}
      onSelect={() => onSelectView(entry.view.kind === "repo" && sameView(view, entry.view) ? ALL_WORK : entry.view)}
      menu={menu}
    />
  );
  return (
    <aside className="panel" id={id} aria-label={TEXT.panel} data-stale={stale || undefined}>
      <NewWorkButton noRepos={setup !== undefined && setup.repos.length === 0} block={props.newWorkBlock} onNewWork={onNewWork} />
      <p className="engine-line">
        {TEXT.thisMachine}
        <EngineHealth state={connection} />
      </p>
      <StaleEngineNote state={connection} />
      {stale && (
        <p className="stale" role="status">
          <span className="symbol" aria-hidden="true">
            !
          </span>
          {TEXT.stale}
        </p>
      )}
      <Row
        name={TEXT.allWork}
        icon={<AllWorkIcon />}
        badges={badges(() => true)}
        running={runningCount(items)}
        selected={sameView(view, ALL_WORK)}
        onSelect={() => onSelectView(ALL_WORK)}
      />
      <SectionHeading section="workflows" title={TEXT.workflows} collapsed={collapsed} onToggle={onToggleSection} summary={badges((item) => workflows.some((w) => inView(item, w.view)))} />
      {!collapsed.has("workflows") && workflows.map((entry) => row(entry, entry.icon, TEXT.start(entry.name)))}
      <SectionHeading section="repos" title={TEXT.repos} collapsed={collapsed} onToggle={onToggleSection} summary={badges((item) => repos.some((r) => inView(item, r.view)))} />
      {!collapsed.has("repos") && (
        <>
          {repos.map((entry) => row(entry, <RepoIcon />, TEXT.quickTask(entry.name), true, entry.removable && <RepoMenu name={entry.name} waiting={needsYouCount(items.filter((item) => inView(item, entry.view)))} onEdit={() => onEditRepo(entry.view.id)} onRemove={() => onRemoveRepo(entry.view.id)} />))}
          {showNoRepo && (
            <Row name={NO_REPO_WORD} icon={<RepoIcon />} badges={badges((item) => inView(item, NO_REPO))} selected={sameView(view, NO_REPO)} onSelect={() => onSelectView(sameView(view, NO_REPO) ? ALL_WORK : NO_REPO)} />
          )}
          {setup !== undefined && repos.length === 0 && <p className="sb-empty">{TEXT.noRepos}</p>}
          <Button variant="plain" ref={addRepo} className="sb-add" onClick={onAddRepo}>
            {TEXT.addRepo}
          </Button>
        </>
      )}
      {/* Last in the panel, so Tab reaches it after the rest; a polite live region, so the card or chip is announced once it comes. */}
      <div className="sb-foot" aria-live="polite">
        {foot}
        {chip !== undefined && <Fragment key={chip.id}>{chip.node}</Fragment>}
      </div>
    </aside>
  );
}

/**
 * "+ New work". With no repo it is off. With an AI CLI that is not ready it is off too, but stays
 * reachable (aria-disabled, not disabled), so hover and keyboard focus can tell why.
 */
function NewWorkButton({ noRepos, block, onNewWork }: { readonly noRepos: boolean; readonly block: string | undefined; readonly onNewWork: () => void }) {
  const tip = useTip(undefined, block === undefined);
  const id = useId();
  const anchor = `--new-work-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  const blocked = block !== undefined;
  const reason = blocked ? TEXT.setUpFirst(block) : undefined;
  return (
    <span className="new-work-wrap" {...tip.triggers}>
      <Button
        variant="plain"
        className="new-work"
        disabled={noRepos}
        aria-disabled={blocked || undefined}
        aria-describedby={blocked ? id : undefined}
        style={{ anchorName: anchor } as CSSProperties}
        onClick={blocked ? undefined : onNewWork}
      >
        {TEXT.newWork}
      </Button>
      {blocked && <span id={id} className="visually-hidden">{reason}</span>}
      {tip.open && reason !== undefined && (
        <Tooltip id={`${id}-tip`} anchor={anchor} className="new-work-tip">
          {reason}
        </Tooltip>
      )}
    </span>
  );
}

interface SectionHeadingProps {
  readonly section: Section;
  readonly title: string;
  readonly collapsed: ReadonlySet<Section>;
  readonly onToggle: (section: Section) => void;
  /** The section's badges, shown only while it is collapsed. */
  readonly summary: readonly Badge[];
}

function SectionHeading({ section, title, collapsed, onToggle, summary }: SectionHeadingProps) {
  const closed = collapsed.has(section);
  return (
    <h2 className="panel-heading">
      <Button
        variant="plain"
        className="section-toggle"
        aria-expanded={!closed}
        aria-label={closed ? TEXT.expand(title) : TEXT.collapse(title)}
        onClick={() => onToggle(section)}
      >
        <span aria-hidden="true">{closed ? "▸" : "▾"}</span>
        <span>{title}</span>
      </Button>
      {closed && <StatusCounts counts={summary} />}
    </h2>
  );
}

interface RowProps {
  readonly name: string;
  readonly icon: ReactNode;
  readonly badges: readonly Badge[];
  /** How many items run now, said in words before the badges; none at zero. */
  readonly running?: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly mono?: boolean;
  /** The label of the "+" shown on hover. */
  readonly startLabel?: string;
  readonly onStart?: () => void;
  /** Row actions after the "+", such as the repo menu. */
  readonly menu?: ReactNode;
}

function Row({ name, icon, badges, running = 0, selected, onSelect, mono, startLabel, onStart, menu }: RowProps) {
  return (
    <div className="sb-row" data-selected={selected || undefined}>
      <Button variant="plain" className="sb-main" aria-current={selected ? "page" : undefined} onClick={onSelect}>
        <span className="sb-icon">{icon}</span>
        <span className={mono ? "ellipsis mono" : "ellipsis"}>{name}</span>
        {running > 0 && <span className="sb-running">{TEXT.running(running)}</span>}
        <StatusCounts counts={badges} />
      </Button>
      {startLabel !== undefined && (
        <Button variant="plain" className="sb-plus" aria-label={startLabel} title={startLabel} onClick={onStart}>
          +
        </Button>
      )}
      {menu}
    </div>
  );
}

