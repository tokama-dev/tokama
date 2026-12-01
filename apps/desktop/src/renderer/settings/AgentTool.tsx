// The two fields of an agent on Settings > Agents that can be changed: the AI tool and the model.
// A change is saved at once, by the engine, to the agent's personal file; the page never writes a
// file itself. The tool list holds every tool Tokama supports, with its state in words; one that
// cannot run the agent stays in the list, off, with the reason. The model list comes from the tool.
// An agent a repo shares, or one on a local model, shows the fields as text. Engine text is
// rendered as React text only.
import type { AgentDetail, AiCli, AiCliId } from "@tokama/core";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { type ComboboxGroup, Combobox } from "../ui/Combobox.js";
import { BackendMark } from "../ui/agent.js";
import { Button } from "../ui/Button.js";
import { CommandCopy } from "../ui/CommandCopy.js";
import { ExternalLink } from "../ui/ExternalLink.js";
import { markOf, StatusMark } from "../ui/status.js";
import { canRun, INSTALL_LINKS, LOGIN_COMMANDS, refusalFor, stateDetail, stateSentence, toolName } from "../tools.js";

export type SupportedCli = Extract<AiCli, { supported: true }>;

/** What a built-in agent's tier is for, as the save line names the reason for its model. */
const TIER_JOB = { strong: "planning and review", standard: "building and answering", light: "small helper tasks" } as const satisfies Record<NonNullable<AgentDetail["tier"]>, string>;

const TEXT = {
  tool: "AI tool",
  toolHint: "The AI CLI Tokama starts for this agent. One tool per agent, for every step it runs.",
  model: "Model",
  modelNote: (tool: string) => `The models ${tool} offers. The list is read from the tool.`,
  searchTools: "Search AI tools",
  searchModels: "Search models",
  toolList: "AI tool",
  modelList: "Model",
  toolDefault: "tool default",
  fromFile: "from the file",
  settings: "Settings › AI CLIs",
  noModels: "no model list",
  modelsUnread: (tool: string) => `Could not read the models of ${tool}.`,
  checkAgain: "Check again",
  tryAgain: "Try again",
  shared: (repo: string) => `Shared in ${repo}. Tokama never changes files in a repo: set`,
  sharedIn: "in",
  there: "there.",
  local: "This agent runs a local model. Change its tool and model in the agent file, in your own editor.",
  later: "The change counts for steps that start after it. A step that is running now finishes on its tool.",
  cantStart: (agent: string) => `Steps that ${agent} runs can’t start.`,
  saved: "Saved.",
  savedCopy: (builtIn: string) => `Saved as your own copy. The built-in ${builtIn} is unchanged.`,
  newModel: (model: string, tool: string) => ` Model set to ${model}, the default of ${tool}.`,
  newTierModel: (model: string, tool: string, job: string) => ` Model set to ${model}, ${tool}’s model for ${job}.`,
  couldNotSave: "Could not save:",
  install: (tool: string) => `How to install ${tool}`,
  loginIn: "Run this in a terminal and follow the login steps:",
  orPick: "or pick another tool in the list",
} as const;

export interface AgentToolProps {
  readonly bridge: TokamaBridge;
  readonly agent: AgentDetail;
  /** The tools the engine lists; undefined until they are loaded. */
  readonly clis: readonly SupportedCli[] | undefined;
  /** Read the tools again (the page's "Check again"). */
  readonly onRecheck: () => void;
  /** The file changed: read the agents again. */
  readonly onChanged: () => void;
  /** The tool the agent has once a save is written, before the agents are read again; the page keeps the rest of the agent in step with it. */
  readonly onToolSaved?: ((cliId: AiCliId) => void) | undefined;
  /** A save starts (true) or ends (false); the page keeps its other buttons off for the time between. */
  readonly onBusy?: ((busy: boolean) => void) | undefined;
  /** Something else on the page (Reset) is writing this agent's file: the lists wait. */
  readonly blocked?: boolean | undefined;
  /** Shown under the model field: what the agent's runs on each model came to. */
  readonly children?: ReactNode;
}

export function AgentTool({ bridge, agent: fromFile, clis, onRecheck, onChanged, onToolSaved, onBusy, blocked = false, children }: AgentToolProps) {
  // What was just saved shows at once; it gives way to the file's values when the agents are read again.
  const [after, setAfter] = useState<{ readonly cliId: AiCliId; readonly model: string } | undefined>(undefined);
  useEffect(() => setAfter(undefined), [fromFile.cliId, fromFile.model]);
  const agent: AgentDetail = after === undefined ? fromFile : { ...fromFile, cliId: after.cliId, model: after.model };
  const toolId = useId();
  const modelId = useId();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  const [failed, setFailed] = useState<{ readonly message: string; readonly retry: () => void } | undefined>(undefined);
  const cli = clis?.find((entry) => entry.cliId === agent.cliId);
  const shared = agent.owner.kind === "repo";
  const asText = agent.drivenBy !== undefined || agent.cliId === "ollama";
  const locked = shared || asText || clis === undefined;

  const save = async (cliId: AiCliId, model: string, say: (replacedBuiltIn: boolean) => string): Promise<void> => {
    const replacedBuiltIn = agent.owner.kind === "builtin" && !agent.replacesBuiltin;
    setBusy(true);
    onBusy?.(true);
    setFailed(undefined);
    const reply = await bridge.command({ type: "set_agent_tool", agentId: agent.id, cliId, model }).catch((error: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(error) } }));
    setBusy(false);
    onBusy?.(false);
    if (reply.ok) {
      setAfter({ cliId, model });
      onToolSaved?.(cliId);
      setSaved(say(replacedBuiltIn));
      onChanged();
    } else {
      // The lists still show what the file says: nothing was written.
      setSaved(undefined);
      setFailed({ message: reply.error.message, retry: () => void save(cliId, model, say) });
    }
  };

  const pickTool = (cliId: string) => {
    const target = clis?.find((entry) => entry.cliId === cliId);
    if (busy || blocked || target === undefined || target.cliId === agent.cliId || target.defaultModel === undefined) return;
    // A built-in agent gets the tool's model for its tier; the tool's default when the tool has none.
    const tiered = agent.tier === undefined ? undefined : target.tiers[agent.tier];
    const model = tiered ?? target.defaultModel;
    const why = tiered === undefined || agent.tier === undefined ? TEXT.newModel(model, toolName(target.cliId)) : TEXT.newTierModel(model, toolName(target.cliId), TIER_JOB[agent.tier]);
    void save(target.cliId, model, (builtIn) => (builtIn ? TEXT.savedCopy(agent.name) : TEXT.saved) + why);
  };
  const pickModel = (model: string) => {
    if (busy || blocked || model === agent.model) return;
    void save(agent.cliId, model, (builtIn) => (builtIn ? TEXT.savedCopy(agent.name) : TEXT.saved));
  };

  const toolGroups: ComboboxGroup[] = [
    {
      options: (clis ?? []).map((entry) => {
        const refusal = refusalFor(agent, entry.cliId);
        const current = entry.cliId === agent.cliId;
        const off = !current && (refusal !== undefined || !canRun(entry.state) || entry.defaultModel === undefined);
        return {
          value: entry.cliId,
          label: toolName(entry.cliId),
          detail: refusal ?? (!current && canRun(entry.state) && entry.defaultModel === undefined ? TEXT.noModels : stateDetail(entry)),
          mark: <BackendMark cliId={entry.cliId} size={16} />,
          disabled: off,
        };
      }),
    },
  ];
  const models = cli?.models ?? [];
  const listed = models.some((entry) => entry.id === agent.model);
  const modelGroups: ComboboxGroup[] = [
    {
      options: [
        ...(listed ? [] : [{ value: agent.model, tag: TEXT.fromFile }]),
        ...models.map((entry) => ({ value: entry.id, ...(entry.label !== undefined && entry.label !== entry.id && { label: entry.label }), ...(entry.id === cli?.defaultModel && { tag: TEXT.toolDefault }) })),
      ],
    },
  ];
  const name = toolName(agent.cliId);
  const problem = cli === undefined || canRun(cli.state) ? undefined : stateSentence(agent.cliId, cli.state);

  return (
    <>
      <div className="agent-field">
        <h3 className="agent-field-label" id={toolId}>
          {TEXT.tool}
        </h3>
        <p className="agents-note">{TEXT.toolHint}</p>
        <div className="agent-tool-row">
          {locked || cli === undefined ? (
            <span className="agent-value">
              <BackendMark cliId={agent.cliId} size={16} /> {name}
            </span>
          ) : (
            <Combobox
              id={`${toolId}-field`}
              labelledBy={toolId}
              value={agent.cliId}
              valueLabel={name}
              valueMark={<BackendMark cliId={agent.cliId} size={16} />}
              groups={toolGroups}
              listLabel={TEXT.toolList}
              searchLabel={TEXT.searchTools}
              searchPlaceholder={TEXT.searchTools}
              onChange={pickTool}
            />
          )}
        </div>
        {cli !== undefined && (
          <p className="agent-tool-state">
            {problem === undefined ? (
              <>
                <StatusMark status={markOf("passed")} className="symbol" /> {stateDetail(cli)} · {TEXT.settings}
              </>
            ) : (
              <>
                <StatusMark status={markOf("failed")} className="symbol" /> {problem} {cli.state === "needs_fix" && cli.message !== undefined ? `${cli.message} ` : ""}
                {TEXT.cantStart(agent.name)}
              </>
            )}
          </p>
        )}
        {cli !== undefined && problem !== undefined && <Fix cliId={agent.cliId} state={cli.state} />}
        {shared && agent.owner.kind === "repo" && (
          <p className="agents-note">
            {TEXT.shared(agent.owner.repoId)} <code className="mono agent-code">runs_on</code> and <code className="mono agent-code">model</code> {TEXT.sharedIn} <code className="mono agent-code">{agent.source.split("/").slice(-3).join("/")}</code> {TEXT.there}
          </p>
        )}
        {asText && <p className="agents-note">{TEXT.local}</p>}
      </div>
      <div className="agent-field">
        <h3 className="agent-field-label" id={modelId}>
          {TEXT.model}
        </h3>
        <p className="agents-note">{TEXT.modelNote(name)}</p>
        {locked || cli === undefined || models.length === 0 ? (
          <p className="agent-value mono">{agent.model}</p>
        ) : (
          <Combobox id={`${modelId}-field`} labelledBy={modelId} value={agent.model} groups={modelGroups} listLabel={TEXT.modelList} searchLabel={TEXT.searchModels} searchPlaceholder={TEXT.searchModels} mono onChange={pickModel} />
        )}
        {!locked && cli !== undefined && models.length === 0 && (
          <p className="agents-note">
            {TEXT.modelsUnread(name)}
            {cli.modelsProblem !== undefined && ` ${cli.modelsProblem}`}{" "}
            <Button variant="link" inline onClick={onRecheck}>
              {TEXT.checkAgain}
            </Button>
          </p>
        )}
        {children}
        {saved !== undefined && (
          <p role="status" className="agent-saved">
            <StatusMark status={markOf("passed")} className="symbol" /> {saved}
          </p>
        )}
        {failed !== undefined && (
          <p role="alert" className="agent-save-failed">
            <StatusMark status={markOf("failed")} className="symbol" /> {TEXT.couldNotSave} {failed.message}{" "}
            <Button variant="link" inline onClick={failed.retry}>
              {TEXT.tryAgain}
            </Button>
          </p>
        )}
        {!locked && saved !== undefined && <p className="agents-note">{TEXT.later}</p>}
      </div>
    </>
  );
}

/** How to fix a tool that cannot run: the page that installs it, or the command that signs in. */
function Fix({ cliId, state }: { readonly cliId: AiCliId; readonly state: SupportedCli["state"] }) {
  const link = INSTALL_LINKS[cliId];
  const login = LOGIN_COMMANDS[cliId];
  if (state === "not_installed" && link !== undefined) {
    return (
      <p className="agent-fix">
        <ExternalLink href={link}>{TEXT.install(toolName(cliId))}</ExternalLink> <span className="agents-note">{TEXT.orPick}</span>
      </p>
    );
  }
  if (state === "not_logged_in" && login !== undefined) {
    return (
      <p className="agent-fix">
        <span className="agents-note">{TEXT.loginIn}</span> <CommandCopy command={login} />
      </p>
    );
  }
  return null;
}
