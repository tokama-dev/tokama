// Settings > Agents, read-only: every agent (personal, each repo's shared ones and the built-ins)
// with its role, what it runs on, model and limits, and the files that do not load with their
// problems. A list with a filter on the left, the selected agent on the right. Engine text (names,
// roles, models, file names, problems) is rendered as React text only, never as HTML.
import type { AgentDetail, AgentsListResult, AiCliId, BrokenAgentDetail, Setup, UsageReport } from "@tokama/core";
import { type ReactNode, useEffect, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";
import { shortModel } from "../format/model.js";
import { firstTry, perRunOf } from "../insights/model-record.js";
import { useUsage } from "../insights/useUsage.js";
import { WorkflowIcon } from "../shell/WorkflowIcon.js";
import { AgentIcon } from "../agent/AgentRing.js";
import { ToolMark } from "../ui/agent.js";
import { canRun, stateSentence } from "../tools.js";
import { AgentLimits } from "./AgentLimits.js";
import { AgentTool, type SupportedCli } from "./AgentTool.js";
import { Pill } from "../ui/Pill.js";
import { type AgentTarget, agentRows, CODEX_SHELL_WARNING, codexShellOff, filesRow, filterRows, isTarget, offChips, ownerLabel, rowLine, rowName, summaryLine } from "./describe.js";
import { useAgents } from "./useAgents.js";
import { useAiClis } from "./useAiClis.js";
import { Button } from "../ui/Button.js";
import { ErrorRetry } from "../ui/ErrorRetry.js";
import { markOf, StatusMark } from "../ui/status.js";
import { Placeholder } from "../ui/EmptyState.js";

const TEXT = {
  heading: "Agents",
  hint: "Who runs a step. Each agent has one AI tool and one model.",
  filter: "Filter agents",
  list: "Agents",
  noMatch: "No agent matches",
  empty: "No agents",
  broken: `${markOf("failed").symbol} broken`,
  loading: "Loading",
  starting: "Waiting for the engine",
  loadFailed: "Could not load the agents",
  problemsHeading: "Files that did not load",
  stored: "Stored in",
  reset: "Reset to built-in",
  resetAsk: (name: string) => `Remove your copy of ${name}?`,
  resetYes: "Remove it",
  wasReset: (name: string) => `Reset. ${name} is the built-in again.`,
  resetNo: "Keep it",
  record: "This agent's record · last 90 days · models with 5 or more runs",
  whereItRuns: "Where it runs",
  mayDo: "What this agent may do",
  mayDoHelp: "Tokama’s rules for this agent. Your AI CLI setup (Settings › AI CLIs) does not change them.",
  fromFile: "From the file:",
  role: "Role",
  roleCut: "The role is longer; only the start is shown.",
  cloud: "Your plan at the provider (cloud)",
  local: "This machine; nothing leaves it",
  brokenTitle: "This file does not load",
  brokenHint: "Steps that use this agent fail until the file is fixed. It still holds its id, so a built-in agent of the same name does not take its place.",
  edit: "Your changes to the AI tool, the model, Shell and Web are saved in ~/.tokama/agents/. Tokama never writes to a repo’s files. Name, icon, Files and role are edited in the agent file, in your own editor; Tokama re-reads the files when this page opens.",
  select: "Select an agent",
} as const;

export interface AgentsPageProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState;
  readonly setup: Setup | undefined;
  /** The agent the page selects first, when it is in the list: the one a label's tooltip linked to. */
  readonly initialAgent?: AgentTarget | undefined;
}

export function AgentsPage({ bridge, connection, setup, initialAgent }: AgentsPageProps) {
  const { state, reload, refresh } = useAgents(bridge, connection, setup);
  const tools = useAiClis(bridge, connection, setup);
  const clis: readonly SupportedCli[] | undefined = tools.state.status === "loaded" ? tools.state.data.clis.filter((cli): cli is SupportedCli => cli.supported) : undefined;
  // Each agent's record per model covers 90 days: it is read when the page opens and on a change, never on a timer.
  const usage = useUsage(bridge, connection, "current", false);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const data = state.status === "loaded" ? state.data : undefined;
  const rows = data === undefined ? [] : agentRows(data.agents, data.broken);
  const shown = filterRows(rows, query);
  const selected = shown.find((row) => row.key === selectedKey) ?? (initialAgent === undefined ? undefined : shown.find((row) => isTarget(row, initialAgent))) ?? shown[0];

  return (
    <section className="agents" aria-label={TEXT.heading}>
      <div className="agents-list-pane">
        <h2 className="settings-heading">{TEXT.heading}</h2>
        <p className="agents-hint">{TEXT.hint}</p>
        <input type="text" className="agents-filter" aria-label={TEXT.filter} placeholder="Filter agents…" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Body state={state} connected={connection.status === "connected"} onRetry={reload} />
        {data !== undefined && (
          <>
            <ul className="agents-list" aria-label={TEXT.list}>
              {shown.map((row) => (
                <li key={row.key}>
                  <Button variant="plain" className="agent-row" aria-pressed={row.key === selected?.key} data-broken={row.broken || undefined} onClick={() => setSelectedKey(row.key)}>
                    <span className="agent-row-icon">{row.broken ? null : <AgentIcon icon={row.agent.icon} />}</span>
                    <span className="agent-row-name ellipsis">{row.broken ? <span className="agent-row-flag">{TEXT.broken}</span> : null}{rowName(row)}</span>
                    <RowTool row={row} clis={clis} />
                  </Button>
                </li>
              ))}
            </ul>
            {shown.length === 0 && <Placeholder>{rows.length === 0 ? TEXT.empty : TEXT.noMatch}</Placeholder>}
            <Problems data={data} />
          </>
        )}
        <p className="agents-note">{TEXT.edit}</p>
      </div>
      <div className="agent-detail">{selected === undefined ? <Placeholder>{data === undefined ? "" : TEXT.select}</Placeholder> : selected.broken ? <BrokenDetail entry={selected.entry} /> : <Detail key={selected.key} agent={selected.agent} report={usage.report} bridge={bridge} clis={clis} onRecheck={tools.reload} onChanged={refresh} />}</div>
    </section>
  );
}

/** The second line of a list row: the tool and the model as text, or the tool's problem. */
function RowTool({ row, clis }: { readonly row: AgentRows[number]; readonly clis: readonly SupportedCli[] | undefined }) {
  if (row.broken) return <span className="agent-row-line mono ellipsis">{rowLine(row)}</span>;
  const cli = clis?.find((entry) => entry.cliId === row.agent.cliId);
  const problem = cli === undefined || canRun(cli.state) ? undefined : stateSentence(row.agent.cliId, cli.state);
  return (
    <span className="agent-row-line agent-row-wrap mono" data-problem={problem !== undefined || undefined}>
      {problem !== undefined && (
        <span className="agent-row-flag" role="img" aria-label={problem}>
          {markOf("failed").symbol}{" "}
        </span>
      )}
      <ToolMark cliId={row.agent.cliId} tip="host" />
      {` · ${row.agent.model}`}
      {offChips(row.agent).map((chip) => (
        <span key={chip}>
          {" "}
          <Pill>{chip}</Pill>
        </span>
      ))}
      {codexShellOff(row.agent) && (
        <span className="agent-row-warn" role="img" aria-label={CODEX_SHELL_WARNING} title={CODEX_SHELL_WARNING}>
          {" "}
          {markOf("warning").symbol}
        </span>
      )}
    </span>
  );
}

type AgentRows = ReturnType<typeof agentRows>;

function Body({ state, connected, onRetry }: { readonly state: ReturnType<typeof useAgents>["state"]; readonly connected: boolean; readonly onRetry: () => void }) {
  if (!connected) return <Placeholder>{TEXT.starting}</Placeholder>;
  if (state.status === "loading") return <Placeholder>{TEXT.loading}</Placeholder>;
  if (state.status === "loaded") return null;
  return <ErrorRetry title={TEXT.loadFailed} detail={state.message} onRetry={onRetry} />;
}

/** Problems that belong to no listed agent: a bad file name, a refused link. */
function Problems({ data }: { readonly data: AgentsListResult }) {
  if (data.problems.length === 0) return null;
  return (
    <div className="agents-problems" role="group" aria-label={TEXT.problemsHeading}>
      <p className="agents-problems-title">
        <StatusMark status="failed" className="symbol" />
        {TEXT.problemsHeading}
      </p>
      <ul>
        {data.problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
    </div>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="agent-field">
      <h3 className="agent-field-label">{label}</h3>
      {children}
    </div>
  );
}

/**
 * What this agent's runs on each model came to over the last 90 days, from 5 runs per model:
 * runs, how often its checks passed first time (only for steps with checks), and what a run took.
 * Nothing when the agent has no model with enough runs.
 */
function ModelRecords({ agentId, report }: { readonly agentId: string; readonly report: UsageReport | undefined }) {
  const models = report?.agentModels?.find((entry) => entry.agentId === agentId)?.models ?? [];
  if (models.length === 0) return null;
  const unit = perRunOf(models);
  return (
    <div className="agent-record">
      <p className="agents-note">{TEXT.record}</p>
      <ul className="agent-record-list">
        {models.map((record) => {
          const first = firstTry(record);
          return (
            <li key={`${record.cliId}:${record.model}`}>
              <span className="mono agent-record-model" title={record.model}>{shortModel(record.model)}</span>
              <span>{record.runs} runs</span>
              <span>{first === undefined ? "" : `${first.percent} first try`}</span>
              <span>
                {unit.text(record)} {unit.sentence}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

interface DetailProps {
  readonly agent: AgentDetail;
  readonly report: UsageReport | undefined;
  readonly bridge: TokamaBridge;
  readonly clis: readonly SupportedCli[] | undefined;
  readonly onRecheck: () => void;
  readonly onChanged: () => void;
}

function Detail({ agent, report, bridge, clis, onRecheck, onChanged }: DetailProps) {
  const [saving, setSaving] = useState(false);
  const [resets, setResets] = useState(0);
  // The tool just saved shows at once on the switches too; it gives way to the file's tool when the agents are read again.
  const [toolAfter, setToolAfter] = useState<AiCliId | undefined>(undefined);
  useEffect(() => setToolAfter(undefined), [agent.cliId]);
  const files = filesRow(agent);
  return (
    <article aria-label={agent.name}>
      <header className="agent-head">
        <span className="agent-head-icon">
          <WorkflowIcon icon={agent.icon} color={undefined} size={20} />
        </span>
        <div className="agent-head-text">
          <h2 className="ellipsis">{agent.name}</h2>
          <div className="agent-head-line">
            <ToolMark cliId={agent.cliId} tip="host" /> · <span className="mono">{summaryLine(agent)}</span>
          </div>
        </div>
      </header>
      <p className="agent-stored">
        {TEXT.stored} <span className="mono">{agent.source}</span> · {ownerLabel(agent.owner, agent.replacesBuiltin)}
        {agent.owner.kind === "personal" && agent.replacesBuiltin && <Reset bridge={bridge} agent={agent} onChanged={() => { setResets((count) => count + 1); setToolAfter(undefined); onChanged(); }} disabled={saving} onBusy={setSaving} />}
      </p>
      {/* A new key after a reset drops what the tool fields said about the copy that is gone ("Saved as your own copy…"). */}
      <AgentTool key={resets} bridge={bridge} agent={agent} clis={clis} onRecheck={onRecheck} onChanged={onChanged} onToolSaved={setToolAfter} onBusy={setSaving} blocked={saving}>
        <ModelRecords agentId={agent.id} report={report} />
      </AgentTool>
      {resets > 0 && agent.owner.kind === "builtin" && (
        <p role="status" className="agent-was-reset">
          <StatusMark status={markOf("passed")} className="symbol" /> {TEXT.wasReset(agent.name)}
        </p>
      )}
      <Field label={TEXT.whereItRuns}>
        <p className="agent-value">{agent.runsOn === "local" ? TEXT.local : TEXT.cloud}</p>
      </Field>
      <div className="agent-field">
        <h3 className="agent-field-label">{TEXT.mayDo}</h3>
        <p className="agent-help">{TEXT.mayDoHelp}</p>
      </div>
      <Field label={files.label}>
        <p className="agent-value">{files.value}</p>
        <p className="agent-help">
          {files.help} {TEXT.fromFile} <code className="mono">{files.source}</code>
        </p>
      </Field>
      <AgentLimits bridge={bridge} agent={toolAfter === undefined ? agent : { ...agent, cliId: toolAfter }} onChanged={onChanged} onBusy={setSaving} blocked={saving} />
      <Field label={TEXT.role}>
        <pre className="agent-role">{agent.role}</pre>
        {agent.roleCut && <p className="agents-note">{TEXT.roleCut}</p>}
      </Field>
    </article>
  );
}

/** "Reset to built-in": removes the personal copy of a built-in agent, after one question. Only that file goes. */
function Reset({ bridge, agent, onChanged, disabled, onBusy }: { readonly bridge: TokamaBridge; readonly agent: AgentDetail; readonly onChanged: () => void; readonly disabled: boolean; readonly onBusy: (busy: boolean) => void }) {
  const [asking, setAsking] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const reset = async () => {
    if (resetting) return;
    setResetting(true);
    onBusy(true);
    const reply = await bridge.command({ type: "reset_agent", agentId: agent.id }).catch((cause: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(cause) } }));
    setResetting(false);
    onBusy(false);
    if (reply.ok) onChanged();
    else {
      setAsking(false);
      setError(reply.error.message);
    }
  };
  return (
    <span className="agent-reset">
      {" · "}
      {asking ? (
        <>
          <span role="alert">{TEXT.resetAsk(agent.name)}</span>{" "}
          <Button variant="link" inline disabled={disabled} onClick={() => void reset()}>
            {TEXT.resetYes}
          </Button>{" "}
          <Button variant="link" inline onClick={() => setAsking(false)}>
            {TEXT.resetNo}
          </Button>
        </>
      ) : (
        <Button variant="link" inline disabled={disabled} onClick={() => setAsking(true)}>
          {TEXT.reset}
        </Button>
      )}
      {error !== undefined && (
        <span role="alert" className="agent-save-failed">
          {" "}
          <StatusMark status="failed" className="symbol" /> {error}
        </span>
      )}
    </span>
  );
}

function BrokenDetail({ entry }: { readonly entry: BrokenAgentDetail }) {
  return (
    <article aria-label={entry.id}>
      <header className="agent-head">
        <div className="agent-head-text">
          <h2 className="ellipsis">{entry.id}</h2>
          <p className="agent-broken-title">
            <StatusMark status="failed" className="symbol" />
            {TEXT.brokenTitle}
          </p>
        </div>
      </header>
      <p className="agent-stored">
        {TEXT.stored} <span className="mono">{entry.source}</span> · {ownerLabel(entry.owner, entry.replacesBuiltin)}
      </p>
      <p className="agents-note">{TEXT.brokenHint}</p>
      <ul className="agent-problems">
        {entry.problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
    </article>
  );
}
