// The body of one AI tool's tooltip in the rail, text only: the limit sentence when a window is at its
// limit, the tool's name with its login and version, the agents working on it now, then the Plan block
// with a meter per window, or one grey line that says why there is none, then the tool's Today block
// (its top items and totals; none when it had no call today). Unknown values say so; nothing is
// estimated here.
import type { AgentSummary, AiCliId, CliHealth, CliPlan, UsageReport } from "@tokama/core";
import { stepAgent } from "../drawer/describe.js";
import { Meter } from "../insights/Meter.js";
import { ageText, formatTokens, LEVEL_MARK, limitTail, liveWindows, type Ring, shareText, windowLabel } from "../insights/usage-model.js";
import { formatDuration } from "../format/duration.js";
import { stamp } from "../format/time.js";
import { cliName, type CliIssue } from "../model.js";
import { BackendMark } from "../ui/agent.js";
import { markOf, StatusMark } from "../ui/status.js";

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
  noLimit: "no plan limit",
  resets: "resets",
  running: "running",
  more: (n: number) => `and ${n} more`,
  today: "Today",
  noItems: "no items",
  items: (n: number) => `${n} ${n === 1 ? "item" : "items"}`,
  top: (n: number) => `top ${n}`,
  tokens: "tokens",
  agentTime: "agent time",
  helperCalls: (n: number) => `${n} AI ${n === 1 ? "suggestion" : "suggestions"}`,
} as const;

/** The head's right side: how many items ran today, with "top 3" when the list leaves some out. */
function itemsAside(today: TodayTool): string {
  if (today.itemCount === 0) return TEXT.noItems;
  return today.itemCount > today.items.length ? `${TEXT.items(today.itemCount)} · ${TEXT.top(today.items.length)}` : TEXT.items(today.itemCount);
}

/** The agents the running line names before it counts the rest. */
const NAMED_AGENTS = 3;

type TodayTool = UsageReport["today"][number];

export interface ToolTipProps {
  readonly cliId: AiCliId;
  readonly ring: Ring;
  readonly plan: CliPlan | undefined;
  /** This tool's usage today; absent when it had no call today (then there is no Today block). */
  readonly today: TodayTool | undefined;
  /** The setup's agents, to name the ones in today's items. */
  readonly agents: readonly AgentSummary[];
  /** The engine's check of this tool; absent until the setup loads. */
  readonly health: CliHealth | undefined;
  readonly issue: CliIssue | undefined;
  /** The agents working on this tool now. */
  readonly running: readonly string[];
  readonly now: number;
}

export function ToolTip({ cliId, ring, plan, today, agents, health, issue, running, now }: ToolTipProps) {
  const status = cliStatus(cliId, health, issue);
  const version = status.version === undefined ? undefined : `${TEXT.version} ${status.version}`;
  const tail = ring.kind === "reading" && ring.level === "limit" ? limitTail(plan, now) : undefined;
  const age = plan?.asOf === undefined ? undefined : (ageText(plan.asOf, now) ?? `${TEXT.asOf} ${stamp(plan.asOf, now)}`);
  return (
    <div className="tool-tip-body">
      {tail !== undefined && (
        <p className="it-cause">
          <span aria-hidden="true">{`${LEVEL_MARK.limit} `}</span>
          {`${cliName(cliId)} ${tail}`}
        </p>
      )}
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
      {running.length > 0 && (
        <p className="it-running">
          <span className="it-live" aria-hidden="true">
            {markOf("running").symbol}
          </span>{" "}
          {`${TEXT.running} · ${running.slice(0, NAMED_AGENTS).join(", ")}`}
          {running.length > NAMED_AGENTS && ` ${TEXT.more(running.length - NAMED_AGENTS)}`}
        </p>
      )}
      {!(ring.kind === "none" && (ring.why === "logged_out" || ring.why === "not_installed")) && (
        <section className="it-block" aria-label={TEXT.plan}>
          <div className="it-section-head">
            <span className="it-label">{TEXT.plan}</span>
            {age !== undefined && ring.kind === "reading" && <span className="it-aside">{age}</span>}
          </div>
          {ring.kind === "reading" ? (
            liveWindows(plan, now).map((w, index) => (
              <Meter key={`${index}-${w.window}`} name={windowLabel(w)} usedPercent={w.usedPercent}>
                {[shareText(w), w.resetsAt === undefined ? undefined : `${TEXT.resets} ${stamp(w.resetsAt, now)}`].filter(Boolean).join(" · ") || undefined}
              </Meter>
            ))
          ) : (
            <p className="it-note">{ring.why === "loading" ? TEXT.loading : ring.why === "unknown" ? (plan?.note ?? TEXT.unknown) : TEXT.noLimit}</p>
          )}
        </section>
      )}
      {today !== undefined && (
        <section className="it-block" aria-label={TEXT.today}>
          <div className="it-section-head">
            <span className="it-label">{TEXT.today}</span>
            <span className="it-aside">{itemsAside(today)}</span>
          </div>
          {today.items.length > 0 && (
            <ul className="it-items">
              {today.items.map((item) => (
                <li key={item.itemId} className="it-item">
                  <span className="it-title" title={item.title}>
                    {item.title}
                  </span>
                  <span className="it-agents">{item.agents.map((agentId) => stepAgent({ agentId, data: "none" }, agents).name).join(" · ")}</span>
                  <span className="mono it-spend">{`${formatTokens(item.tokens)} · ${formatDuration(item.durationMs, "coarse")}`}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="it-total">
            <span className="mono">{formatTokens(tokensOf(today))}</span> {TEXT.tokens} · <span className="mono">{formatDuration(today.durationMs, "coarse")}</span> {TEXT.agentTime}
          </p>
          {today.helperCalls > 0 && <p className="it-note">{today.items.length > 0 ? `includes ${TEXT.helperCalls(today.helperCalls)}` : `${TEXT.helperCalls(today.helperCalls)}, in no item`}</p>}
        </section>
      )}
    </div>
  );
}

/** Every token the tool's calls used today, cache included, the same count an item's tokens use. */
const tokensOf = ({ tokens }: TodayTool): number => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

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
