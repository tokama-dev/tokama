// The body of the Insights tooltip in the rail. It lists every AI CLI the Insights page lists. One
// CLI: whether it is logged in and its version, then the Plan block with a meter per limit. Two or
// more: one block each, with its login, version and compact meters. Then today's items with their
// tokens and agent time, today's totals, and a link to the AI CLIs settings. Unknown values say so;
// nothing is estimated here.
import type { AiCliId, CliHealth, CliPlan, Setup, UsageReport } from "@tokama/core";
import { stepAgent } from "../drawer/describe.js";
import { Meter } from "../insights/Meter.js";
import { formatDuration } from "../format/duration.js";
import { stamp } from "../format/time.js";
import { ageText, formatTokens, liveWindows, shareText, tipTools, windowLabel, windowShort } from "../insights/usage-model.js";
import { cliName, type CliIssue } from "../model.js";
import { Button } from "../ui/Button.js";
import { BackendMark } from "../ui/agent.js";
import { StatusMark } from "../ui/status.js";

const TEXT = {
  loggedIn: "logged in",
  loggedOut: "logged out",
  notFound: "not found",
  statusUnknown: "login not checked yet",
  local: "runs on this machine",
  version: "version",
  plan: "Plan",
  asOf: "as of",
  loading: "usage not loaded yet",
  unknown: "plan windows unknown",
  resets: "resets",
  today: "Today",
  perItem: "tokens · agent time per item",
  noCalls: "No agent calls today.",
  todayUnknown: "today's usage unknown: the engine is older than this app",
  more: (n: number) => `and ${n} more ${n === 1 ? "item" : "items"}`,
  tokensToday: "Tokens today",
  timeToday: "Agent time today",
  footer: "From each call’s result event. Recorded, not limited.",
  settings: "Settings",
  insights: "Insights",
} as const;

/** Today's items the tooltip lists; the rest are counted. */
const TODAY_ITEMS = 3;

export interface InsightsTipProps {
  /** Why the Insights icon shows its "!": a limit is reached. Shown first. */
  readonly cause?: string | undefined;
  readonly usage: UsageReport | undefined;
  readonly issues: readonly CliIssue[];
  /** The engine's checks of each AI CLI; absent until the setup loads. */
  readonly health?: readonly CliHealth[] | undefined;
  readonly setup?: Setup | undefined;
  readonly now: number;
  readonly onSelectItem?: (itemId: string) => void;
  readonly onCliSettings?: () => void;
}

export function InsightsTip({ cause, usage, issues, health, setup, now, onSelectItem, onCliSettings }: InsightsTipProps) {
  const tools = tipTools(usage, setup, issues);
  const cliOf = (cliId: AiCliId) => ({
    plan: usage?.clis.find((entry) => entry.cliId === cliId),
    status: cliStatus(cliId, health?.find((entry) => entry.cliId === cliId), issues.find((entry) => entry.cliId === cliId)),
  });
  const today = usage?.today;
  return (
    <>
      {cause !== undefined && <p className="it-cause">{`${TEXT.insights} · ${cause}`}</p>}
      {tools.length === 1 ? (
        <OneCli cliId={tools[0]!} {...cliOf(tools[0]!)} usage={usage} now={now} />
      ) : (
        tools.map((cliId, index) => <CliBlock key={cliId} cliId={cliId} first={index === 0} {...cliOf(cliId)} usage={usage} now={now} />)
      )}

      <section className="it-block" aria-label={TEXT.today}>
        <div className="it-section-head">
          <span className="it-label">{TEXT.today}</span>
          <span className="it-aside">{TEXT.perItem}</span>
        </div>
        {today === undefined || today.items.length === 0 ? (
          <p className="it-note">{usage === undefined ? TEXT.loading : today === undefined ? TEXT.todayUnknown : TEXT.noCalls}</p>
        ) : (
          <div className="it-items">
            {today.items.slice(0, TODAY_ITEMS).map((item) => (
              <div key={item.itemId} className="it-item">
                <Button variant="plain" className="it-title" title={item.title} onClick={() => onSelectItem?.(item.itemId)}>
                  {item.title}
                </Button>
                <span className="mono it-tokens">{formatTokens(item.tokens)}</span>
                <span className="mono it-time">{formatDuration(item.durationMs, "coarse")}</span>
                <span className="it-agents">{item.agents.map((agent) => stepAgent({ agentId: agent.agentId, data: "none" }, setup?.agents ?? []).name).join(" · ")}</span>
              </div>
            ))}
            {today.itemCount > TODAY_ITEMS && <span className="it-note">{TEXT.more(today.itemCount - TODAY_ITEMS)}</span>}
          </div>
        )}
      </section>

      {today !== undefined && (
        <div className="it-block it-totals">
          <span className="it-total-name">{TEXT.tokensToday}</span>
          <span className="mono it-total">{formatTokens(today.tokens.input + today.tokens.output)}</span>
          <span className="it-total-parts">
            {[`input ${formatTokens(today.tokens.input)}`, `output ${formatTokens(today.tokens.output)}`].join(" · ")}
          </span>
          <span className="it-total-name">{TEXT.timeToday}</span>
          <span className="mono it-total">{formatDuration(today.durationMs, "coarse")}</span>
        </div>
      )}

      <div className="it-foot">
        <span>{TEXT.footer}</span>
        <Button variant="plain" className="it-link" onClick={onCliSettings}>
          {TEXT.settings}
        </Button>
      </div>
    </>
  );
}

interface CliState {
  /** ✓ or ✕ before the words; none while the login is not known. */
  readonly mark: "passed" | "failed" | undefined;
  readonly text: string;
  readonly version: string | undefined;
}

function cliStatus(cliId: AiCliId, health: CliHealth | undefined, issue: CliIssue | undefined): CliState {
  // A local runtime has no login to report.
  if (cliId === "ollama") return { mark: health?.installed === false ? "failed" : undefined, text: health?.installed === false ? TEXT.notFound : TEXT.local, version: health?.version };
  if (issue !== undefined) return { mark: "failed", text: issue.kind === "logged_out" ? TEXT.loggedOut : TEXT.notFound, version: health?.version };
  if (health?.installed === false) return { mark: "failed", text: TEXT.notFound, version: undefined };
  if (health === undefined || health.timedOut === true) return { mark: undefined, text: TEXT.statusUnknown, version: undefined };
  return { mark: "passed", text: TEXT.loggedIn, version: health.version };
}

interface CliProps {
  readonly cliId: AiCliId;
  readonly plan: CliPlan | undefined;
  readonly status: CliState;
  readonly usage: UsageReport | undefined;
  readonly now: number;
}

/** The only AI CLI: its status block, then Plan with a three-line meter per window. */
function OneCli({ cliId, plan, status, usage, now }: CliProps) {
  const windows = liveWindows(plan, now);
  const age = plan?.asOf === undefined ? undefined : (ageText(plan.asOf, now) ?? `${TEXT.asOf} ${stamp(plan.asOf, now)}`);
  const version = status.version === undefined ? undefined : `${TEXT.version} ${status.version}`;
  return (
    <>
      <div className="it-block it-status">
        <div className="it-head">
          <BackendMark cliId={cliId} />
          <strong>{cliName(cliId)}</strong>
        </div>
        <span className="it-status-line">
          {status.mark !== undefined && (
            <>
              <StatusMark status={status.mark} className="it-symbol" />{" "}
            </>
          )}
          {[status.text, version].filter(Boolean).join(" · ")}
        </span>
      </div>

      <section className="it-block" aria-label={TEXT.plan}>
        <div className="it-section-head">
          <span className="it-label">{TEXT.plan}</span>
          {age !== undefined && <span className="it-aside">{age}</span>}
        </div>
        {usage === undefined ? (
          <p className="it-note">{TEXT.loading}</p>
        ) : windows.length > 0 ? (
          windows.map((w, index) => (
            <Meter key={`${index}-${w.window}`} name={windowLabel(w)} usedPercent={w.usedPercent}>
              {[shareText(w), w.resetsAt === undefined ? undefined : `${TEXT.resets} ${stamp(w.resetsAt, now)}`].filter(Boolean).join(" · ") || undefined}
            </Meter>
          ))
        ) : (
          <p className="it-note">{plan?.note ?? TEXT.unknown}</p>
        )}
      </section>
    </>
  );
}

/** One of several AI CLIs: its login, version and reading age on the head line, then a compact meter per window. */
function CliBlock({ cliId, plan, status, usage, now, first }: CliProps & { readonly first: boolean }) {
  const name = cliName(cliId);
  const windows = liveWindows(plan, now);
  const age = plan?.asOf === undefined ? undefined : ageText(plan.asOf, now);
  return (
    <section className={first ? "it-block it-cli it-first" : "it-block it-cli"} aria-label={name}>
      <div className="it-cli-head">
        <span className="it-head">
          <BackendMark cliId={cliId} />
          <strong>{name}</strong>
        </span>
        <span className="it-cli-status">
          {status.mark !== undefined && (
            <>
              <StatusMark status={status.mark} className="it-symbol" />{" "}
            </>
          )}
          {[status.text, status.version, age].filter(Boolean).join(" · ")}
        </span>
      </div>
      {windows.length > 0 ? (
        windows.map((w, index) => (
          <Meter key={`${index}-${w.window}`} compact name={`${name} ${windowLabel(w)}`} label={windowShort(w)} usedPercent={w.usedPercent}>
            {w.resetsAt === undefined ? undefined : `· ${TEXT.resets} ${stamp(w.resetsAt, now)}`}
          </Meter>
        ))
      ) : status.mark === "failed" ? null : (
        <p className="it-note">{usage === undefined ? TEXT.loading : (plan?.note ?? TEXT.unknown)}</p>
      )}
    </section>
  );
}
