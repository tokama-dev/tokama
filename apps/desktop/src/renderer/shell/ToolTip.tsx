// The body of one AI tool's tooltip in the rail, text only: the limit sentence when a window is at its
// limit, the tool's name with its login and version, the agents working on it now, then the Plan block
// with a meter per window, or one grey line that says why there is none. Unknown values say so;
// nothing is estimated here.
import type { AiCliId, CliHealth, CliPlan } from "@tokama/core";
import { Meter } from "../insights/Meter.js";
import { ageText, LEVEL_MARK, limitTail, liveWindows, type Ring, shareText, windowLabel } from "../insights/usage-model.js";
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
} as const;

/** The agents the running line names before it counts the rest. */
const NAMED_AGENTS = 3;

export interface ToolTipProps {
  readonly cliId: AiCliId;
  readonly ring: Ring;
  readonly plan: CliPlan | undefined;
  /** The engine's check of this tool; absent until the setup loads. */
  readonly health: CliHealth | undefined;
  readonly issue: CliIssue | undefined;
  /** The agents working on this tool now. */
  readonly running: readonly string[];
  readonly now: number;
}

export function ToolTip({ cliId, ring, plan, health, issue, running, now }: ToolTipProps) {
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
    </div>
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
